import type { PepDb, UnwrapRow } from "./db.js";
import { pepToUnits, RpcError, unitsToPep, type PepRpc } from "./pep-rpc.js";

export interface PayoutConfig {
  enabled: boolean;
  /** Unwraps above this go to `held` (manual review). */
  maxUnits: bigint;
  /** Rolling 24 h payout ceiling; an unwrap that would exceed it goes to `held`. */
  dailyUnits: bigint;
  /** Encrypted hot wallet: unlocked for `unlockSeconds` around each send, locked again right after. */
  walletPassphrase: string;
  unlockSeconds: number;
}

export interface PayoutResult {
  paid: number;
  held: number;
  recovered: number;
  needsReview: number;
  waitingForFunds: boolean;
}

export const payoutComment = (id: number) => `wpep-unwrap-${id}`;

/** Failed sends (node answered, no wallet tx) before an unwrap is parked as `held` instead of blocking the queue. */
export const MAX_ATTEMPTS = 3;

/** Node error codes after which sendtoaddress certainly created no transaction (checked before CreateTransaction). */
const NO_TX_RETRY = new Set([-6, -13, -14]); // insufficient funds, unlock needed, wrong passphrase

type PayOutcome = "paid" | "held" | "review" | "funds" | "stop" | "retry" | "invalid";

/**
 * Pays queued unwraps from the hot wallet.
 *
 * Idempotency, in three layers:
 * 1. Before every sendtoaddress the whole wallet history is searched for a send with comment "wpep-unwrap-<id>";
 *    found -> paid without sending. This also covers a DB restored from an older backup (rows back in `queued`).
 * 2. The row is set to `paying` BEFORE sendtoaddress and the txid stored right after. A row found in `paying`
 *    without txid is resolved only via that wallet record: found -> paid, not found -> needs_review. Never resent.
 * 3. A node error other than -6/-13/-14 (e.g. -4: in the 0.14 code line the tx may already be in the wallet when the
 *    mempool rejects it, and the wallet rebroadcasts it later) is checked against the wallet record again. Only when
 *    no tx exists does it count as a failed attempt; after MAX_ATTEMPTS the row goes to `held` and the queue moves on.
 */
export class PayoutWorker {
  constructor(private rpc: PepRpc, private db: PepDb, private cfg: PayoutConfig) {}

  /** comment -> txid of every wallet send carrying a payout comment (paged through the whole history). */
  async walletPayouts(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const page = 500;
    for (let skip = 0; ; skip += page) {
      const txs = await this.rpc.listTransactions(page, skip);
      for (const t of txs) {
        if (t.category === "send" && t.txid && t.comment?.startsWith("wpep-unwrap-")) out.set(t.comment, t.txid);
      }
      if (txs.length < page) break;
    }
    return out;
  }

  /** Resolve `paying` rows left by a crash. Runs every cycle (also while halted or disabled: it never sends). */
  async recover(): Promise<{ recovered: number; needsReview: number }> {
    const stuck = this.db.unwrapsByStatus("paying");
    if (!stuck.length) return { recovered: 0, needsReview: 0 };
    const sent = await this.walletPayouts();
    let recovered = 0;
    let needsReview = 0;
    for (const u of stuck) {
      const txid = u.pep_txid ?? sent.get(payoutComment(u.id));
      if (txid) {
        this.db.setUnwrapStatus(u.id, "paid", { pepTxid: txid });
        recovered++;
      } else {
        this.db.setUnwrapStatus(u.id, "needs_review", { error: "crashed between paying and txid; no wallet tx with our comment" });
        needsReview++;
      }
    }
    return { recovered, needsReview };
  }

  async run(now = new Date()): Promise<PayoutResult> {
    const res: PayoutResult = { paid: 0, held: 0, recovered: 0, needsReview: 0, waitingForFunds: false };
    const r = await this.recover();
    res.recovered = r.recovered;
    res.needsReview = r.needsReview;
    if (!this.cfg.enabled || this.db.haltState().active) return res;

    const queue = this.db.unwrapsByStatus("queued");
    if (!queue.length) {
      this.db.setKv("payout_waiting_funds", "");
      return res;
    }
    const sent = await this.walletPayouts();
    let balance = pepToUnits(await this.rpc.getBalance(1));
    const since = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();

    for (const u of queue) {
      if (this.db.haltState().active) break;
      const already = sent.get(payoutComment(u.id));
      if (already) {
        this.db.audit("payout_already_in_wallet", { id: u.id, pepTxid: already });
        this.db.setUnwrapStatus(u.id, "paid", { pepTxid: already });
        res.recovered++;
        continue;
      }
      const amount = BigInt(u.amount_units);
      if (amount > this.cfg.maxUnits) {
        this.db.setUnwrapStatus(u.id, "held", { error: `above per-unwrap payout limit ${this.cfg.maxUnits}` });
        res.held++;
        continue;
      }
      if (this.db.payoutsSince(since) + amount > this.cfg.dailyUnits) {
        this.db.setUnwrapStatus(u.id, "held", { error: `24 h payout limit ${this.cfg.dailyUnits} reached` });
        res.held++;
        continue;
      }
      if (balance < amount) {
        // FIFO: wait for a refill from the cold reserve instead of letting later, smaller unwraps overtake
        res.waitingForFunds = true;
        this.db.setKv("payout_waiting_funds", `unwrap ${u.id} needs ${amount}, hot balance ${balance}`);
        break;
      }
      const out = await this.pay(u, amount);
      if (out === "paid") {
        res.paid++;
        balance -= amount;
      } else if (out === "held") {
        res.held++;
      } else if (out === "review") {
        res.needsReview++;
      } else if (out === "funds") {
        res.waitingForFunds = true;
        this.db.setKv("payout_waiting_funds", `unwrap ${u.id}: node reports insufficient funds`);
        break;
      } else if (out === "stop") {
        break; // wallet/connection problem that concerns every payout: try again next cycle
      }
      // "retry" / "invalid": this row failed alone, the queue moves on
    }
    if (!res.waitingForFunds) this.db.setKv("payout_waiting_funds", "");
    return res;
  }

  private async pay(u: UnwrapRow, amount: bigint): Promise<PayOutcome> {
    this.db.setUnwrapStatus(u.id, "paying");
    let unlocked = false;
    try {
      if (this.cfg.walletPassphrase) {
        try {
          await this.rpc.walletPassphrase(this.cfg.walletPassphrase, this.cfg.unlockSeconds);
          unlocked = true;
        } catch (e) {
          // -15: wallet not encrypted (test setups); anything else: do not send
          if (!(e instanceof RpcError && e.code === -15)) throw e;
        }
      }
      const txid = await this.rpc.sendToAddress(u.pep_address, unitsToPep(amount), payoutComment(u.id));
      this.db.setUnwrapStatus(u.id, "paid", { pepTxid: txid });
      return "paid";
    } catch (e) {
      const msg = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      if (!(e instanceof RpcError) || e.code === null) {
        // timeout / connection lost: the node may or may not have sent -> leave `paying`, recover() decides
        this.db.audit("payout_uncertain", { id: u.id, error: msg });
        return "stop";
      }
      if (e.code === -5) {
        this.db.setUnwrapStatus(u.id, "invalid", { error: msg });
        return "invalid";
      }
      if (NO_TX_RETRY.has(e.code)) {
        this.db.setUnwrapStatus(u.id, "queued", { error: msg });
        return e.code === -6 ? "funds" : "stop";
      }
      // -4 and anything else: a tx may sit in the wallet although the RPC failed -> look before retrying
      let txid: string | undefined;
      try {
        txid = (await this.walletPayouts()).get(payoutComment(u.id));
      } catch {
        this.db.setUnwrapStatus(u.id, "needs_review", { error: `send failed (${msg}); wallet check failed too` });
        return "review";
      }
      if (txid) {
        this.db.audit("payout_error_but_sent", { id: u.id, pepTxid: txid, error: msg });
        this.db.setUnwrapStatus(u.id, "paid", { pepTxid: txid });
        return "paid";
      }
      const attempts = (u.attempts ?? 0) + 1;
      if (attempts >= MAX_ATTEMPTS) {
        this.db.setUnwrapStatus(u.id, "held", { error: `failed ${attempts}x without a wallet tx: ${msg}`, failedAttempt: true });
        return "held";
      }
      this.db.setUnwrapStatus(u.id, "queued", { error: msg, failedAttempt: true });
      return "retry";
    } finally {
      if (unlocked) await this.rpc.walletLock().catch(() => undefined);
    }
  }
}
