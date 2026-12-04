import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  keccak256,
  toHex,
  http,
  parseAbi,
  type Chain,
  type Hex,
  type Log,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { PepDb } from "./db.js";
import { isValidPepAddress, type PepNetwork } from "./pep-address.js";
import type { PepRpc } from "./pep-rpc.js";

export const CLAIM_ABI = parseAbi([
  "event WrapClaimed(bytes32 indexed wrapId, address indexed to, uint256 amount, uint256 fee)",
  "function claimed(bytes32) view returns (bool)",
  "function paused() view returns (bool)",
  "function pause()",
  "function maxClaimAmount() view returns (uint256)",
  "function dailyMintCap() view returns (uint256)",
  "function feeBps() view returns (uint16)",
  "function feeRecipient() view returns (address)",
  "function claimSigner() view returns (address)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function claim(address to, uint256 amount, bytes32 pepTxid, uint32 vout, uint256 deadline, bytes signature)",
]);

/** AccessControl events of all three contracts (governance watch, audit A1/A7). */
export const ROLE_ABI = parseAbi([
  "event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)",
  "event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)",
]);

export const ROLES = {
  DEFAULT_ADMIN: "0x0000000000000000000000000000000000000000000000000000000000000000",
  MINTER: keccak256(toHex("MINTER_ROLE")),
  PAUSER: keccak256(toHex("PAUSER_ROLE")),
  FEE_MANAGER: keccak256(toHex("FEE_MANAGER_ROLE")),
} as const;

export const BRIDGE_ABI = parseAbi([
  "event UnwrapRequested(uint256 indexed unwrapId, address indexed user, uint256 amount, uint256 fee, string pepAddress)",
  "function nextUnwrapId() view returns (uint256)",
  "function minUnwrapAmount() view returns (uint256)",
  "function paused() view returns (bool)",
  "function feeBps() view returns (uint16)",
  "function feeRecipient() view returns (address)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function pause()",
  "function unwrap(uint256 amount, string pepAddress)",
]);

export const WPEP_ABI = parseAbi([
  "function totalSupply() view returns (uint256)",
  "function paused() view returns (bool)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function pause()",
]);

export type BridgeEvent =
  | { kind: "claimed"; wrapId: Hex; to: string; amount: bigint; fee: bigint; txHash: Hex; block: bigint }
  | { kind: "unwrap"; id: bigint; user: string; amount: bigint; fee: bigint; pepAddress: string; txHash: Hex; block: bigint }
  | { kind: "role"; contract: string; role: Hex; account: string; granted: boolean; txHash: Hex; block: bigint };

export interface ChainLimits {
  feeBps: number;
  maxClaimUnits: bigint;
  dailyMintCapUnits: bigint;
  minUnwrapUnits: bigint;
  claimPaused: boolean;
  bridgePaused: boolean;
  /** Governance state (audit A7); optional so older fakes keep working. */
  bridgeFeeBps?: number;
  claimFeeRecipient?: string;
  bridgeFeeRecipient?: string;
  claimSigner?: string;
  wpepPaused?: boolean;
}

export type PauseTarget = "claim" | "bridge" | "wpep";

/** Everything the relayer needs from BSC; a fake implements it in the unit tests. */
export interface BscChain {
  tip(): Promise<bigint>;
  /** Events of both contracts in [from, to]. May stop early: `scanEnd` is the last block fully scanned. */
  events(from: bigint, to: bigint): Promise<{ events: BridgeEvent[]; scanEnd: bigint; blockScan?: boolean }>;
  /**
   * Events of [from, to] via eth_getLogs only (no block-scan fallback); throws if no endpoint serves getLogs.
   * Backfills ranges that were only block-scanned (audit B1: calls through smart wallets are invisible there).
   */
  logsOnly?(from: bigint, to: bigint): Promise<BridgeEvent[]>;
  /** UnwrapRequested logs for specific ids (gap recovery), searched in [from, to]. */
  unwrapLogs(ids: bigint[], from: bigint, to: bigint): Promise<BridgeEvent[]>;
  isClaimed(wrapId: Hex): Promise<boolean>;
  /** At `blockNumber` (the scan cursor) so unwraps above the scanned range are not mistaken for a gap. */
  nextUnwrapId(blockNumber?: bigint): Promise<bigint>;
  /** wPEP totalSupply, at `blockNumber` if given (supply invariant at the scan cursor, audit A4). */
  totalSupply(blockNumber?: bigint): Promise<bigint>;
  limits(): Promise<ChainLimits>;
  /** Sends PepWrapClaim.pause() with the pauser key; returns the tx hash, or null without a key. */
  pauseClaim(): Promise<Hex | null>;
  /**
   * pause() on one contract with the pauser key: tx hash ("0x" = was paused already), null without a key,
   * "norole" when the pauser key has no PAUSER_ROLE there. Optional in fakes (falls back to pauseClaim for "claim").
   */
  pause?(target: PauseTarget): Promise<Hex | null | "norole">;
  /** Last finalized block (BSC fast finality), null if the endpoint does not support the tag (audit A10). */
  finalized?(): Promise<bigint | null>;
  /** Pauser key checks for the live start (audit A6). */
  pauserStatus?(): Promise<{ address: string; claimRole: boolean; bridgeRole: boolean; wpepRole: boolean; bnbWei: bigint } | null>;
}

// ---------------------------------------------------------------------------------------------------------------
// RPC pool (same idea as relayer/src/bsc-scan.ts: sticky failover, coarse reason codes, never echo viem messages)

export function classifyRpcIssue(err: unknown): string {
  const name = (err as { name?: string })?.name ?? "";
  const msg = err instanceof Error ? err.message : String(err);
  if (name === "BlockNotFoundError" || /block .*could not be found/i.test(msg)) return "block-not-found";
  if (name === "TransactionReceiptNotFoundError" || /receipt .*could not be found/i.test(msg)) return "receipt-not-found";
  if (name === "TimeoutError" || /took too long|timed? ?out/i.test(msg)) return "timeout";
  if (/429|rate limit/i.test(msg)) return "rate-limited";
  if (/limit exceeded|query returned more than|range/i.test(msg)) return "log-range";
  if (/authenticate|unauthori[sz]ed|api key|403/i.test(msg)) return "unauthorized";
  if (name === "HttpRequestError" || /fetch|ECONN|ENOTFOUND|EAI_AGAIN|socket/i.test(msg)) return "http";
  return "rpc";
}

export class RpcPoolExhausted extends Error {
  constructor(readonly label: string, readonly reason: string) {
    super(`no BSC RPC could serve ${label} (${reason})`);
    this.name = "RpcPoolExhausted";
  }
}

export class RpcPool<T extends { name: string }> {
  private preferred = 0;
  constructor(readonly rpcs: T[]) {
    if (!rpcs.length) throw new Error("RpcPool needs at least one endpoint");
  }
  get current(): string {
    return this.rpcs[this.preferred].name;
  }
  async call<R>(label: string, fn: (rpc: T) => Promise<R>): Promise<R> {
    const issues: string[] = [];
    for (let i = 0; i < this.rpcs.length; i++) {
      const idx = (this.preferred + i) % this.rpcs.length;
      try {
        const out = await fn(this.rpcs[idx]);
        this.preferred = idx;
        return out;
      } catch (err) {
        issues.push(`${this.rpcs[idx].name}:${classifyRpcIssue(err)}`);
      }
    }
    this.preferred = (this.preferred + 1) % this.rpcs.length;
    throw new RpcPoolExhausted(label, issues.join(","));
  }
}

function rpcLabel(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "rpc";
  }
}

type Endpoint = { name: string; client: PublicClient };

/** viem implementation against one or more BSC endpoints. */
export class ViemBscChain implements BscChain {
  private pool: RpcPool<Endpoint>;
  private chain: Chain;

  constructor(
    private p: {
      chainId: number;
      rpcUrls: string[];
      timeoutMs: number;
      wPEP: `0x${string}`;
      claimContract: `0x${string}`;
      bridgeContract: `0x${string}`;
      pauserKey?: `0x${string}` | "";
      /** Max blocks for the block-scan fallback when no endpoint serves eth_getLogs. */
      blockScanMax?: bigint;
    },
  ) {
    this.chain = {
      id: p.chainId,
      name: `bsc-${p.chainId}`,
      nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 },
      rpcUrls: { default: { http: p.rpcUrls } },
    } as Chain;
    this.pool = new RpcPool(
      p.rpcUrls.map((url) => ({
        name: rpcLabel(url),
        client: createPublicClient({ chain: this.chain, transport: http(url, { timeout: p.timeoutMs, retryCount: 0 }) }) as PublicClient,
      })),
    );
  }

  tip() {
    return this.pool.call("blockNumber", (r) => r.client.getBlockNumber({ cacheTime: 0 }));
  }

  async finalized(): Promise<bigint | null> {
    try {
      const b = await this.pool.call("finalized", (r) => r.client.getBlock({ blockTag: "finalized" }));
      return b.number ?? null;
    } catch {
      return null; // tag unsupported by every endpoint: the caller keeps tip - lag
    }
  }

  private decode(logs: Log[]): BridgeEvent[] {
    const out: BridgeEvent[] = [];
    const claim = this.p.claimContract.toLowerCase();
    const bridge = this.p.bridgeContract.toLowerCase();
    const wpep = this.p.wPEP.toLowerCase();
    for (const log of logs) {
      const addr = log.address.toLowerCase();
      if (addr !== claim && addr !== bridge && addr !== wpep) continue;
      try {
        const ev = decodeEventLog({ abi: ROLE_ABI, data: log.data, topics: log.topics as any, strict: true });
        const a = ev.args as { role: Hex; account: string };
        out.push({ kind: "role", contract: addr, role: a.role, account: a.account, granted: ev.eventName === "RoleGranted", txHash: log.transactionHash!, block: log.blockNumber! });
        continue;
      } catch {
        // not a role event
      }
      try {
        if (addr === claim) {
          const ev = decodeEventLog({ abi: CLAIM_ABI, data: log.data, topics: log.topics as any, strict: true });
          if (ev.eventName === "WrapClaimed") {
            const a = ev.args as { wrapId: Hex; to: string; amount: bigint; fee: bigint };
            out.push({ kind: "claimed", wrapId: a.wrapId, to: a.to, amount: a.amount, fee: a.fee, txHash: log.transactionHash!, block: log.blockNumber! });
          }
        } else if (addr === bridge) {
          const ev = decodeEventLog({ abi: BRIDGE_ABI, data: log.data, topics: log.topics as any, strict: true });
          if (ev.eventName === "UnwrapRequested") {
            const a = ev.args as { unwrapId: bigint; user: string; amount: bigint; fee: bigint; pepAddress: string };
            out.push({ kind: "unwrap", id: a.unwrapId, user: a.user, amount: a.amount, fee: a.fee, pepAddress: a.pepAddress, txHash: log.transactionHash!, block: log.blockNumber! });
          }
        }
      } catch {
        // other events of the same contracts (RoleGranted, Paused, FeeChanged, ...)
      }
    }
    return out;
  }

  async logsOnly(from: bigint, to: bigint): Promise<BridgeEvent[]> {
    const logs = await this.pool.call("getLogs backfill", async (r) => {
      const head = await r.client.getBlock({ blockNumber: to });
      if (head.number !== to) throw new Error(`endpoint returned block ${head.number} for ${to}`);
      return r.client.getLogs({ address: [this.p.claimContract, this.p.bridgeContract, this.p.wPEP], fromBlock: from, toBlock: to });
    });
    return this.decode(logs as Log[]);
  }

  async events(from: bigint, to: bigint): Promise<{ events: BridgeEvent[]; scanEnd: bigint; blockScan?: boolean }> {
    if (from > to) return { events: [], scanEnd: from - 1n };
    try {
      // Same endpoint for both calls (audit A10): it must already serve block `to` before its (possibly empty)
      // getLogs answer is trusted; a lagging load-balanced node fails here and the pool tries the next endpoint.
      const logs = await this.pool.call("getLogs", async (r) => {
        const head = await r.client.getBlock({ blockNumber: to });
        if (head.number !== to) throw new Error(`endpoint returned block ${head.number} for ${to}`);
        return r.client.getLogs({ address: [this.p.claimContract, this.p.bridgeContract, this.p.wPEP], fromBlock: from, toBlock: to });
      });
      return { events: this.decode(logs as Log[]), scanEnd: to };
    } catch (err) {
      if (!(err instanceof RpcPoolExhausted)) throw err;
    }
    // Fallback: block scan (getBlock + receipts of txs to our contracts). Stops before the first block no endpoint
    // serves, so the cursor never passes an unscanned block. Calls through smart wallets (tx.to != contract) are
    // not visible here; the claimed(wrapId)/nextUnwrapId reconciliation catches those.
    const max = this.p.blockScanMax ?? 200n;
    const end = to - from + 1n > max ? from + max - 1n : to;
    const ours = new Set([this.p.claimContract.toLowerCase(), this.p.bridgeContract.toLowerCase(), this.p.wPEP.toLowerCase()]);
    const events: BridgeEvent[] = [];
    let scanEnd = from - 1n;
    for (let b = from; b <= end; b++) {
      try {
        const block = await this.pool.call(`block ${b}`, (r) => r.client.getBlock({ blockNumber: b, includeTransactions: true }));
        for (const tx of block.transactions) {
          if (typeof tx === "string" || !tx.to || !ours.has(tx.to.toLowerCase())) continue;
          const rc = await this.pool.call(`receipt ${tx.hash}`, (r) => r.client.getTransactionReceipt({ hash: tx.hash }));
          if (rc.status !== "success") continue;
          events.push(...this.decode(rc.logs as Log[]));
        }
        scanEnd = b;
      } catch (err) {
        if (err instanceof RpcPoolExhausted) break;
        throw err;
      }
    }
    return { events, scanEnd, blockScan: true };
  }

  async unwrapLogs(ids: bigint[], from: bigint, to: bigint): Promise<BridgeEvent[]> {
    if (!ids.length || from > to) return [];
    const logs = await this.pool.call("getLogs unwrap ids", (r) =>
      r.client.getLogs({
        address: this.p.bridgeContract,
        event: BRIDGE_ABI[0],
        args: { unwrapId: ids },
        fromBlock: from,
        toBlock: to,
      }),
    );
    return this.decode(logs as Log[]);
  }

  private read<T>(address: `0x${string}`, abi: any, functionName: string, args: unknown[] = [], blockNumber?: bigint): Promise<T> {
    return this.pool.call(functionName, (r) => r.client.readContract({ address, abi, functionName, args, blockNumber }) as Promise<T>);
  }

  isClaimed(wrapId: Hex) {
    return this.read<boolean>(this.p.claimContract, CLAIM_ABI, "claimed", [wrapId]);
  }
  nextUnwrapId(blockNumber?: bigint) {
    return this.read<bigint>(this.p.bridgeContract, BRIDGE_ABI, "nextUnwrapId", [], blockNumber);
  }
  totalSupply(blockNumber?: bigint) {
    return this.read<bigint>(this.p.wPEP, WPEP_ABI, "totalSupply", [], blockNumber);
  }
  async limits(): Promise<ChainLimits> {
    const [feeBps, maxClaimUnits, dailyMintCapUnits, minUnwrapUnits, claimPaused, bridgePaused, bridgeFeeBps, claimFeeRecipient, bridgeFeeRecipient, claimSigner, wpepPaused] = await Promise.all([
      this.read<number>(this.p.claimContract, CLAIM_ABI, "feeBps"),
      this.read<bigint>(this.p.claimContract, CLAIM_ABI, "maxClaimAmount"),
      this.read<bigint>(this.p.claimContract, CLAIM_ABI, "dailyMintCap"),
      this.read<bigint>(this.p.bridgeContract, BRIDGE_ABI, "minUnwrapAmount"),
      this.read<boolean>(this.p.claimContract, CLAIM_ABI, "paused"),
      this.read<boolean>(this.p.bridgeContract, BRIDGE_ABI, "paused"),
      this.read<number>(this.p.bridgeContract, BRIDGE_ABI, "feeBps"),
      this.read<string>(this.p.claimContract, CLAIM_ABI, "feeRecipient"),
      this.read<string>(this.p.bridgeContract, BRIDGE_ABI, "feeRecipient"),
      this.read<string>(this.p.claimContract, CLAIM_ABI, "claimSigner"),
      this.read<boolean>(this.p.wPEP, WPEP_ABI, "paused"),
    ]);
    return {
      feeBps: Number(feeBps), maxClaimUnits, dailyMintCapUnits, minUnwrapUnits, claimPaused, bridgePaused,
      bridgeFeeBps: Number(bridgeFeeBps), claimFeeRecipient, bridgeFeeRecipient, claimSigner, wpepPaused,
    };
  }

  private target(t: PauseTarget): { address: `0x${string}`; abi: any } {
    if (t === "claim") return { address: this.p.claimContract, abi: CLAIM_ABI };
    if (t === "bridge") return { address: this.p.bridgeContract, abi: BRIDGE_ABI };
    return { address: this.p.wPEP, abi: WPEP_ABI };
  }

  async pauserStatus() {
    if (!this.p.pauserKey) return null;
    const address = privateKeyToAccount(this.p.pauserKey).address;
    const [claimRole, bridgeRole, wpepRole, bnbWei] = await Promise.all([
      this.read<boolean>(this.p.claimContract, CLAIM_ABI, "hasRole", [ROLES.PAUSER, address]),
      this.read<boolean>(this.p.bridgeContract, BRIDGE_ABI, "hasRole", [ROLES.PAUSER, address]),
      this.read<boolean>(this.p.wPEP, WPEP_ABI, "hasRole", [ROLES.PAUSER, address]),
      this.pool.call("balance", (r) => r.client.getBalance({ address })),
    ]);
    return { address, claimRole, bridgeRole, wpepRole, bnbWei };
  }

  async pause(t: PauseTarget): Promise<Hex | null | "norole"> {
    if (!this.p.pauserKey) return null;
    const { address, abi } = this.target(t);
    if (await this.read<boolean>(address, abi, "paused")) return "0x" as Hex; // already paused
    const account = privateKeyToAccount(this.p.pauserKey);
    if (!(await this.read<boolean>(address, abi, "hasRole", [ROLES.PAUSER, account.address]))) return "norole";
    const hash = await this.pool.call(`pause ${t}`, async (r) => {
      const wallet = createWalletClient({ account, chain: this.chain, transport: http(r.client.transport.url as string) });
      return wallet.writeContract({ address, abi, functionName: "pause", args: [], chain: this.chain, account });
    });
    await this.pool.call(`pause ${t} receipt`, (r) => r.client.waitForTransactionReceipt({ hash, timeout: 60_000 }));
    return hash;
  }

  async pauseClaim(): Promise<Hex | null> {
    const h = await this.pause("claim");
    if (h === "norole") throw new Error("pauser key has no PAUSER_ROLE on PepWrapClaim");
    return h;
  }
}

// ---------------------------------------------------------------------------------------------------------------

const BSC_CURSOR = "bsc_cursor";
const GAPS_KEY = "bsc_blockscan_gaps";

export interface ScanResult {
  scannedTo: bigint | null;
  claimed: number;
  unwraps: number;
  invalid: number;
  reconciledClaims: number;
  gap: string[];
}

/**
 * Follows WrapClaimed / UnwrapRequested on BSC. The cursor only advances to the last block that was really scanned
 * (lesson from the Aug-2026 BLOZ cursor incident), never to a separately fetched tip, and never skips ahead.
 */
export class BscScanner {
  constructor(
    private chain: BscChain,
    private db: PepDb,
    private rpc: PepRpc,
    private p: {
      startBlock: bigint;
      lagBlocks: bigint;
      chunkBlocks: bigint;
      network: PepNetwork;
      /** Governance watch (audit A1/A7): the only accounts that may receive DEFAULT_ADMIN / FEE_MANAGER. */
      expectedAdmins?: string[];
      /** The only legitimate MINTER on wPEP. */
      claimContract?: string;
      wPEP?: string;
    },
  ) {}

  cursor(): bigint | null {
    const v = this.db.getCursor(BSC_CURSOR);
    return v === null ? null : BigInt(v);
  }

  async scan(): Promise<ScanResult> {
    const res: ScanResult = { scannedTo: null, claimed: 0, unwraps: 0, invalid: 0, reconciledClaims: 0, gap: [] };
    const tip = await this.chain.tip();
    this.db.setKv("bsc_tip", tip.toString());
    let target = tip - this.p.lagBlocks;
    // never scan past the last finalized block (BSC fast finality, audit A10); unsupported tag -> tip - lag only
    const fin = this.chain.finalized ? await this.chain.finalized().catch(() => null) : null;
    if (fin !== null && fin < target) target = fin;
    const cur = this.cursor();
    const from = cur === null ? this.p.startBlock : cur + 1n;
    if (from <= target) {
      const to = target - from + 1n > this.p.chunkBlocks ? from + this.p.chunkBlocks - 1n : target;
      const { events, scanEnd, blockScan } = await this.chain.events(from, to);
      for (const ev of events) await this.apply(ev, res);
      if (blockScan && scanEnd >= from) this.addGap(from, scanEnd);
      if (scanEnd >= from) {
        this.db.setCursor(BSC_CURSOR, scanEnd.toString());
        this.db.setKv("bsc_cursor_at", this.db.now());
        res.scannedTo = scanEnd;
      }
    }
    await this.backfillGaps(res);
    await this.reconcile(res, target);
    return res;
  }

  /** Ranges scanned only block by block (getLogs unavailable), to be re-read with getLogs (audit B1). */
  gaps(): [bigint, bigint][] {
    const v = this.db.getKv(GAPS_KEY);
    return v ? (JSON.parse(v) as [string, string][]).map(([a, b]) => [BigInt(a), BigInt(b)]) : [];
  }

  private setGaps(g: [bigint, bigint][]): void {
    this.db.setKv(GAPS_KEY, g.length ? JSON.stringify(g.map(([a, b]) => [a.toString(), b.toString()])) : "");
  }

  private addGap(from: bigint, to: bigint): void {
    const g = this.gaps();
    const last = g[g.length - 1];
    if (last && last[1] + 1n >= from) last[1] = to > last[1] ? to : last[1];
    else g.push([from, to]);
    this.setGaps(g);
  }

  /**
   * Re-reads block-scanned ranges with getLogs as soon as an endpoint serves it. Only events the block scan could
   * not see are applied (a claim whose wrapId is already recorded, an unwrap id already stored are skipped), so a
   * direct claim seen twice never looks like a second claim of the same voucher.
   */
  private async backfillGaps(res: ScanResult): Promise<void> {
    if (!this.chain.logsOnly) return;
    let g = this.gaps();
    while (g.length) {
      const [a, b] = g[0];
      const to = b - a + 1n > this.p.chunkBlocks ? a + this.p.chunkBlocks - 1n : b;
      let evs: BridgeEvent[];
      try {
        evs = await this.chain.logsOnly(a, to);
      } catch {
        return; // still no getLogs endpoint: keep the gap, the supply check stays non-halting meanwhile
      }
      for (const ev of evs) {
        if (ev.kind === "claimed" && this.db.hasClaim(ev.wrapId)) continue;
        if (ev.kind === "unwrap" && this.db.hasUnwrap(Number(ev.id))) continue;
        await this.apply(ev, res);
      }
      if (to >= b) g.shift();
      else g[0] = [to + 1n, b];
      this.setGaps(g);
      g = this.gaps();
    }
  }

  /** RoleGranted on any of the three contracts: anything that can mint or change fees/limits/signer must be expected. */
  private applyRole(ev: Extract<BridgeEvent, { kind: "role" }>): void {
    const info = { contract: ev.contract, role: ev.role, account: ev.account.toLowerCase(), granted: ev.granted, txHash: ev.txHash, block: Number(ev.block) };
    this.db.audit(ev.granted ? "role_granted" : "role_revoked", info);
    if (!ev.granted) return;
    const acct = ev.account.toLowerCase();
    const admins = (this.p.expectedAdmins ?? []).map((a) => a.toLowerCase());
    if (ev.role === ROLES.MINTER) {
      const okMinter = this.p.claimContract && acct === this.p.claimContract.toLowerCase();
      if (!okMinter) {
        // a second minter = unbacked wPEP possible: stop everything incl. wPEP transfers
        this.db.setKv("pause_wpep", "1");
        this.db.halt(`MINTER_ROLE granted to unexpected ${acct} on ${ev.contract} (tx ${ev.txHash})`);
      }
    } else if (ev.role === ROLES.DEFAULT_ADMIN || ev.role === ROLES.FEE_MANAGER) {
      if (admins.length && !admins.includes(acct)) this.db.halt(`${ev.role === ROLES.FEE_MANAGER ? "FEE_MANAGER" : "DEFAULT_ADMIN"} granted to unexpected ${acct} on ${ev.contract} (tx ${ev.txHash})`);
    }
  }

  async apply(ev: BridgeEvent, res: ScanResult): Promise<void> {
    if (ev.kind === "role") {
      this.applyRole(ev);
      return;
    }
    if (ev.kind === "claimed") {
      this.db.recordClaim({ wrapId: ev.wrapId, to: ev.to, amount: ev.amount, fee: ev.fee, evmTx: ev.txHash, bscBlock: ev.block });
      const d = this.db.depositByWrapId(ev.wrapId);
      if (!d) {
        // a mint we never issued a voucher for (DB lost, or signer key misuse): loud
        this.db.audit("claim_unknown_wrapid", { wrapId: ev.wrapId, to: ev.to, amount: ev.amount.toString(), txHash: ev.txHash });
        // audit B3: the mint is recorded, so the supply check stays green; the unbacked wPEP must not move either
        this.db.setKv("pause_wpep", "1");
        this.db.halt(`WrapClaimed for unknown wrapId ${ev.wrapId} (tx ${ev.txHash})`);
        return;
      }
      // A3: a known wrapId must be claimed exactly as signed (status, recipient, gross amount). A leaked signer key
      // could otherwise mint any amount against a public wrapId without tripping the unknown-wrapId alarm.
      const okStatus = d.status === "voucher_signed" || (d.status === "claimed" && !!this.db.getKv(`reconciled:${d.wrap_id}`));
      const okTo = !!d.evm_address && ev.to.toLowerCase() === d.evm_address.toLowerCase();
      const okAmount = ev.amount === BigInt(d.amount_units);
      if (!okStatus || !okTo || !okAmount) {
        this.db.audit("claim_mismatch", { wrapId: ev.wrapId, status: d.status, to: ev.to, dbTo: d.evm_address, amount: ev.amount.toString(), dbAmount: d.amount_units, txHash: ev.txHash });
        if (!okAmount || !okTo) this.db.setKv("pause_wpep", "1");
        this.db.halt(`WrapClaimed ${ev.wrapId} does not match the voucher (status ${d.status}, to ${ev.to}, amount ${ev.amount}; tx ${ev.txHash})`);
        return;
      }
      if (this.db.markClaimed(ev.wrapId, ev.txHash)) res.claimed++;
      return;
    }
    // unwrap: check the destination again offline and with the node; invalid ones are never paid automatically
    let status: "queued" | "invalid" = "queued";
    let error: string | null = null;
    if (!isValidPepAddress(ev.pepAddress, this.p.network)) {
      status = "invalid";
      error = "offline address check failed";
    } else {
      const v = await this.rpc.validateAddress(ev.pepAddress);
      if (!v.isvalid) {
        status = "invalid";
        error = "node validateaddress: invalid";
      } else if (v.ismine || v.iswatchonly) {
        // a bridge-owned address (deposit address, cold reserve): paying there would strand the user's PEP with us
        status = "invalid";
        error = "destination is a bridge-owned address";
      }
    }
    const inserted = this.db.insertUnwrap({
      id: Number(ev.id),
      evmTx: ev.txHash,
      bscBlock: Number(ev.block),
      user: ev.user,
      amountUnits: ev.amount,
      feeUnits: ev.fee,
      pepAddress: ev.pepAddress,
      status,
      error,
    });
    if (inserted) {
      res.unwraps++;
      if (status === "invalid") res.invalid++;
    }
  }

  /** claimed(wrapId) for open vouchers, and nextUnwrapId vs. DB (catches calls the scan could not see). */
  private async reconcile(res: ScanResult, target: bigint): Promise<void> {
    for (const d of this.db.depositsByStatus("voucher_signed")) {
      if (d.wrap_id && (await this.chain.isClaimed(d.wrap_id as Hex))) {
        // claimed above the cursor (or through a smart wallet in block-scan mode): the WrapClaimed event is still
        // checked by apply() when the cursor gets there; the supply invariant counts only recorded events
        this.db.setKv(`reconciled:${d.wrap_id}`, "1");
        if (this.db.markClaimed(d.wrap_id, null)) res.reconciledClaims++;
      }
    }
    const cur = this.cursor();
    // only compare once the scan has caught up, otherwise unscanned events look like a gap
    if (cur === null || cur < target - this.p.chunkBlocks) return;
    let next: bigint;
    try {
      next = await this.chain.nextUnwrapId(cur);
    } catch {
      return; // state at the cursor block not served (pruned RPC while catching up): check again next poll
    }
    const missing: bigint[] = [];
    for (let id = 0n; id < next; id++) if (!this.db.getUnwrap(Number(id))) missing.push(id);
    if (!missing.length) {
      this.db.setKv("unwrap_gap", "");
      this.db.setKv("gap_search_to", "");
      return;
    }
    // search backwards from the cursor in chunks, bounded per poll; resumes where the last poll stopped
    const resume = this.db.getKv("gap_search_to");
    let to = resume ? BigInt(resume) : cur;
    if (to < this.p.startBlock) to = cur; // searched everything once: start over (alarm stays on)
    for (let i = 0; i < 20 && missing.length && to >= this.p.startBlock; i++) {
      const from = to - this.p.chunkBlocks + 1n > this.p.startBlock ? to - this.p.chunkBlocks + 1n : this.p.startBlock;
      try {
        const found = await this.chain.unwrapLogs(missing, from, to);
        for (const ev of found) {
          await this.apply(ev, res);
          if (ev.kind === "unwrap") missing.splice(missing.indexOf(ev.id), 1);
        }
      } catch {
        break;
      }
      to = from - 1n;
    }
    this.db.setKv("gap_search_to", missing.length ? to.toString() : "");
    res.gap = missing.map(String);
    const gap = res.gap.join(",");
    if (gap && gap !== this.db.getKv("unwrap_gap")) this.db.audit("unwrap_gap", { missing: res.gap, nextUnwrapId: next.toString() });
    this.db.setKv("unwrap_gap", gap);
  }
}
