import type { LocalAccount } from "viem";
import type { DepositRow, PepDb } from "./db.js";
import { absUnits, pepToUnits, type PepRpc } from "./pep-rpc.js";
import { signVoucher, wrapIdFor } from "./voucher.js";

const CURSOR_KEY = "pep_lastblock";

/** Deposits below `belowUnits` need `confirmations`; the last tier (belowUnits null) covers everything above. */
export interface ConfirmationTier {
  belowUnits: bigint | null;
  confirmations: number;
}

/**
 * Confirmations a deposit of `units` needs (audit A8): PEP is merged-mined (AuxPoW), a large parent-chain pool can
 * rewrite many blocks at no extra cost, so the depth grows with the amount. Never below `base`.
 */
export function requiredConfirmations(units: bigint, base: number, tiers: ConfirmationTier[] | undefined): number {
  if (!tiers?.length) return base;
  for (const t of tiers) if (t.belowUnits === null || units < t.belowUnits) return Math.max(base, t.confirmations);
  return Math.max(base, tiers[tiers.length - 1].confirmations);
}

/** "100000:60,1000000:120,10000000:360,*:720" (PEP amounts) -> tiers. */
export function parseTiers(spec: string): ConfirmationTier[] {
  const out: ConfirmationTier[] = [];
  for (const part of spec.split(",").map((x) => x.trim()).filter(Boolean)) {
    const [below, conf] = part.split(":").map((x) => x.trim());
    const c = Number(conf);
    if (!Number.isInteger(c) || c < 1 || !/^(\*|\d+)$/.test(below ?? "")) throw new Error(`bad confirmation tier ${part}`);
    out.push({ belowUnits: below === "*" ? null : BigInt(below) * 100_000_000n, confirmations: c });
  }
  for (let i = 1; i < out.length; i++) {
    const a = out[i - 1], b = out[i];
    if (a.belowUnits === null || (b.belowUnits !== null && b.belowUnits <= a.belowUnits) || b.confirmations < a.confirmations) {
      throw new Error(`confirmation tiers must ascend: ${spec}`);
    }
  }
  return out;
}

export interface WatcherConfig {
  /**
   * Pepecoin: 1 min blocks, merged-mined (AuxPoW) -> conservative default 60 (about 1 h). Base depth (also the
   * listsinceblock window); larger deposits need more via `tiers`.
   */
  confirmations: number;
  tiers?: ConfirmationTier[];
  /** Mirror of PepWrapClaim.maxClaimAmount; larger deposits wait for manual review instead of an unclaimable voucher. */
  maxClaimUnits: bigint;
  /** Deposits below this are kept as seen-but-ignored dust (still audited). */
  minDepositUnits: bigint;
}

export interface PollResult {
  newDeposits: number;
  confirmed: number;
  reorged: number;
  orphans: number;
  rechecked: number;
  reorgAfterVoucher: string[];
}

/** Deposits whose voucher is out (or already minted): losing depth here means wPEP may exist without PEP backing. */
const VOUCHER_OUT = new Set(["voucher_signed", "claimed"]);
const OPEN = ["seen", "confirmed", "voucher_signed"] as const;

/**
 * Detects PEP deposits to the per-user deposit addresses of the node wallet.
 *
 * Cursor rule (lesson from the Aug-2026 BLOZ cursor incident): listsinceblock(cursor, N) returns every wallet tx
 * since `cursor` and a `lastblock` that lags the tip by N-1 blocks, so not-yet-confirmed deposits are listed again on
 * the next poll. The cursor is only ever set to that returned `lastblock`, never to a separately fetched tip.
 *
 * Every open deposit that listsinceblock did not report in this poll is re-checked with gettransaction, so a deposit
 * that fell out of the mempool, was double-spent or lost depth after the cursor moved on is still noticed.
 *
 * reorg_after_voucher (a deposit loses depth after its voucher was signed) halts the relayer at once (no vouchers,
 * no payouts); the service then pauses PepWrapClaim on BSC if a pauser key is configured.
 */
export class DepositWatcher {
  constructor(private rpc: PepRpc, private db: PepDb, readonly cfg: WatcherConfig) {}

  need(units: bigint | string): number {
    return requiredConfirmations(BigInt(units), this.cfg.confirmations, this.cfg.tiers);
  }

  private reorgAfterVoucher(d: DepositRow, conf: number, res: PollResult): void {
    const key = `${d.txid}:${d.vout}`;
    if (res.reorgAfterVoucher.includes(key)) return;
    this.db.audit("reorg_after_voucher", { txid: d.txid, vout: d.vout, wrapId: d.wrap_id, status: d.status, confirmations: conf });
    this.db.halt(`reorg_after_voucher ${key} (${d.status}, confirmations ${conf})`);
    res.reorgAfterVoucher.push(key);
  }

  async poll(): Promise<PollResult> {
    const res: PollResult = { newDeposits: 0, confirmed: 0, reorged: 0, orphans: 0, rechecked: 0, reorgAfterVoucher: [] };
    const cursor = this.db.getCursor(CURSOR_KEY);
    const { transactions, lastblock } = await this.rpc.listSinceBlock(cursor, this.cfg.confirmations);
    const touched = new Set<string>();

    for (const tx of transactions) {
      if (tx.category !== "receive" || !tx.address) continue;
      const label = tx.label ?? tx.account ?? "";
      if (label.startsWith("reserve-")) continue; // own reserve top-ups (BLOZ orphan trap of 22.10.2026)

      touched.add(`${tx.txid}:${tx.vout}`);
      const existing = this.db.getDeposit(tx.txid, tx.vout);
      const conf = tx.confirmations;

      if (existing && VOUCHER_OUT.has(existing.status)) {
        if (conf < this.need(existing.amount_units)) this.reorgAfterVoucher(existing, conf, res);
        else if (existing.confirmations !== conf) this.db.updateDeposit(tx.txid, tx.vout, conf, existing.status);
        continue;
      }

      if (conf < 0) {
        // conflicted / no longer in the best chain
        if (existing && (existing.status === "seen" || existing.status === "confirmed")) {
          this.db.updateDeposit(tx.txid, tx.vout, conf, "reorged");
          res.reorged++;
        }
        continue;
      }

      if (!existing) {
        const evm = this.db.evmFor(tx.address);
        const amount = pepToUnits(tx.amount);
        let status: "seen" | "confirmed" | "orphan" | "over_cap" | "below_min" = conf >= this.need(amount) ? "confirmed" : "seen";
        if (!evm) status = "orphan";
        else if (amount > this.cfg.maxClaimUnits) status = "over_cap";
        else if (status === "confirmed" && amount < this.cfg.minDepositUnits) status = "below_min";
        this.db.insertDeposit({
          txid: tx.txid,
          vout: tx.vout,
          pep_address: tx.address,
          evm_address: evm,
          amount_units: amount.toString(),
          confirmations: conf,
          status,
          wrap_id: wrapIdFor(tx.txid, tx.vout),
        });
        res.newDeposits++;
        if (status === "orphan") res.orphans++;
        if (status === "confirmed") res.confirmed++;
        continue;
      }

      this.applyDepth(existing, conf, res);
    }

    // Re-check open deposits that listsinceblock did not report (mempool eviction, double spend, deep reorg).
    for (const status of OPEN) {
      for (const d of this.db.depositsByStatus(status)) {
        if (touched.has(`${d.txid}:${d.vout}`)) continue;
        res.rechecked++;
        const wtx = await this.rpc.getTransaction(d.txid);
        const conf = wtx ? wtx.confirmations : -1;
        if (!wtx) this.db.audit("deposit_unknown_to_wallet", { txid: d.txid, vout: d.vout, status: d.status });
        if (d.status === "voucher_signed") {
          if (conf < this.need(d.amount_units)) this.reorgAfterVoucher(d, conf, res);
          else if (d.confirmations !== conf) this.db.updateDeposit(d.txid, d.vout, conf, d.status);
          continue;
        }
        if (conf < 0) {
          this.db.updateDeposit(d.txid, d.vout, conf, "reorged");
          res.reorged++;
          continue;
        }
        this.applyDepth(d, conf, res);
      }
    }

    this.db.setCursor(CURSOR_KEY, lastblock);
    this.db.setKv("pep_last_poll", this.db.now());
    return res;
  }

  /** seen/confirmed/reorged transitions for a deposit without a voucher. */
  private applyDepth(existing: DepositRow, conf: number, res: PollResult): void {
    const { txid, vout } = existing;
    const need = this.need(existing.amount_units);
    if (existing.status === "confirmed" && conf >= need && BigInt(existing.amount_units) < this.cfg.minDepositUnits) {
      this.db.updateDeposit(txid, vout, conf, "below_min"); // rows from before below_min existed
    } else if (existing.status === "confirmed" && conf < need) {
      // reorged back into the mempool / shallower chain before a voucher was signed
      this.db.updateDeposit(txid, vout, conf, "seen");
      res.reorged++;
    } else if (existing.status === "seen" && conf >= need) {
      // dust below the minimum ends in below_min (final: no voucher, no further gettransaction re-checks)
      const final = BigInt(existing.amount_units) < this.cfg.minDepositUnits ? "below_min" : "confirmed";
      this.db.updateDeposit(txid, vout, conf, final);
      if (final === "confirmed") res.confirmed++;
    } else if (existing.status === "reorged" && conf >= 0) {
      // came back into the best chain
      const deep = conf >= need;
      this.db.updateDeposit(txid, vout, conf, !deep ? "seen" : BigInt(existing.amount_units) < this.cfg.minDepositUnits ? "below_min" : "confirmed");
    } else if (existing.confirmations !== conf) {
      this.db.updateDeposit(txid, vout, conf, existing.status);
    }
  }
}

/**
 * Signs EIP-712 vouchers for confirmed deposits; the user redeems them on BSC (PepWrapClaim.claim).
 * Never while halted. Unclaimed vouchers close to their deadline are re-signed with a fresh deadline (the wrapId is
 * unique on-chain, so a second signature for the same deposit can never mint twice).
 */
export class VoucherIssuer {
  constructor(
    private db: PepDb,
    private signer: LocalAccount,
    private p: { chainId: number; claimContract: `0x${string}`; validitySeconds: number; minDepositUnits: bigint; confirmations: number; tiers?: ConfirmationTier[] },
    /** Node access for the fresh check right before signing (audit A13); without it (old unit tests) no re-check. */
    private rpc: PepRpc | null = null,
  ) {}

  /**
   * Re-check the deposit at the node right before a signature (audit A13): enough depth for its amount, the wallet
   * tx really pays (address, vout, amount) as stored, and no conflicting tx is confirmed. null = ok, else the reason.
   */
  async verifyAtNode(d: DepositRow): Promise<string | null> {
    if (!this.rpc) return null;
    const need = requiredConfirmations(BigInt(d.amount_units), this.p.confirmations, this.p.tiers);
    const wtx = await this.rpc.getTransaction(d.txid);
    if (!wtx) return "unknown to the wallet";
    if (wtx.confirmations < need) return `confirmations ${wtx.confirmations} < ${need}`;
    const out = (wtx.details ?? []).find((x) => x.category === "receive" && x.vout === d.vout);
    if (!out) return `no receive output ${d.vout} in the wallet tx`;
    if (out.address !== d.pep_address) return `output ${d.vout} pays ${out.address}, DB has ${d.pep_address}`;
    if (absUnits(out.amount) !== BigInt(d.amount_units)) return `output ${d.vout} amount ${absUnits(out.amount)} != DB ${d.amount_units}`;
    for (const c of wtx.walletconflicts ?? []) {
      const ctx = await this.rpc.getTransaction(c);
      if (ctx && ctx.confirmations > 0) return `conflicting tx ${c} is confirmed`;
    }
    return null;
  }

  private blocked(d: DepositRow, why: string): void {
    const k = `voucher_blocked:${d.txid}:${d.vout}`;
    if (this.db.getKv(k) !== why) {
      this.db.setKv(k, why);
      this.db.audit("voucher_blocked", { txid: d.txid, vout: d.vout, reason: why });
    }
  }

  private async sign(d: DepositRow, nowSeconds: number): Promise<void> {
    const amount = BigInt(d.amount_units);
    const v = await signVoucher(this.signer, {
      chainId: this.p.chainId,
      claimContract: this.p.claimContract,
      to: d.evm_address as `0x${string}`,
      amount,
      txid: d.txid,
      vout: d.vout,
      deadline: BigInt(nowSeconds + this.p.validitySeconds),
    });
    this.db.saveVoucher({ wrapId: v.wrapId, txid: d.txid, vout: d.vout, to: v.to, amount, deadline: v.deadline, signature: v.signature });
  }

  async issue(nowSeconds = Math.floor(Date.now() / 1000)): Promise<number> {
    if (this.db.haltState().active) return 0;
    let n = 0;
    for (const d of this.db.depositsByStatus("confirmed")) {
      const need = requiredConfirmations(BigInt(d.amount_units), this.p.confirmations, this.p.tiers);
      if (!d.evm_address || d.confirmations < need) continue;
      if (BigInt(d.amount_units) < this.p.minDepositUnits) continue;
      const why = await this.verifyAtNode(d);
      if (why) {
        this.blocked(d, why);
        continue;
      }
      await this.sign(d, nowSeconds);
      this.db.updateDeposit(d.txid, d.vout, d.confirmations, "voucher_signed");
      n++;
    }
    // refresh vouchers that expire within the next hour (still unclaimed: claimed ones are status "claimed")
    for (const d of this.db.depositsByStatus("voucher_signed")) {
      const v = this.db.vouchersFor(d.evm_address ?? "").find((x) => x.wrap_id === d.wrap_id);
      const need = requiredConfirmations(BigInt(d.amount_units), this.p.confirmations, this.p.tiers);
      if (!v || v.deadline >= nowSeconds + 3600 || d.confirmations < need) continue;
      const why = await this.verifyAtNode(d);
      if (why) this.blocked(d, why);
      else await this.sign(d, nowSeconds);
    }
    return n;
  }
}
