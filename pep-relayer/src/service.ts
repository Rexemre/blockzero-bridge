import type { LocalAccount } from "viem";
import type { PepDb } from "./db.js";
import { isValidPepAddress, type PepNetwork } from "./pep-address.js";
import { pepToUnits, RpcError, type PepRpc } from "./pep-rpc.js";
import { DepositWatcher, VoucherIssuer } from "./watcher.js";
import { BscScanner, type BscChain, type ChainLimits } from "./bsc.js";
import { PayoutWorker, type PayoutConfig } from "./payout.js";

export interface RelayerOptions {
  mode: "preview" | "live";
  depositsEnabled: boolean;
  network: PepNetwork;
  confirmations: number;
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
}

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
    this.watcher = new DepositWatcher(rpc, db, { confirmations: o.confirmations, maxClaimUnits: o.maxClaimUnits, minDepositUnits: o.minDepositUnits });
    this.scanner = new BscScanner(chain, db, rpc, { ...o.bsc, network: o.network });
    this.payout = new PayoutWorker(rpc, db, { ...o.payout, enabled: o.mode === "live" && o.payout.enabled });
    this.issuer =
      o.mode === "live" && o.signer
        ? new VoucherIssuer(db, o.signer, {
            chainId: o.chainId,
            claimContract: o.contracts.pepWrapClaim,
            validitySeconds: o.voucherValiditySeconds,
            minDepositUnits: o.minDepositUnits,
            confirmations: o.confirmations,
          })
        : null;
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

  /** PepWrapClaim.pause() once after a halt caused by reorg_after_voucher / unknown claim. */
  async guard(): Promise<StepLog> {
    const h = this.db.haltState();
    if (!h.active || this.db.getKv("claim_pause_tx") || this.pausing) return { step: "guard", ok: true, info: h.active ? "paused already handled" : "not halted" };
    this.pausing = true;
    try {
      const hash = await this.chain.pauseClaim();
      if (hash === null) {
        if (this.db.getKv("pause_needed") !== "1") {
          this.db.setKv("pause_needed", "1");
          this.db.audit("pause_needed", { reason: h.reason });
        }
        console.error(`[wpep] HALTED (${h.reason}): PepWrapClaim must be paused by hand (no PEP_PAUSER_KEY) -> pause_needed`);
        return { step: "guard", ok: false, error: "pause_needed" };
      }
      this.db.setKv("claim_pause_tx", hash);
      this.db.setKv("pause_needed", "");
      this.db.audit("claim_paused", { tx: hash, reason: h.reason });
      console.error(`[wpep] HALTED (${h.reason}): PepWrapClaim paused, tx ${hash}`);
      return { step: "guard", ok: true, info: { pauseTx: hash } };
    } finally {
      this.pausing = false;
    }
  }

  async cycle(): Promise<StepLog[]> {
    const log: StepLog[] = [];
    const step = async (name: string, fn: () => Promise<unknown>) => {
      try {
        log.push({ step: name, ok: true, info: await fn() });
      } catch (e) {
        log.push({ step: name, ok: false, error: e instanceof Error ? e.message.slice(0, 300) : String(e) });
      }
    };
    await step("limits", async () => {
      const l = await this.chain.limits();
      this.applyLimits(l);
      return { feeBps: l.feeBps, claimPaused: l.claimPaused };
    });
    await step("watcher", () => this.watcher.poll());
    log.push(await this.guard().catch((e) => ({ step: "guard", ok: false, error: String(e) })));
    if (this.issuer) await step("vouchers", () => this.issuer!.issue());
    await step("bsc", () => this.scanner.scan());
    log.push(await this.guard().catch((e) => ({ step: "guard", ok: false, error: String(e) })));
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
  async reserve(): Promise<{ hotUnits: bigint; coldUnits: bigint; totalSupplyUnits: bigint; openUnwrapUnits: bigint; openVoucherUnits: bigint; reviewDepositUnits: bigint; bufferUnits: bigint; liabilitiesUnits: bigint }> {
    const hotUnits = pepToUnits(await this.rpc.getBalance(1));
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
    for (const u of await this.rpc.listUnspentAll(1)) if ((u.account ?? "").startsWith("reserve-buffer")) bufferUnits += pepToUnits(u.amount);
    return {
      hotUnits, coldUnits, totalSupplyUnits, openUnwrapUnits, openVoucherUnits, reviewDepositUnits, bufferUnits,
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

export class RateLimited extends Error {
  constructor() {
    super("rate limited");
  }
}
