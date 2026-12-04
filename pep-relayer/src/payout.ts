import type { PepDb, UnwrapRow } from "./db.js";
import { absUnits, pepToUnits, RpcError, unitsToPep, type PepRpc } from "./pep-rpc.js";

export interface PayoutConfig {
  enabled: boolean;
  /** Unwraps above this go to `held` (manual review). */
  maxUnits: bigint;
  /** Rolling 24 h payout ceiling; an unwrap that would exceed it goes to `held`. */
  dailyUnits: bigint;
  /** Encrypted hot wallet: unlocked for `unlockSeconds` around each send, locked again right after. */
  walletPassphrase: string;
  unlockSeconds: number;
  /** Largest PEP network fee a payout can carry (sendtoaddress subtracts it): address+amount match tolerance. */
  maxNetworkFeeUnits?: bigint;
  /** Wallet sends this far before an unwrap's created_at still count as its payment (restored / rescanned rows). */
  matchWindowSeconds?: number;
  /**
   * Checked right before every single send (audit A4): supply invariant + reserve >= liabilities. A non-null answer
   * (reason) stops the payout loop for this cycle; nothing is sent.
   */
  preflight?: () => Promise<string | null>;
  /** Deposit outputs that are not final yet (seen / reorged): locked during a send so payouts never spend them (A14). */
  unsettledOutputs?: () => { txid: string; vout: number }[];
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

type PayOutcome = "paid" | "held" | "review" | "funds" | "stop" | "retry" | "invalid" | "taken";

/** A wallet send as seen in listtransactions (one entry per paid output). */
export interface WalletSend {
  txid: string;
  address: string;
  units: bigint;
  comment: string;
  confirmations: number;
  time: number;
}

/**
 * Pays queued unwraps from the hot wallet.
 *
 * Idempotency, in four layers:
 * 1. Before every sendtoaddress the wallet history is searched for a send with comment "wpep-unwrap-<id>";
 *    found -> paid without sending (conflicted, confirmations < 0 -> needs_review). Covers a DB restored from an
 *    older backup while the wallet is current.
 * 2. The comment is wallet metadata only (not on-chain): if wallet.dat was restored together with the DB, the rescan
 *    finds later payouts without it. So a send to the same address with the net amount minus at most the network
 *    fee, not attributed to any other unwrap, also counts as this unwrap's payment ("matched_by_address_amount");
 *    if another open unwrap could claim the same send, the row goes to needs_review. Plus
 *    `restore-guard <bscBlock>` (index.ts): every queued/paying unwrap up to that BSC block goes to needs_review and
 *    needs an operator `release`.
 * 3. The row is set to `paying` BEFORE sendtoaddress and the txid stored right after. A row found in `paying`
 *    without txid is resolved only via the wallet: found -> paid, not found -> needs_review. Never resent.
 * 4. A node error other than -6/-13/-14 (e.g. -4: in the 0.14 code line the tx may already be in the wallet when the
 *    mempool rejects it) is checked against the wallet again. Only when no tx exists does it count as a failed
 *    attempt; after MAX_ATTEMPTS the row goes to `held` and the queue moves on.
 *
 * The wallet index is incremental: one full pass at start (and after restore-guard), then only the entries newer
 * than the newest one already indexed (listtransactions pages from the newest entry backwards).
 */
export class PayoutWorker {
  private sends: WalletSend[] = [];
  private newestKey: string | null = null;
  private indexed = false;

  constructor(private rpc: PepRpc, private db: PepDb, private cfg: PayoutConfig) {}

  private static key(t: { txid?: string; category: string; address?: string; amount: number | string; comment?: string }): string {
    return `${t.txid}|${t.category}|${t.address ?? ""}|${t.amount}|${t.comment ?? ""}`;
  }

  /** Bring the in-memory index of wallet sends up to date; returns the number of listtransactions calls. */
  async refreshIndex(): Promise<number> {
    if (this.db.getKv("wallet_full_scan") === "1") {
      this.indexed = false;
      this.db.setKv("wallet_full_scan", "");
    }
    const page = 500;
    const fresh: WalletSend[] = [];
    let newest: string | null = null;
    let calls = 0;
    let reachedMarker = false;
    for (let skip = 0; ; skip += page) {
      const txs = await this.rpc.listTransactions(page, skip);
      calls++;
      // each page comes oldest-first; walk it newest-first
      for (let i = txs.length - 1; i >= 0; i--) {
        const t = txs[i];
        const k = PayoutWorker.key(t);
        if (newest === null) newest = k;
        if (this.indexed && k === this.newestKey) {
          reachedMarker = true;
          break;
        }
        if (t.category === "send" && t.txid) {
          fresh.push({
            txid: t.txid,
            address: t.address ?? "",
            units: absUnits(t.amount),
            comment: t.comment ?? "",
            confirmations: t.confirmations ?? 0,
            time: t.time ?? 0,
          });
        }
      }
      if (reachedMarker || txs.length < page) break;
    }
    if (this.indexed && !reachedMarker && this.newestKey !== null) {
      // marker vanished (wallet replaced or restored): rebuild from scratch, never trust a partial index
      this.indexed = false;
      this.newestKey = null;
      return calls + (await this.refreshIndex());
    }
    this.sends = this.indexed ? [...this.sends, ...fresh] : fresh;
    if (newest !== null) this.newestKey = newest;
    this.indexed = true;
    return calls;
  }

  /** comment -> txid of every wallet send carrying a payout comment. */
  async walletPayouts(): Promise<Map<string, string>> {
    await this.refreshIndex();
    const out = new Map<string, string>();
    for (const t of this.sends) if (t.comment.startsWith("wpep-unwrap-")) out.set(t.comment, t.txid);
    return out;
  }

  /** Wallet payment of unwrap `u`: by comment first, else by address + amount (layer 2). */
  private findPayment(u: UnwrapRow, open: UnwrapRow[]): { send: WalletSend; how: "comment" | "address_amount" } | "ambiguous" | null {
    const byComment = this.sends.find((t) => t.comment === payoutComment(u.id));
    if (byComment) return { send: byComment, how: "comment" };
    const maxFee = this.cfg.maxNetworkFeeUnits ?? 100_000_000n;
    const window = this.cfg.matchWindowSeconds ?? 7 * 24 * 3600;
    const since = Math.floor(Date.parse(u.created_at) / 1000) - window;
    const fits = (t: WalletSend, x: UnwrapRow) => {
      const n = BigInt(x.amount_units);
      return t.address === x.pep_address && t.units <= n && t.units >= n - maxFee;
    };
    const used = this.db.assignedPepTxids();
    const candidates = this.sends.filter(
      (t) => fits(t, u) && t.time >= since && !used.has(t.txid) && !t.comment.startsWith("wpep-unwrap-"),
    );
    if (!candidates.length) return null;
    const rivals = open.filter((x) => x.id !== u.id && candidates.some((t) => fits(t, x)));
    if (candidates.length > 1 || rivals.length) return "ambiguous";
    return { send: candidates[0], how: "address_amount" };
  }

  /**
   * Apply a found payment to the row. The confirmation count is fetched fresh (audit A18: the index value is frozen
   * at indexing time, a tx conflicted / malleated since then must not be booked as paid without a look).
   */
  private async settle(u: UnwrapRow, found: { send: WalletSend; how: "comment" | "address_amount" }, context: string): Promise<"paid" | "review"> {
    let conf = found.send.confirmations;
    try {
      const fresh = await this.rpc.getTransaction(found.send.txid);
      conf = fresh ? fresh.confirmations : -1;
    } catch {
      // node hiccup: keep the indexed value; checkPaidConfirmations() watches every paid row for 24 h anyway
    }
    if (conf < 0) {
      this.db.setUnwrapStatus(u.id, "needs_review", {
        pepTxid: found.send.txid,
        error: `payout tx ${found.send.txid} is conflicted or unknown (confirmations ${conf}); search by address+amount (malleability) before any resend`,
      });
      return "review";
    }
    if (found.how === "address_amount") {
      this.db.audit("matched_by_address_amount", { id: u.id, pepTxid: found.send.txid, address: found.send.address, units: found.send.units.toString(), context });
    } else {
      this.db.audit(context, { id: u.id, pepTxid: found.send.txid });
    }
    this.db.setUnwrapStatus(u.id, "paid", { pepTxid: found.send.txid });
    return "paid";
  }

  /** Resolve `paying` rows left by a crash. Runs every cycle (also while halted or disabled: it never sends). */
  async recover(): Promise<{ recovered: number; needsReview: number }> {
    const stuck = this.db.unwrapsByStatus("paying");
    if (!stuck.length) return { recovered: 0, needsReview: 0 };
    await this.refreshIndex();
    let recovered = 0;
    let needsReview = 0;
    for (const u of stuck) {
      if (u.pep_txid) {
        this.db.setUnwrapStatus(u.id, "paid", { pepTxid: u.pep_txid });
        recovered++;
        continue;
      }
      const found = this.findPayment(u, stuck);
      if (found && found !== "ambiguous") {
        if ((await this.settle(u, found, "payout_recovered")) === "paid") recovered++;
        else needsReview++;
      } else {
        this.db.setUnwrapStatus(u.id, "needs_review", {
          error: found === "ambiguous" ? "crashed while paying; several wallet sends fit, check by hand" : "crashed between paying and txid; no matching wallet send",
        });
        needsReview++;
      }
    }
    return { recovered, needsReview };
  }

  /** Paid rows of the last 24 h whose tx is unconfirmed, conflicted or unknown 30 min after paying (alert). */
  async checkPaidConfirmations(now = new Date()): Promise<number[]> {
    const bad: number[] = [];
    const from = new Date(now.getTime() - 24 * 3600_000).toISOString();
    const until = new Date(now.getTime() - 30 * 60_000).toISOString();
    for (const u of this.db.paidBetween(from, until)) {
      if (!u.pep_txid) continue;
      const tx = await this.rpc.getTransaction(u.pep_txid).catch(() => undefined);
      if (tx === undefined) continue; // node unreachable: no verdict this cycle
      if (tx === null || tx.confirmations <= 0) bad.push(u.id);
    }
    this.db.setKv("paid_unconfirmed", bad.join(","));
    return bad;
  }

  /** Restore guard: rows of BSC blocks up to `restore_guard_block` are not paid without an operator release. */
  private guarded(u: UnwrapRow): boolean {
    const g = this.db.getKv("restore_guard_block");
    return !!g && u.bsc_block <= Number(g) && this.db.getKv(`released:${u.id}`) !== "1";
  }

  async run(now = new Date()): Promise<PayoutResult> {
    const res: PayoutResult = { paid: 0, held: 0, recovered: 0, needsReview: 0, waitingForFunds: false };
    const r = await this.recover();
    res.recovered = r.recovered;
    res.needsReview = r.needsReview;
    await this.checkPaidConfirmations(now).catch(() => undefined);
    if (!this.cfg.enabled || this.db.haltState().active) return res;

    const queue = this.db.unwrapsByStatus("queued");
    if (!queue.length) {
      this.db.setKv("payout_waiting_funds", "");
      return res;
    }
    await this.refreshIndex();
    let balance = pepToUnits(await this.rpc.getBalance(1));
    const since = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();

    for (const u of queue) {
      if (this.db.haltState().active) break;
      if (this.guarded(u)) {
        this.db.setUnwrapStatus(u.id, "needs_review", { error: "restore guard: BSC block at or below the restore point, reconcile and release by hand" });
        res.needsReview++;
        continue;
      }
      const found = this.findPayment(u, queue);
      if (found === "ambiguous") {
        this.db.setUnwrapStatus(u.id, "needs_review", { error: "a wallet send to this address and amount exists but could belong to another unwrap" });
        res.needsReview++;
        continue;
      }
      if (found) {
        if ((await this.settle(u, found, "payout_already_in_wallet")) === "paid") res.recovered++;
        else res.needsReview++;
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
        // A16: without payout limits one large unwrap must not block every later one: it waits for a refill from
        // the cold reserve (stays queued, alarm payout:waiting_for_funds), smaller ones that fit are paid meanwhile
        res.waitingForFunds = true;
        this.db.setKv("payout_waiting_funds", `unwrap ${u.id} needs ${amount}, hot balance ${balance}`);
        continue;
      }
      if (this.cfg.preflight) {
        const why = await this.cfg.preflight().catch((e) => `preflight failed: ${e instanceof Error ? e.message : e}`);
        if (why) {
          this.db.setKv("payout_blocked", why);
          break;
        }
        this.db.setKv("payout_blocked", "");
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
        continue;
      } else if (out === "stop") {
        break; // wallet/connection problem that concerns every payout: try again next cycle
      }
      // "retry" / "invalid": this row failed alone, the queue moves on
    }
    if (!res.waitingForFunds) this.db.setKv("payout_waiting_funds", "");
    return res;
  }

  /** lockunspent for not yet final deposit outputs (A14); per output, an already spent one is simply skipped. */
  private async lockUnsettled(unlock: boolean, outs: { txid: string; vout: number }[]): Promise<void> {
    if (!this.rpc.lockUnspent || !outs.length) return;
    for (const o of outs) await this.rpc.lockUnspent(unlock, [o]).catch(() => undefined);
  }

  /** Network fee of a fresh payout into the audit trail; above the match tolerance -> kv alarm (A19). */
  private async auditFee(id: number, txid: string): Promise<void> {
    try {
      const tx = await this.rpc.getTransaction(txid);
      if (!tx || tx.fee === undefined) return;
      const fee = absUnits(tx.fee);
      this.db.audit("payout_fee", { id, pepTxid: txid, feeUnits: fee.toString() });
      const max = this.cfg.maxNetworkFeeUnits ?? 100_000_000n;
      if (fee > max) this.db.setKv("payout_fee_high", `unwrap ${id}: fee ${fee} > ${max} (tx ${txid})`);
    } catch {
      // informational only
    }
  }

  private async pay(u: UnwrapRow, amount: bigint): Promise<PayOutcome> {
    // A11: atomic queued -> paying; a second process (or a stale row) cannot take the same unwrap
    if (!this.db.takeForPaying(u.id)) return "taken";
    let unlocked = false;
    const unsettled = this.cfg.unsettledOutputs ? this.cfg.unsettledOutputs() : [];
    try {
      await this.lockUnsettled(false, unsettled);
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
      await this.auditFee(u.id, txid);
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
      let send: WalletSend | undefined;
      try {
        await this.refreshIndex();
        send = this.sends.find((t) => t.comment === payoutComment(u.id));
      } catch {
        this.db.setUnwrapStatus(u.id, "needs_review", { error: `send failed (${msg}); wallet check failed too` });
        return "review";
      }
      if (send) {
        this.db.audit("payout_error_but_sent", { id: u.id, pepTxid: send.txid, error: msg });
        return await this.settle(u, { send, how: "comment" }, "payout_error_but_sent");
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
      await this.lockUnsettled(true, unsettled);
    }
  }
}
