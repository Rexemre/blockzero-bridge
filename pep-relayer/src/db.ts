import Database from "better-sqlite3";

/**
 * seen -> confirmed -> voucher_signed -> claimed (on BSC)
 * reorged: the PEP tx left the best chain before minting; orphan: paid to a wallet address without EVM mapping
 * (manual review, never auto-refunded); over_cap: above PepWrapClaim.maxClaimAmount (manual review).
 */
export type DepositStatus = "seen" | "confirmed" | "voucher_signed" | "claimed" | "reorged" | "orphan" | "over_cap";

export interface DepositRow {
  txid: string;
  vout: number;
  pep_address: string;
  evm_address: string | null;
  amount_units: string;
  confirmations: number;
  status: DepositStatus;
  wrap_id: string | null;
  first_seen: string;
  updated_at: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS deposit_addresses (
  pep_address TEXT PRIMARY KEY,
  evm_address TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS deposit_addresses_evm ON deposit_addresses(evm_address);
CREATE TABLE IF NOT EXISTS deposits (
  txid TEXT NOT NULL,
  vout INTEGER NOT NULL,
  pep_address TEXT NOT NULL,
  evm_address TEXT,
  amount_units TEXT NOT NULL,
  confirmations INTEGER NOT NULL,
  status TEXT NOT NULL,
  wrap_id TEXT,
  first_seen TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (txid, vout)
);
CREATE TABLE IF NOT EXISTS vouchers (
  wrap_id TEXT PRIMARY KEY,
  txid TEXT NOT NULL,
  vout INTEGER NOT NULL,
  to_address TEXT NOT NULL,
  amount_units TEXT NOT NULL,
  deadline INTEGER NOT NULL,
  signature TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cursor (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- Append-only audit trail: every state change of a deposit, voucher or payout lands here.
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  event TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
`;

export class PepDb {
  readonly db: Database.Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(SCHEMA);
  }

  now(): string {
    return new Date().toISOString();
  }

  audit(event: string, data: Record<string, unknown>): void {
    this.db.prepare("INSERT INTO audit_log (ts, event, data) VALUES (?, ?, ?)").run(this.now(), event, JSON.stringify(data));
  }

  addDepositAddress(pepAddress: string, evmAddress: string): void {
    this.db.prepare("INSERT INTO deposit_addresses (pep_address, evm_address, created_at) VALUES (?, ?, ?)")
      .run(pepAddress, evmAddress.toLowerCase(), this.now());
    this.audit("deposit_address_created", { pepAddress, evmAddress: evmAddress.toLowerCase() });
  }

  depositAddressFor(evmAddress: string): string | null {
    const r = this.db.prepare("SELECT pep_address FROM deposit_addresses WHERE evm_address = ? ORDER BY created_at LIMIT 1")
      .get(evmAddress.toLowerCase()) as { pep_address: string } | undefined;
    return r?.pep_address ?? null;
  }

  evmFor(pepAddress: string): string | null {
    const r = this.db.prepare("SELECT evm_address FROM deposit_addresses WHERE pep_address = ?").get(pepAddress) as
      | { evm_address: string }
      | undefined;
    return r?.evm_address ?? null;
  }

  getDeposit(txid: string, vout: number): DepositRow | undefined {
    return this.db.prepare("SELECT * FROM deposits WHERE txid = ? AND vout = ?").get(txid, vout) as DepositRow | undefined;
  }

  insertDeposit(row: Omit<DepositRow, "first_seen" | "updated_at">): void {
    const t = this.now();
    this.db.prepare(
      `INSERT INTO deposits (txid, vout, pep_address, evm_address, amount_units, confirmations, status, wrap_id, first_seen, updated_at)
       VALUES (@txid, @vout, @pep_address, @evm_address, @amount_units, @confirmations, @status, @wrap_id, @first_seen, @updated_at)`,
    ).run({ ...row, first_seen: t, updated_at: t });
    this.audit("deposit_seen", { ...row });
  }

  updateDeposit(txid: string, vout: number, confirmations: number, status: DepositStatus): void {
    const prev = this.getDeposit(txid, vout);
    this.db.prepare("UPDATE deposits SET confirmations = ?, status = ?, updated_at = ? WHERE txid = ? AND vout = ?")
      .run(confirmations, status, this.now(), txid, vout);
    if (prev && prev.status !== status) this.audit("deposit_status", { txid, vout, from: prev.status, to: status, confirmations });
  }

  depositsByStatus(status: DepositStatus): DepositRow[] {
    return this.db.prepare("SELECT * FROM deposits WHERE status = ? ORDER BY first_seen").all(status) as DepositRow[];
  }

  saveVoucher(v: { wrapId: string; txid: string; vout: number; to: string; amount: bigint; deadline: bigint; signature: string }): void {
    this.db.prepare(
      `INSERT INTO vouchers (wrap_id, txid, vout, to_address, amount_units, deadline, signature, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(wrap_id) DO UPDATE SET deadline = excluded.deadline, signature = excluded.signature`,
    ).run(v.wrapId, v.txid, v.vout, v.to.toLowerCase(), v.amount.toString(), Number(v.deadline), v.signature, this.now());
    this.audit("voucher_signed", { wrapId: v.wrapId, txid: v.txid, vout: v.vout, to: v.to.toLowerCase(), amount: v.amount.toString(), deadline: Number(v.deadline) });
  }

  vouchersFor(evmAddress: string): { wrap_id: string; txid: string; vout: number; amount_units: string; deadline: number; signature: string }[] {
    return this.db.prepare("SELECT * FROM vouchers WHERE to_address = ? ORDER BY created_at").all(evmAddress.toLowerCase()) as any[];
  }

  getCursor(key: string): string | null {
    const r = this.db.prepare("SELECT value FROM cursor WHERE key = ?").get(key) as { value: string } | undefined;
    return r?.value ?? null;
  }

  setCursor(key: string, value: string): void {
    this.db.prepare("INSERT INTO cursor (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  auditCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM audit_log").get() as { n: number }).n;
  }
}
