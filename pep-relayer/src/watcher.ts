import type { LocalAccount } from "viem";
import type { PepDb } from "./db.js";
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
  reorgAfterVoucher: string[];
}

/**
 * Detects PEP deposits to the per-user deposit addresses of the node wallet.
 *
 * Cursor rule (lesson from the Aug-2026 BLOZ cursor incident): listsinceblock(cursor, N) returns every wallet tx
 * since `cursor` and a `lastblock` that lags the tip by N-1 blocks, so not-yet-confirmed deposits are listed again on
 * the next poll. The cursor is only ever set to that returned `lastblock`, never to a separately fetched tip.
 */
export class DepositWatcher {
  constructor(private rpc: PepRpc, private db: PepDb, private cfg: WatcherConfig) {}

  async poll(): Promise<PollResult> {
    const res: PollResult = { newDeposits: 0, confirmed: 0, reorged: 0, orphans: 0, reorgAfterVoucher: [] };
    const cursor = this.db.getCursor(CURSOR_KEY);
    const { transactions, lastblock } = await this.rpc.listSinceBlock(cursor, this.cfg.confirmations);

    for (const tx of transactions) {
      if (tx.category !== "receive" || !tx.address) continue;
      const label = tx.label ?? tx.account ?? "";
      if (label.startsWith("reserve-")) continue; // own reserve top-ups (BLOZ orphan trap of 22.10.2026)

      const existing = this.db.getDeposit(tx.txid, tx.vout);
      const conf = tx.confirmations;

      if (existing && existing.status === "voucher_signed" && conf < this.cfg.confirmations) {
        // deposit lost depth after the voucher was signed (reorg back to mempool or double spend): alarm, the
        // health check pauses PepWrapClaim (stage 3)
        this.db.audit("reorg_after_voucher", { txid: tx.txid, vout: tx.vout, wrapId: existing.wrap_id, confirmations: conf });
        res.reorgAfterVoucher.push(`${tx.txid}:${tx.vout}`);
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
        let status: "seen" | "confirmed" | "orphan" | "over_cap" = conf >= this.cfg.confirmations ? "confirmed" : "seen";
        if (!evm) status = "orphan";
        else if (amount > this.cfg.maxClaimUnits) status = "over_cap";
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

      if (existing.status === "confirmed" && conf < this.cfg.confirmations) {
        // reorged back into the mempool / shallower chain before a voucher was signed
        this.db.updateDeposit(tx.txid, tx.vout, conf, "seen");
        res.reorged++;
      } else if (existing.status === "seen" && conf >= this.cfg.confirmations) {
        this.db.updateDeposit(tx.txid, tx.vout, conf, "confirmed");
        res.confirmed++;
      } else if (existing.status === "reorged" && conf >= 0) {
        // came back into the best chain
        this.db.updateDeposit(tx.txid, tx.vout, conf, conf >= this.cfg.confirmations ? "confirmed" : "seen");
      } else if (existing.confirmations !== conf) {
        this.db.updateDeposit(tx.txid, tx.vout, conf, existing.status);
      }
    }

    this.db.setCursor(CURSOR_KEY, lastblock);
    return res;
  }
}

/** Signs EIP-712 vouchers for confirmed deposits; the user redeems them on BSC (PepWrapClaim.claim). */
export class VoucherIssuer {
  constructor(
    private db: PepDb,
    private signer: LocalAccount,
    private p: { chainId: number; claimContract: `0x${string}`; validitySeconds: number; minDepositUnits: bigint; confirmations: number },
  ) {}

  async issue(nowSeconds = Math.floor(Date.now() / 1000)): Promise<number> {
    let n = 0;
    for (const d of this.db.depositsByStatus("confirmed")) {
      if (!d.evm_address || d.confirmations < this.p.confirmations) continue;
      const amount = BigInt(d.amount_units);
      if (amount < this.p.minDepositUnits) continue;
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
      this.db.updateDeposit(d.txid, d.vout, d.confirmations, "voucher_signed");
      n++;
    }
    return n;
  }
}
