import type { LocalAccount } from "viem";
import type { DepositRow, PepDb } from "./db.js";
import { pepToUnits, type PepRpc } from "./pep-rpc.js";
import { signVoucher, wrapIdFor } from "./voucher.js";

const CURSOR_KEY = "pep_lastblock";

export interface WatcherConfig {
  /** Pepecoin: 1 min blocks, merged-mined (AuxPoW) -> conservative default 60 (about 1 h). */
  confirmations: number;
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
        if (conf < this.cfg.confirmations) this.reorgAfterVoucher(existing, conf, res);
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
        let status: "seen" | "confirmed" | "orphan" | "over_cap" | "below_min" = conf >= this.cfg.confirmations ? "confirmed" : "seen";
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
          if (conf < this.cfg.confirmations) this.reorgAfterVoucher(d, conf, res);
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
    if (existing.status === "confirmed" && conf >= this.cfg.confirmations && BigInt(existing.amount_units) < this.cfg.minDepositUnits) {
      this.db.updateDeposit(txid, vout, conf, "below_min"); // rows from before below_min existed
    } else if (existing.status === "confirmed" && conf < this.cfg.confirmations) {
      // reorged back into the mempool / shallower chain before a voucher was signed
      this.db.updateDeposit(txid, vout, conf, "seen");
      res.reorged++;
    } else if (existing.status === "seen" && conf >= this.cfg.confirmations) {
      // dust below the minimum ends in below_min (final: no voucher, no further gettransaction re-checks)
      const final = BigInt(existing.amount_units) < this.cfg.minDepositUnits ? "below_min" : "confirmed";
      this.db.updateDeposit(txid, vout, conf, final);
      if (final === "confirmed") res.confirmed++;
    } else if (existing.status === "reorged" && conf >= 0) {
      // came back into the best chain
      const deep = conf >= this.cfg.confirmations;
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
    private p: { chainId: number; claimContract: `0x${string}`; validitySeconds: number; minDepositUnits: bigint; confirmations: number },
  ) {}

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
      if (!d.evm_address || d.confirmations < this.p.confirmations) continue;
      if (BigInt(d.amount_units) < this.p.minDepositUnits) continue;
      await this.sign(d, nowSeconds);
      this.db.updateDeposit(d.txid, d.vout, d.confirmations, "voucher_signed");
      n++;
    }
    // refresh vouchers that expire within the next hour (still unclaimed: claimed ones are status "claimed")
    for (const d of this.db.depositsByStatus("voucher_signed")) {
      const v = this.db.vouchersFor(d.evm_address ?? "").find((x) => x.wrap_id === d.wrap_id);
      if (v && v.deadline < nowSeconds + 3600 && d.confirmations >= this.p.confirmations) await this.sign(d, nowSeconds);
    }
    return n;
  }
}
