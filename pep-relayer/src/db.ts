import Database from "better-sqlite3";

/**
 * seen -> confirmed -> voucher_signed -> claimed (on BSC)
 * reorged: the PEP tx left the best chain before minting; orphan: paid to a wallet address without EVM mapping
 * (manual review, never auto-refunded); over_cap: above PepWrapClaim.maxClaimAmount (manual review);
 * below_min: confirmed but below the minimum deposit (final, no voucher, no further re-checks; manual review).
 */
export type DepositStatus = "seen" | "confirmed" | "voucher_signed" | "claimed" | "reorged" | "orphan" | "over_cap" | "below_min";

/**
 * queued -> paying (set BEFORE sendtoaddress) -> paid. held: above the per-unwrap or daily payout limit (manual);
 * invalid: destination failed the offline or node address check (never paid automatically);
 * needs_review: crashed between "paying" and storing the txid and no wallet tx with our comment was found (never resent).
 */
export type UnwrapStatus = "queued" | "paying" | "paid" | "held" | "invalid" | "needs_review";

export interface UnwrapRow {
  id: number;
  evm_tx: string;
  bsc_block: number;
  user: string;
  amount_units: string;
  fee_units: string;
  pep_address: string;
  status: UnwrapStatus;
  pep_txid: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  paid_at: string | null;
  attempts: number;
}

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
CREATE TABLE IF NOT EXISTS unwraps (
  id INTEGER PRIMARY KEY,
  evm_tx TEXT NOT NULL,
  bsc_block INTEGER NOT NULL,
  user TEXT NOT NULL,
  amount_units TEXT NOT NULL,
  fee_units TEXT NOT NULL,
  pep_address TEXT NOT NULL,
  status TEXT NOT NULL,
  pep_txid TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  paying_at TEXT,
  paid_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS unwraps_user ON unwraps(user);
CREATE INDEX IF NOT EXISTS unwraps_status ON unwraps(status);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- WrapClaimed events as seen on BSC (gross amount incl. fee = the supply increase), for the supply invariant (A4).
CREATE TABLE IF NOT EXISTS claims (
  wrap_id TEXT PRIMARY KEY,
  to_address TEXT NOT NULL,
  amount_units TEXT NOT NULL,
  fee_units TEXT NOT NULL,
  evm_tx TEXT NOT NULL,
  bsc_block INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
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
    this.migrate();
  }

  /** Idempotent column additions for databases created by an earlier stage. */
  private migrate(): void {
    const cols = (t: string) => new Set((this.db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name));
    const u = cols("unwraps");
    if (!u.has("paying_at")) this.db.exec("ALTER TABLE unwraps ADD COLUMN paying_at TEXT");
    if (!u.has("paid_at")) this.db.exec("ALTER TABLE unwraps ADD COLUMN paid_at TEXT");
    if (!u.has("attempts")) this.db.exec("ALTER TABLE unwraps ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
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

  depositByWrapId(wrapId: string): DepositRow | undefined {
    return this.db.prepare("SELECT * FROM deposits WHERE wrap_id = ?").get(wrapId.toLowerCase()) as DepositRow | undefined;
  }

  depositsFor(evmAddress: string): DepositRow[] {
    return this.db.prepare("SELECT * FROM deposits WHERE evm_address = ? ORDER BY first_seen").all(evmAddress.toLowerCase()) as DepositRow[];
  }

  /** Records a WrapClaimed event once (idempotent on wrapId). Returns false if already recorded. */
  recordClaim(c: { wrapId: string; to: string; amount: bigint; fee: bigint; evmTx: string; bscBlock: bigint }): boolean {
    const r = this.db.prepare(
      "INSERT OR IGNORE INTO claims (wrap_id, to_address, amount_units, fee_units, evm_tx, bsc_block, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(c.wrapId.toLowerCase(), c.to.toLowerCase(), c.amount.toString(), c.fee.toString(), c.evmTx, Number(c.bscBlock), this.now());
    if (r.changes === 0) return false;
    this.audit("claim_event", { wrapId: c.wrapId.toLowerCase(), to: c.to.toLowerCase(), amount: c.amount.toString(), fee: c.fee.toString(), evmTx: c.evmTx, bscBlock: Number(c.bscBlock) });
    return true;
  }

  /**
   * Supply the DB explains at BSC block `block`: Σ WrapClaimed.amount (gross; mints amount-fee to the user + fee to the
   * fee recipient) − Σ UnwrapRequested.amount (net; PepBridge burns amount-fee and only transfers the fee). Exact.
   */
  hasClaim(wrapId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM claims WHERE wrap_id = ?").get(wrapId.toLowerCase());
  }

  hasUnwrap(id: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM unwraps WHERE id = ?").get(id);
  }

  explainedSupplyAt(block: bigint): bigint {
    const c = this.db.prepare("SELECT amount_units FROM claims WHERE bsc_block <= ?").all(Number(block)) as { amount_units: string }[];
    const u = this.db.prepare("SELECT amount_units FROM unwraps WHERE bsc_block <= ?").all(Number(block)) as { amount_units: string }[];
    return c.reduce((a, r) => a + BigInt(r.amount_units), 0n) - u.reduce((a, r) => a + BigInt(r.amount_units), 0n);
  }

  /** WrapClaimed seen on BSC (or claimed(wrapId) == true): final state of a deposit. */
  markClaimed(wrapId: string, evmTx: string | null): boolean {
    const d = this.depositByWrapId(wrapId);
    if (!d || d.status === "claimed") return false;
    this.db.prepare("UPDATE deposits SET status = 'claimed', updated_at = ? WHERE txid = ? AND vout = ?").run(this.now(), d.txid, d.vout);
    this.audit("deposit_status", { txid: d.txid, vout: d.vout, from: d.status, to: "claimed", evmTx });
    return true;
  }

  // ---- unwraps ----

  getUnwrap(id: number): UnwrapRow | undefined {
    return this.db.prepare("SELECT * FROM unwraps WHERE id = ?").get(id) as UnwrapRow | undefined;
  }

  /** Inserts an UnwrapRequested event once (idempotent on the on-chain id). Returns false if already known. */
  insertUnwrap(u: { id: number; evmTx: string; bscBlock: number; user: string; amountUnits: bigint; feeUnits: bigint; pepAddress: string; status: UnwrapStatus; error?: string | null }): boolean {
    const t = this.now();
    const r = this.db.prepare(
      `INSERT OR IGNORE INTO unwraps (id, evm_tx, bsc_block, user, amount_units, fee_units, pep_address, status, pep_txid, error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    ).run(u.id, u.evmTx, u.bscBlock, u.user.toLowerCase(), u.amountUnits.toString(), u.feeUnits.toString(), u.pepAddress, u.status, u.error ?? null, t, t);
    if (r.changes === 0) return false;
    this.audit("unwrap_requested", { id: u.id, evmTx: u.evmTx, bscBlock: u.bscBlock, user: u.user.toLowerCase(), amount: u.amountUnits.toString(), fee: u.feeUnits.toString(), pepAddress: u.pepAddress, status: u.status, error: u.error ?? null });
    return true;
  }

  setUnwrapStatus(id: number, status: UnwrapStatus, extra: { pepTxid?: string; error?: string | null; failedAttempt?: boolean } = {}): void {
    const prev = this.getUnwrap(id);
    if (!prev) throw new Error(`unknown unwrap ${id}`);
    const t = this.now();
    this.db.prepare(
      `UPDATE unwraps SET status = @status, pep_txid = COALESCE(@txid, pep_txid), error = @error, updated_at = @t,
         paying_at = CASE WHEN @status = 'paying' THEN @t ELSE paying_at END,
         paid_at = CASE WHEN @status = 'paid' THEN @t ELSE paid_at END,
         attempts = attempts + @inc
       WHERE id = @id`,
    ).run({ status, txid: extra.pepTxid ?? null, error: extra.error ?? null, t, id, inc: extra.failedAttempt ? 1 : 0 });
    this.audit("unwrap_status", { id, from: prev.status, to: status, pepTxid: extra.pepTxid ?? prev.pep_txid, error: extra.error ?? null });
  }

  /**
   * Atomic queued -> paying (audit A11): only one process / one loop iteration can take a row; false = someone else
   * took it or its status changed meanwhile, do not send.
   */
  takeForPaying(id: number): boolean {
    const t = this.now();
    const r = this.db.prepare("UPDATE unwraps SET status = 'paying', paying_at = ?, updated_at = ?, error = NULL WHERE id = ? AND status = 'queued'").run(t, t, id);
    if (r.changes !== 1) return false;
    this.audit("unwrap_status", { id, from: "queued", to: "paying", pepTxid: null, error: null });
    return true;
  }

  /**
   * Single-instance lease for `serve` (audit A11): a second serve on the same DB refuses to start while the holder's
   * heartbeat is fresh. Taken in one IMMEDIATE transaction, so two starts cannot both win.
   */
  acquireLease(owner: string, staleMs = 90_000, now = Date.now()): { ok: true } | { ok: false; holder: string; ageS: number } {
    const tx = this.db.transaction(() => {
      const cur = this.getKv("serve_lease");
      if (cur) {
        const l = JSON.parse(cur) as { owner: string; beat: number };
        if (l.owner !== owner && now - l.beat < staleMs) return { ok: false as const, holder: l.owner, ageS: Math.round((now - l.beat) / 1000) };
      }
      this.setKv("serve_lease", JSON.stringify({ owner, beat: now }));
      return { ok: true as const };
    });
    return tx.immediate();
  }

  /** Heartbeat; false = the lease was taken over (stale) by another process: stop at once. */
  renewLease(owner: string, now = Date.now()): boolean {
    const tx = this.db.transaction(() => {
      const cur = this.getKv("serve_lease");
      if (cur && (JSON.parse(cur) as { owner: string }).owner !== owner) return false;
      this.setKv("serve_lease", JSON.stringify({ owner, beat: now }));
      return true;
    });
    return tx.immediate();
  }

  releaseLease(owner: string): void {
    const cur = this.getKv("serve_lease");
    if (cur && (JSON.parse(cur) as { owner: string }).owner === owner) this.setKv("serve_lease", "");
  }

  /**
   * Binds the DB to one deployment (audit A12): chainId + the three contract addresses are stored on first use;
   * a different deployment later throws (a redeploy needs a new DB and a migration, see docs/pep/BETRIEB.md).
   */
  bindDeployment(d: { chainId: number; wPEP: string; pepWrapClaim: string; pepBridge: string }): void {
    const want = JSON.stringify({ chainId: d.chainId, wPEP: d.wPEP.toLowerCase(), pepWrapClaim: d.pepWrapClaim.toLowerCase(), pepBridge: d.pepBridge.toLowerCase() });
    const have = this.getKv("deployment");
    if (!have) {
      this.setKv("deployment", want);
      this.audit("deployment_bound", JSON.parse(want));
      return;
    }
    if (have !== want) throw new Error(`DB belongs to another deployment: DB ${have}, config ${want} (refusing to start)`);
  }

  /** Per-step status for the API / pep-health (audit A9): ok, since (ISO of the current state), last ok, last error. */
  setStep(name: string, ok: boolean, error: string | null, nowIso = this.now()): void {
    const prev = this.getKv(`step:${name}`);
    const p = prev ? (JSON.parse(prev) as { ok: boolean; since: string; lastOk: string | null }) : null;
    const since = p && p.ok === ok ? p.since : nowIso;
    this.setKv(`step:${name}`, JSON.stringify({ ok, since, lastOk: ok ? nowIso : p?.lastOk ?? null, error: ok ? null : error }));
  }

  steps(): Record<string, { ok: boolean; since: string; lastOk: string | null; error: string | null }> {
    const rows = this.db.prepare("SELECT key, value FROM kv WHERE key LIKE 'step:%'").all() as { key: string; value: string }[];
    return Object.fromEntries(rows.map((r) => [r.key.slice(5), JSON.parse(r.value)]));
  }

  /** Operator release of a held / needs_review unwrap back into the payout queue (audited, attempts reset). */
  releaseUnwrap(id: number, note: string): void {
    const u = this.getUnwrap(id);
    if (!u) throw new Error(`unknown unwrap ${id}`);
    if (u.status !== "held" && u.status !== "needs_review") throw new Error(`unwrap ${id} is ${u.status}, only held/needs_review can be released`);
    this.db.prepare("UPDATE unwraps SET status = 'queued', attempts = 0, error = NULL, updated_at = ? WHERE id = ?").run(this.now(), id);
    this.setKv(`released:${id}`, "1"); // exempt from the restore guard
    this.audit("unwrap_released", { id, from: u.status, note, previousError: u.error });
  }

  /** Sum of amounts per status group, for the reserve proof (liabilities). */
  sumUnwraps(statuses: UnwrapStatus[]): bigint {
    const rows = this.db.prepare(`SELECT amount_units FROM unwraps WHERE status IN (${statuses.map(() => "?").join(",")})`).all(...statuses) as { amount_units: string }[];
    return rows.reduce((a, r) => a + BigInt(r.amount_units), 0n);
  }

  sumDeposits(status: DepositStatus): bigint {
    const rows = this.db.prepare("SELECT amount_units FROM deposits WHERE status = ?").all(status) as { amount_units: string }[];
    return rows.reduce((a, r) => a + BigInt(r.amount_units), 0n);
  }

  /** pep_txid values already attributed to an unwrap (a wallet send is matched to at most one unwrap). */
  assignedPepTxids(): Set<string> {
    const rows = this.db.prepare("SELECT pep_txid FROM unwraps WHERE pep_txid IS NOT NULL").all() as { pep_txid: string }[];
    return new Set(rows.map((r) => r.pep_txid));
  }

  /** Rows paid in [fromIso, untilIso] (confirmation watch of fresh payouts). */
  paidBetween(fromIso: string, untilIso: string): UnwrapRow[] {
    return this.db.prepare("SELECT * FROM unwraps WHERE status = 'paid' AND paid_at >= ? AND paid_at <= ? ORDER BY id").all(fromIso, untilIso) as UnwrapRow[];
  }

  /**
   * Restore guard (after putting back a DB and/or wallet backup): halt, mark every queued/paying unwrap up to
   * `bscBlock` needs_review, remember the block so rows rescanned later are not paid either, and force a full
   * wallet re-index. Each row then needs an operator `release` after reconciliation.
   */
  restoreGuard(bscBlock: number, note: string): number {
    this.halt(`restore guard up to BSC block ${bscBlock}: ${note}`);
    const rows = this.db.prepare("SELECT id, status FROM unwraps WHERE status IN ('queued','paying') AND bsc_block <= ?").all(bscBlock) as { id: number; status: string }[];
    for (const r of rows) this.setUnwrapStatus(r.id, "needs_review", { error: `restore guard (BSC block <= ${bscBlock})` });
    const prev = Number(this.getKv("restore_guard_block") || "0");
    this.setKv("restore_guard_block", String(Math.max(prev, bscBlock)));
    this.setKv("wallet_full_scan", "1");
    this.audit("restore_guard", { bscBlock, note, rows: rows.map((r) => r.id) });
    return rows.length;
  }

  unwrapsByStatus(status: UnwrapStatus): UnwrapRow[] {
    return this.db.prepare("SELECT * FROM unwraps WHERE status = ? ORDER BY id").all(status) as UnwrapRow[];
  }

  unwrapsFor(evmAddress: string): UnwrapRow[] {
    return this.db.prepare("SELECT * FROM unwraps WHERE user = ? ORDER BY id").all(evmAddress.toLowerCase()) as UnwrapRow[];
  }

  maxUnwrapId(): number | null {
    return (this.db.prepare("SELECT MAX(id) AS m FROM unwraps").get() as { m: number | null }).m;
  }

  unwrapCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM unwraps").get() as { n: number }).n;
  }

  /** Sum of payouts started (paying/paid/needs_review) at or after `sinceIso`, for the rolling daily limit. */
  payoutsSince(sinceIso: string): bigint {
    const rows = this.db.prepare(
      "SELECT amount_units FROM unwraps WHERE status IN ('paying','paid','needs_review') AND paying_at >= ?",
    ).all(sinceIso) as { amount_units: string }[];
    return rows.reduce((a, r) => a + BigInt(r.amount_units), 0n);
  }

  // ---- halt switch ----

  getKv(key: string): string | null {
    const r = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
    return r?.value ?? null;
  }

  setKv(key: string, value: string): void {
    this.db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  /** Halt = no new vouchers, no payouts. Cleared only by an operator (`index.ts unhalt "<note>"`). First reason wins. */
  halt(reason: string): boolean {
    if (this.getKv("halted") === "1") return false;
    this.setKv("halted", "1");
    this.setKv("halted_reason", reason);
    this.setKv("halted_since", this.now());
    this.audit("halted", { reason });
    return true;
  }

  unhalt(operatorNote: string): void {
    this.audit("unhalted", { note: operatorNote, previousReason: this.getKv("halted_reason") });
    this.setKv("halted", "0");
  }

  haltState(): { active: boolean; reason: string | null; since: string | null } {
    const active = this.getKv("halted") === "1";
    return { active, reason: active ? this.getKv("halted_reason") : null, since: active ? this.getKv("halted_since") : null };
  }

  countsByStatus(table: "deposits" | "unwraps"): Record<string, number> {
    const rows = this.db.prepare(`SELECT status, COUNT(*) AS n FROM ${table} GROUP BY status`).all() as { status: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  }

  addressesCreatedSince(sinceIso: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM deposit_addresses WHERE created_at >= ?").get(sinceIso) as { n: number }).n;
  }

  auditCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM audit_log").get() as { n: number }).n;
  }
}
