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

/**
 * Pays queued unwraps from the hot wallet.
 *
 * Idempotency: the row is set to `paying` BEFORE sendtoaddress and the txid stored right after. A row found in
 * `paying` without txid (crash or timeout in between) is resolved only via the wallet's own record (sendtoaddress
 * comment "wpep-unwrap-<id>"): found -> paid, not found -> needs_review. It is NEVER sent a second time.
 */
export class PayoutWorker {
  constructor(private rpc: PepRpc, private db: PepDb, private cfg: PayoutConfig) {}

  /** Resolve `paying` rows left by a crash. Runs every cycle (also while halted or disabled: it never sends). */
  async recover(): Promise<{ recovered: number; needsReview: number }> {
    const stuck = this.db.unwrapsByStatus("paying");
    if (!stuck.length) return { recovered: 0, needsReview: 0 };
    const txs = await this.rpc.listTransactions(1000, 0);
    let recovered = 0;
    let needsReview = 0;
    for (const u of stuck) {
      if (u.pep_txid) {
        this.db.setUnwrapStatus(u.id, "paid", { pepTxid: u.pep_txid });
        recovered++;
        continue;
      }
      const hit = txs.find((t) => t.category === "send" && t.comment === payoutComment(u.id) && t.txid);
      if (hit?.txid) {
        this.db.setUnwrapStatus(u.id, "paid", { pepTxid: hit.txid });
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
    let balance = pepToUnits(await this.rpc.getBalance(1));
    const since = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();

    for (const u of queue) {
      if (this.db.haltState().active) break;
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
      const ok = await this.pay(u, amount);
      if (ok) {
        res.paid++;
        balance -= amount;
      } else {
        break; // an RPC problem: try again next cycle
      }
    }
    if (!res.waitingForFunds) this.db.setKv("payout_waiting_funds", "");
    return res;
  }

  private async pay(u: UnwrapRow, amount: bigint): Promise<boolean> {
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
      return true;
    } catch (e) {
      if (e instanceof RpcError && e.code !== null) {
        // the node answered with an error: no transaction was created, safe to queue again
        // (-6 insufficient funds, -13 unlock needed, -14 wrong passphrase, -4 wallet error, -5 invalid address)
        const status = e.code === -5 ? "invalid" : "queued";
        this.db.setUnwrapStatus(u.id, status, { error: e.message.slice(0, 300) });
        return false;
      }
      // timeout / connection lost: the node may or may not have sent -> leave `paying`, recover() decides
      this.db.audit("payout_uncertain", { id: u.id, error: String(e).slice(0, 300) });
      return false;
    } finally {
      if (unlocked) await this.rpc.walletLock().catch(() => undefined);
    }
  }
}
