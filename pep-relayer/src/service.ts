import type { LocalAccount } from "viem";
import type { PepDb } from "./db.js";
import { isValidPepAddress, type PepNetwork } from "./pep-address.js";
import { pepToUnits, RpcError, type PepRpc } from "./pep-rpc.js";
import { DepositWatcher, VoucherIssuer, type ConfirmationTier } from "./watcher.js";
import { BscScanner, type BscChain, type ChainLimits, type PauseTarget } from "./bsc.js";
import { PayoutWorker, type PayoutConfig } from "./payout.js";

export interface RelayerOptions {
  /** Shortfall duration before the automatic halt + pause (default UNDERCOVER_HALT_MS, audit B2). */
  undercoverHaltMs?: number;
  mode: "preview" | "live";
  depositsEnabled: boolean;
  network: PepNetwork;
  confirmations: number;
  /** Depth by amount (audit A8). */
  tiers?: ConfirmationTier[];
  minDepositUnits: bigint;
  /** Local ceiling; the effective one is min(this, PepWrapClaim.maxClaimAmount). */
  maxClaimUnits: bigint;
  chainId: number;
  contracts: { wPEP: `0x${string}`; pepWrapClaim: `0x${string}`; pepBridge: `0x${string}` };
  bsc: { startBlock: bigint; lagBlocks: bigint; chunkBlocks: bigint };
  voucherValiditySeconds: number;
  /** Voucher signer (live mode only). */
  signer: LocalAccount | null;
  payout: PayoutConfig;
  coldAddresses: string[];
  newAddressesPerHour: number;
  /** New deposit addresses per client IP and hour (on top of the global limit). */
  newAddressesPerIpHour?: number;
  walletPassphrase: string;
  unlockSeconds: number;
  /**
   * Governance watch (audit A1/A7): fee, fee recipient, claim signer and (optionally) limit ceilings that must hold
   * on-chain; anything else halts + pauses. Admins = the only accounts that may receive DEFAULT_ADMIN / FEE_MANAGER.
   */
  expected?: { feeBps: number; feeRecipient: string; admins: string[]; maxClaimUnits: bigint | null; dailyCapUnits: bigint | null };
}

export interface InvariantState {
  ok: boolean;
  ts: string;
  reason: string | null;
  cursor: string | null;
  supplyAtCursor: string | null;
  explainedSupply: string | null;
  reserveUnits: string | null;
  liabilitiesUnits: string | null;
}

/** Consecutive reserve-below-liabilities measurements before the automatic halt + pause (see checkInvariants). */
export const UNDERCOVER_HALT_AFTER = 2;
/**
 * ...and the shortfall must have lasted this long (audit B2): an own sweep hot -> cold (or refill) leaves the hot
 * balance at once but reaches the watch-only cold address only with its first confirmation (~1 min), so a short dip
 * blocks payouts/vouchers but must not pause the contracts (unpausing needs the admin).
 */
export const UNDERCOVER_HALT_MS = 15 * 60_000;

export interface StepLog {
  step: string;
  ok: boolean;
  info?: unknown;
  error?: string;
}

/** Ties the pieces together; one `cycle()` = watcher -> vouchers -> BSC scan -> payouts. Each step fails alone. */
export class Relayer {
  readonly watcher: DepositWatcher;
  readonly scanner: BscScanner;
  readonly payout: PayoutWorker;
  readonly issuer: VoucherIssuer | null;
  limits: ChainLimits | null = null;
  lastCycle: StepLog[] = [];
  private pausing = false;
  /** Serializes deposit-address creation: limit check, getnewaddress and insert run as one unit (no parallel bypass). */
  private addrLock: Promise<unknown> = Promise.resolve();
  private ipCreations = new Map<string, number[]>();

  constructor(readonly rpc: PepRpc, readonly db: PepDb, readonly chain: BscChain, readonly o: RelayerOptions) {
    this.watcher = new DepositWatcher(rpc, db, { confirmations: o.confirmations, tiers: o.tiers, maxClaimUnits: o.maxClaimUnits, minDepositUnits: o.minDepositUnits });
    this.scanner = new BscScanner(chain, db, rpc, {
      ...o.bsc,
      network: o.network,
      expectedAdmins: o.expected?.admins,
      claimContract: o.contracts.pepWrapClaim,
      wPEP: o.contracts.wPEP,
    });
    this.payout = new PayoutWorker(rpc, db, {
      ...o.payout,
      enabled: o.mode === "live" && o.payout.enabled,
      preflight: () => this.checkInvariants(),
      unsettledOutputs: () => [...db.depositsByStatus("seen"), ...db.depositsByStatus("reorged")].map((d) => ({ txid: d.txid, vout: d.vout })),
    });
    this.issuer =
      o.mode === "live" && o.signer
        ? new VoucherIssuer(
            db,
            o.signer,
            {
              chainId: o.chainId,
              claimContract: o.contracts.pepWrapClaim,
              validitySeconds: o.voucherValiditySeconds,
              minDepositUnits: o.minDepositUnits,
              confirmations: o.confirmations,
              tiers: o.tiers,
            },
            rpc,
          )
        : null;
  }

  /** Depth a deposit of `units` needs (API: shown per deposit). */
  requiredConfirmations(units: bigint | string): number {
    return this.watcher.need(units);
  }

  get depositsOpen(): boolean {
    return this.o.mode === "live" && this.o.depositsEnabled && !!this.issuer && !this.db.haltState().active;
  }

  /** Effective claim ceiling (keeps the watcher's over_cap rule in line with the contract). */
  private applyLimits(l: ChainLimits): void {
    this.limits = l;
    const eff = l.maxClaimUnits < this.o.maxClaimUnits ? l.maxClaimUnits : this.o.maxClaimUnits;
    this.watcher.cfg.maxClaimUnits = eff;
  }

  /**
   * Automatic emergency stop after every halt (reorg_after_voucher, unknown/mismatching claim, supply mismatch,
   * reserve below liabilities, unexpected governance change): pause PepWrapClaim (no minting) and PepBridge (no new
   * burns while payouts are stopped; skipped if the pauser has no role there). wPEP itself (all transfers) only on
   * signs of unbacked minting (kv pause_wpep). Each contract once per halt; `unhalt` resets.
   */
  async guard(): Promise<StepLog> {
    const h = this.db.haltState();
    if (!h.active || this.pausing) return { step: "guard", ok: true, info: h.active ? "pausing" : "not halted" };
    const targets: PauseTarget[] = ["claim", "bridge"];
    if (this.db.getKv("pause_wpep") === "1") targets.push("wpep");
    if (targets.every((t) => this.db.getKv(`${t}_pause_tx`))) return { step: "guard", ok: true, info: "paused already handled" };
    this.pausing = true;
    const done: Record<string, string> = {};
    try {
      for (const t of targets) {
        if (this.db.getKv(`${t}_pause_tx`)) continue;
        const hash = this.chain.pause ? await this.chain.pause(t) : t === "claim" ? await this.chain.pauseClaim() : "norole";
        if (hash === null || (hash === "norole" && t === "claim")) {
          if (this.db.getKv("pause_needed") !== "1") {
            this.db.setKv("pause_needed", "1");
            this.db.audit("pause_needed", { reason: h.reason, target: t, why: hash === null ? "no pauser key" : "pauser has no PAUSER_ROLE" });
          }
          console.error(`[wpep] HALTED (${h.reason}): ${t} must be paused by hand -> pause_needed`);
          return { step: "guard", ok: false, error: "pause_needed" };
        }
        this.db.setKv(`${t}_pause_tx`, hash);
        done[t] = hash;
        if (hash !== "norole") {
          this.db.audit(`${t}_paused`, { tx: hash, reason: h.reason });
          console.error(`[wpep] HALTED (${h.reason}): ${t} paused, tx ${hash}`);
        }
      }
      this.db.setKv("pause_needed", "");
      return { step: "guard", ok: true, info: { pauseTx: done.claim ?? null, paused: done } };
    } finally {
      this.pausing = false;
    }
  }

  /** Pauser role + BNB in kv "pauser" (API, pep-health crit when too low), at most every 10 min, live only. */
  private async refreshPauser(now = Date.now()): Promise<void> {
    if (this.o.mode !== "live" || !this.chain.pauserStatus) return;
    const prev = this.db.getKv("pauser");
    if (prev && now - Date.parse((JSON.parse(prev) as { at: string }).at) < 600_000) return;
    const ps = await this.chain.pauserStatus().catch(() => null);
    if (!ps) return;
    this.db.setKv("pauser", JSON.stringify({ address: ps.address, claimRole: ps.claimRole, bridgeRole: ps.bridgeRole, wpepRole: ps.wpepRole, bnbWei: ps.bnbWei.toString(), at: new Date(now).toISOString() }));
  }

  /** Governance state on BSC vs. the expected values (audit A7): unexpected -> halt (guard pauses). */
  checkGovernance(l: ChainLimits): string[] {
    const e = this.o.expected;
    if (!e) return [];
    const bad: string[] = [];
    if (l.feeBps !== e.feeBps) bad.push(`PepWrapClaim feeBps ${l.feeBps} != ${e.feeBps}`);
    if (l.bridgeFeeBps !== undefined && l.bridgeFeeBps !== e.feeBps) bad.push(`PepBridge feeBps ${l.bridgeFeeBps} != ${e.feeBps}`);
    if (l.claimFeeRecipient && l.claimFeeRecipient.toLowerCase() !== e.feeRecipient) bad.push(`PepWrapClaim feeRecipient ${l.claimFeeRecipient}`);
    if (l.bridgeFeeRecipient && l.bridgeFeeRecipient.toLowerCase() !== e.feeRecipient) bad.push(`PepBridge feeRecipient ${l.bridgeFeeRecipient}`);
    if (this.o.signer && l.claimSigner && l.claimSigner.toLowerCase() !== this.o.signer.address.toLowerCase()) bad.push(`claimSigner ${l.claimSigner} is not our signer`);
    if (e.maxClaimUnits !== null && l.maxClaimUnits > e.maxClaimUnits) bad.push(`maxClaimAmount ${l.maxClaimUnits} > expected ${e.maxClaimUnits}`);
    if (e.dailyCapUnits !== null && l.dailyMintCapUnits > e.dailyCapUnits) bad.push(`dailyMintCap ${l.dailyMintCapUnits} > expected ${e.dailyCapUnits}`);
    if (bad.length) {
      this.db.audit("governance_unexpected", { issues: bad });
      this.db.halt(`unexpected on-chain governance state: ${bad.join("; ")}`);
    }
    return bad;
  }

  /**
   * Money invariants (audit A4), checked every cycle and right before every voucher batch and every single payout.
   * 1. Supply: wPEP totalSupply at the BSC scan cursor == Σ WrapClaimed.amount − Σ UnwrapRequested.amount of all
   *    events up to the cursor (exact, no tolerance: the fee stays in the supply on both sides). More supply =
   *    unbacked minting -> halt + pause incl. wPEP; less = a burn we did not record -> halt + pause.
   * 2. Reserve: hot + cold >= liabilities. One shortfall blocks vouchers/payouts at once; a shortfall seen
   *    UNDERCOVER_HALT_AFTER times in a row and lasting UNDERCOVER_HALT_MS halts + pauses (absorbs read races and
   *    own sweeps/refills in flight, audit B2).
   * Unreadable = not ok (fail closed), no halt. Returns null when ok, else the reason.
   */
  async checkInvariants(): Promise<string | null> {
    const st: InvariantState = { ok: false, ts: this.db.now(), reason: null, cursor: null, supplyAtCursor: null, explainedSupply: null, reserveUnits: null, liabilitiesUnits: null };
    const finish = (reason: string | null) => {
      st.ok = reason === null;
      st.reason = reason;
      this.db.setKv("invariant", JSON.stringify(st));
      return reason;
    };
    const cur = this.scanner.cursor();
    if (cur === null) return finish("no BSC cursor yet");
    st.cursor = cur.toString();
    let supply: bigint;
    try {
      supply = await this.chain.totalSupply(cur);
    } catch (e) {
      return finish(`totalSupply at cursor ${cur} unreadable`);
    }
    const explained = this.db.explainedSupplyAt(cur);
    st.supplyAtCursor = supply.toString();
    st.explainedSupply = explained.toString();
    if (supply !== explained && this.scanner.gaps().length) {
      // audit B1: part of the scanned range was only block-scanned (getLogs down), claims through smart wallets may
      // be missing in the DB. Block vouchers/payouts, but no halt/pause until the getLogs backfill has run.
      this.db.audit("supply_mismatch_pending_backfill", { cursor: cur.toString(), supply: supply.toString(), explained: explained.toString() });
      return finish("supply mismatch pending getLogs backfill of block-scanned ranges");
    }
    if (supply !== explained) {
      this.db.audit("supply_mismatch", { cursor: cur.toString(), supply: supply.toString(), explained: explained.toString() });
      if (supply > explained) this.db.setKv("pause_wpep", "1");
      this.db.halt(`supply invariant broken at BSC block ${cur}: totalSupply ${supply} vs claims-unwraps ${explained}`);
      return finish("supply mismatch");
    }
    let r: Awaited<ReturnType<Relayer["reserve"]>>;
    try {
      r = await this.reserve();
    } catch {
      this.db.setKv("reserve_unreadable", this.db.now());
      return finish("reserve unreadable");
    }
    this.db.setKv("reserve_unreadable", "");
    const reserve = r.hotUnits + r.coldUnits;
    st.reserveUnits = reserve.toString();
    st.liabilitiesUnits = r.liabilitiesUnits.toString();
    if (reserve < r.liabilitiesUnits) {
      const n = Number(this.db.getKv("undercover_count") || "0") + 1;
      this.db.setKv("undercover_count", String(n));
      if (!this.db.getKv("undercover_since")) this.db.setKv("undercover_since", this.db.now());
      const since = this.db.getKv("undercover_since") as string;
      const lastedMs = Date.now() - Date.parse(since);
      if (n >= UNDERCOVER_HALT_AFTER && lastedMs >= (this.o.undercoverHaltMs ?? UNDERCOVER_HALT_MS)) {
        this.db.audit("reserve_below_liabilities", { reserve: reserve.toString(), liabilities: r.liabilitiesUnits.toString(), measurements: n, since });
        this.db.halt(`reserve ${reserve} below liabilities ${r.liabilitiesUnits} (${n} measurements since ${since})`);
      }
      return finish(`reserve ${reserve} below liabilities ${r.liabilitiesUnits}`);
    }
    this.db.setKv("undercover_count", "0");
    this.db.setKv("undercover_since", "");
    return finish(null);
  }

  async cycle(): Promise<StepLog[]> {
    const log: StepLog[] = [];
    const step = async (name: string, fn: () => Promise<unknown>): Promise<boolean> => {
      let entry: StepLog;
      try {
        entry = { step: name, ok: true, info: await fn() };
      } catch (e) {
        entry = { step: name, ok: false, error: e instanceof Error ? e.message.slice(0, 300) : String(e) };
      }
      log.push(entry);
      this.db.setStep(name, entry.ok, entry.error ?? null);
      return entry.ok;
    };
    const guard = async () => {
      const g = await this.guard().catch((e) => ({ step: "guard", ok: false, error: String(e) }) as StepLog);
      log.push(g);
      this.db.setStep("guard", g.ok, g.error ?? null);
    };
    await step("limits", async () => {
      const l = await this.chain.limits();
      this.applyLimits(l);
      const issues = this.checkGovernance(l);
      await this.refreshPauser();
      return { feeBps: l.feeBps, claimPaused: l.claimPaused, governanceIssues: issues.length };
    });
    const watcherOk = await step("watcher", () => this.watcher.poll());
    await step("bsc", () => this.scanner.scan());
    // A4: supply + reserve invariant on the fresh state of both chains
    const invariantOk = await step("invariants", async () => {
      const why = await this.checkInvariants();
      if (why) throw new Error(why);
      return "ok";
    });
    await guard();
    if (this.issuer) {
      // A13: vouchers only on a fresh, successful deposit poll; A4: and only while the invariants hold
      await step("vouchers", async () => {
        if (!watcherOk) throw new Error("skipped: watcher failed this cycle");
        if (!invariantOk) throw new Error("skipped: invariants not ok");
        return this.issuer!.issue();
      });
    }
    await step("payout", () => this.payout.run());
    this.db.setKv("last_cycle", this.db.now());
    this.lastCycle = log;
    return log;
  }

  // ---- used by the API ----

  async depositAddress(evm: string, now = new Date(), ip = ""): Promise<string> {
    const run = this.addrLock.then(() => this.depositAddressLocked(evm, now, ip));
    this.addrLock = run.catch(() => undefined);
    return run;
  }

  private async depositAddressLocked(evm: string, now: Date, ip: string): Promise<string> {
    const existing = this.db.depositAddressFor(evm);
    if (existing) return existing;
    const since = new Date(now.getTime() - 3600_000).toISOString();
    if (this.db.addressesCreatedSince(since) >= this.o.newAddressesPerHour) throw new RateLimited();
    const perIp = this.o.newAddressesPerIpHour ?? 5;
    const recent = (this.ipCreations.get(ip) ?? []).filter((t) => t > now.getTime() - 3600_000);
    if (ip && recent.length >= perIp) throw new RateLimited();
    let addr: string;
    try {
      addr = await this.rpc.getNewAddress(`wpep-dep-${evm.toLowerCase()}`);
    } catch (e) {
      // encrypted wallet with an empty keypool: refill (needs a short unlock) and retry once
      if (!(e instanceof RpcError && e.code === -12) || !this.o.walletPassphrase) throw e;
      await this.rpc.walletPassphrase(this.o.walletPassphrase, this.o.unlockSeconds);
      try {
        await this.rpc.keypoolRefill(200);
      } finally {
        await this.rpc.walletLock().catch(() => undefined);
      }
      addr = await this.rpc.getNewAddress(`wpep-dep-${evm.toLowerCase()}`);
    }
    if (!isValidPepAddress(addr, this.o.network)) throw new Error(`node returned an address that fails the offline check: ${addr}`);
    this.db.addDepositAddress(addr, evm);
    if (ip) {
      recent.push(now.getTime());
      this.ipCreations.set(ip, recent);
    }
    return addr;
  }

  /**
   * Reserve proof. Liabilities = wPEP totalSupply + PEP owed for burned but unpaid unwraps + PEP received for users
   * but not minted yet (confirmed deposits and unclaimed vouchers, gross: the claim mints amount incl. fee).
   */
  async reserve(): Promise<{ hotUnits: bigint; coldUnits: bigint; totalSupplyUnits: bigint; openUnwrapUnits: bigint; openVoucherUnits: bigint; reviewDepositUnits: bigint; bufferUnits: bigint; liabilitiesUnits: bigint; unsettledUnits: bigint }> {
    // A14: deposits that are not final yet (seen / reorged) are neither reserve nor liability: their UTXOs are taken
    // out of the hot balance (matched by txid:vout at the node), so an incoming deposit cannot hide a shortfall
    const unsettled = new Set([...this.db.depositsByStatus("seen"), ...this.db.depositsByStatus("reorged")].map((d) => `${d.txid}:${d.vout}`));
    const utxos = await this.rpc.listUnspentAll(1);
    let unsettledUnits = 0n;
    for (const u of utxos) if (u.txid !== undefined && unsettled.has(`${u.txid}:${u.vout}`) && u.spendable !== false) unsettledUnits += pepToUnits(u.amount);
    const hotUnits = pepToUnits(await this.rpc.getBalance(1)) - unsettledUnits;
    let coldUnits = 0n;
    if (this.o.coldAddresses.length) {
      for (const u of await this.rpc.listUnspent(1, this.o.coldAddresses)) coldUnits += pepToUnits(u.amount);
    }
    const totalSupplyUnits = await this.chain.totalSupply();
    const openUnwrapUnits = this.db.sumUnwraps(["queued", "paying", "held", "needs_review", "invalid"]);
    // a voucher claimed on BSC but not yet marked by the scanner is already in totalSupply: do not count it twice
    let openVoucherUnits = this.db.sumDeposits("confirmed");
    for (const d of this.db.depositsByStatus("voucher_signed")) {
      const claimed = d.wrap_id ? await this.claimedCached(d.wrap_id as `0x${string}`) : false;
      if (!claimed) openVoucherUnits += BigInt(d.amount_units);
    }
    // deposits under manual review still belong to their senders until resolved
    const reviewDepositUnits = this.db.sumDeposits("orphan") + this.db.sumDeposits("over_cap") + this.db.sumDeposits("below_min");
    let bufferUnits = 0n;
    for (const u of utxos) if ((u.account ?? "").startsWith("reserve-buffer")) bufferUnits += pepToUnits(u.amount);
    return {
      hotUnits, coldUnits, totalSupplyUnits, openUnwrapUnits, openVoucherUnits, reviewDepositUnits, bufferUnits, unsettledUnits,
      liabilitiesUnits: totalSupplyUnits + openUnwrapUnits + openVoucherUnits + reviewDepositUnits,
    };
  }

  private claimedSeen = new Set<string>();
  /** claimed(wrapId) on BSC; a true answer is final and remembered. */
  private async claimedCached(wrapId: `0x${string}`): Promise<boolean> {
    if (this.claimedSeen.has(wrapId)) return true;
    const c = await this.chain.isClaimed(wrapId);
    if (c) this.claimedSeen.add(wrapId);
    return c;
  }
}

/**
 * Start checks of `serve`; each failure throws a clear error and the service does not start.
 * A12: one DB = one deployment (chainId + contract addresses).
 * A20: a DB that never passed these checks (new / replaced) next to a wallet with history refuses to start: unwraps
 *      paid after the DB was lost would look unpaid. PEP_INIT_DB=1 after a deliberate reset.
 * A6:  live mode only with a pauser key that holds PAUSER_ROLE on PepWrapClaim and enough BNB for the pause tx,
 *      and with the voucher signer.
 */
export async function startChecks(
  relayer: Relayer,
  p: { mode: "preview" | "live"; initDb: boolean; pauserMinWei: bigint; deployment: { chainId: number; wPEP: string; pepWrapClaim: string; pepBridge: string } },
): Promise<{ address: string; claimRole: boolean; bridgeRole: boolean; wpepRole: boolean; bnbWei: bigint } | null> {
  const db = relayer.db;
  db.bindDeployment(p.deployment);
  if (!db.getKv("initialized_at") && !p.initDb) {
    const txs = await relayer.rpc.listTransactions(1, 0);
    if (txs.length) {
      throw new Error(
        "refusing to start: the relayer DB is new (or never started) but the node wallet already has transactions " +
          "(DB lost or replaced?). Restore the DB backup (docs/pep/BETRIEB.md) or, after a deliberate reset, start once with PEP_INIT_DB=1.",
      );
    }
  }
  let pauser = null;
  if (p.mode === "live") {
    const ps = relayer.chain.pauserStatus ? await relayer.chain.pauserStatus() : null;
    if (!ps) throw new Error("refusing live mode: PEP_PAUSER_KEY is missing (automatic pause is mandatory in live mode)");
    if (!ps.claimRole) throw new Error(`refusing live mode: pauser ${ps.address} has no PAUSER_ROLE on PepWrapClaim`);
    if (ps.bnbWei < p.pauserMinWei) {
      throw new Error(`refusing live mode: pauser ${ps.address} holds ${ps.bnbWei} wei BNB < ${p.pauserMinWei} (PEP_PAUSER_MIN_BNB)`);
    }
    if (!relayer.issuer) throw new Error("refusing live mode: PEP_CLAIM_SIGNER_KEY is missing");
    db.setKv("pauser", JSON.stringify({ address: ps.address, claimRole: ps.claimRole, bridgeRole: ps.bridgeRole, wpepRole: ps.wpepRole, bnbWei: ps.bnbWei.toString(), at: db.now() }));
    pauser = ps;
  }
  if (!db.getKv("initialized_at")) {
    db.setKv("initialized_at", db.now());
    db.audit("db_initialized", { initDb: p.initDb });
  }
  return pauser;
}

export class RateLimited extends Error {
  constructor() {
    super("rate limited");
  }
}
