import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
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
  "function claim(address to, uint256 amount, bytes32 pepTxid, uint32 vout, uint256 deadline, bytes signature)",
]);

export const BRIDGE_ABI = parseAbi([
  "event UnwrapRequested(uint256 indexed unwrapId, address indexed user, uint256 amount, uint256 fee, string pepAddress)",
  "function nextUnwrapId() view returns (uint256)",
  "function minUnwrapAmount() view returns (uint256)",
  "function paused() view returns (bool)",
  "function unwrap(uint256 amount, string pepAddress)",
]);

export const WPEP_ABI = parseAbi([
  "function totalSupply() view returns (uint256)",
  "function paused() view returns (bool)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
]);

export type BridgeEvent =
  | { kind: "claimed"; wrapId: Hex; to: string; amount: bigint; fee: bigint; txHash: Hex; block: bigint }
  | { kind: "unwrap"; id: bigint; user: string; amount: bigint; fee: bigint; pepAddress: string; txHash: Hex; block: bigint };

export interface ChainLimits {
  feeBps: number;
  maxClaimUnits: bigint;
  dailyMintCapUnits: bigint;
  minUnwrapUnits: bigint;
  claimPaused: boolean;
  bridgePaused: boolean;
}

/** Everything the relayer needs from BSC; a fake implements it in the unit tests. */
export interface BscChain {
  tip(): Promise<bigint>;
  /** Events of both contracts in [from, to]. May stop early: `scanEnd` is the last block fully scanned. */
  events(from: bigint, to: bigint): Promise<{ events: BridgeEvent[]; scanEnd: bigint }>;
  /** UnwrapRequested logs for specific ids (gap recovery), searched in [from, to]. */
  unwrapLogs(ids: bigint[], from: bigint, to: bigint): Promise<BridgeEvent[]>;
  isClaimed(wrapId: Hex): Promise<boolean>;
  /** At `blockNumber` (the scan cursor) so unwraps above the scanned range are not mistaken for a gap. */
  nextUnwrapId(blockNumber?: bigint): Promise<bigint>;
  totalSupply(): Promise<bigint>;
  limits(): Promise<ChainLimits>;
  /** Sends PepWrapClaim.pause() with the pauser key; returns the tx hash, or null without a key. */
  pauseClaim(): Promise<Hex | null>;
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

  private decode(logs: Log[]): BridgeEvent[] {
    const out: BridgeEvent[] = [];
    const claim = this.p.claimContract.toLowerCase();
    const bridge = this.p.bridgeContract.toLowerCase();
    for (const log of logs) {
      const addr = log.address.toLowerCase();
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

  async events(from: bigint, to: bigint): Promise<{ events: BridgeEvent[]; scanEnd: bigint }> {
    if (from > to) return { events: [], scanEnd: from - 1n };
    try {
      const logs = await this.pool.call("getLogs", (r) =>
        r.client.getLogs({ address: [this.p.claimContract, this.p.bridgeContract], fromBlock: from, toBlock: to }),
      );
      return { events: this.decode(logs as Log[]), scanEnd: to };
    } catch (err) {
      if (!(err instanceof RpcPoolExhausted)) throw err;
    }
    // Fallback: block scan (getBlock + receipts of txs to our contracts). Stops before the first block no endpoint
    // serves, so the cursor never passes an unscanned block. Calls through smart wallets (tx.to != contract) are
    // not visible here; the claimed(wrapId)/nextUnwrapId reconciliation catches those.
    const max = this.p.blockScanMax ?? 200n;
    const end = to - from + 1n > max ? from + max - 1n : to;
    const ours = new Set([this.p.claimContract.toLowerCase(), this.p.bridgeContract.toLowerCase()]);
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
    return { events, scanEnd };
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
  totalSupply() {
    return this.read<bigint>(this.p.wPEP, WPEP_ABI, "totalSupply");
  }
  async limits(): Promise<ChainLimits> {
    const [feeBps, maxClaimUnits, dailyMintCapUnits, minUnwrapUnits, claimPaused, bridgePaused] = await Promise.all([
      this.read<number>(this.p.claimContract, CLAIM_ABI, "feeBps"),
      this.read<bigint>(this.p.claimContract, CLAIM_ABI, "maxClaimAmount"),
      this.read<bigint>(this.p.claimContract, CLAIM_ABI, "dailyMintCap"),
      this.read<bigint>(this.p.bridgeContract, BRIDGE_ABI, "minUnwrapAmount"),
      this.read<boolean>(this.p.claimContract, CLAIM_ABI, "paused"),
      this.read<boolean>(this.p.bridgeContract, BRIDGE_ABI, "paused"),
    ]);
    return { feeBps: Number(feeBps), maxClaimUnits, dailyMintCapUnits, minUnwrapUnits, claimPaused, bridgePaused };
  }

  async pauseClaim(): Promise<Hex | null> {
    if (!this.p.pauserKey) return null;
    if (await this.read<boolean>(this.p.claimContract, CLAIM_ABI, "paused")) return "0x" as Hex; // already paused
    const account = privateKeyToAccount(this.p.pauserKey);
    const hash = await this.pool.call("pause", async (r) => {
      const wallet = createWalletClient({ account, chain: this.chain, transport: http(r.client.transport.url as string) });
      return wallet.writeContract({ address: this.p.claimContract, abi: CLAIM_ABI, functionName: "pause", args: [], chain: this.chain, account });
    });
    await this.pool.call("pause receipt", (r) => r.client.waitForTransactionReceipt({ hash, timeout: 60_000 }));
    return hash;
  }
}

// ---------------------------------------------------------------------------------------------------------------

const BSC_CURSOR = "bsc_cursor";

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
    private p: { startBlock: bigint; lagBlocks: bigint; chunkBlocks: bigint; network: PepNetwork },
  ) {}

  cursor(): bigint | null {
    const v = this.db.getCursor(BSC_CURSOR);
    return v === null ? null : BigInt(v);
  }

  async scan(): Promise<ScanResult> {
    const res: ScanResult = { scannedTo: null, claimed: 0, unwraps: 0, invalid: 0, reconciledClaims: 0, gap: [] };
    const tip = await this.chain.tip();
    this.db.setKv("bsc_tip", tip.toString());
    const target = tip - this.p.lagBlocks;
    const cur = this.cursor();
    const from = cur === null ? this.p.startBlock : cur + 1n;
    if (from <= target) {
      const to = target - from + 1n > this.p.chunkBlocks ? from + this.p.chunkBlocks - 1n : target;
      const { events, scanEnd } = await this.chain.events(from, to);
      for (const ev of events) await this.apply(ev, res);
      if (scanEnd >= from) {
        this.db.setCursor(BSC_CURSOR, scanEnd.toString());
        this.db.setKv("bsc_cursor_at", this.db.now());
        res.scannedTo = scanEnd;
      }
    }
    await this.reconcile(res, target);
    return res;
  }

  async apply(ev: BridgeEvent, res: ScanResult): Promise<void> {
    if (ev.kind === "claimed") {
      const d = this.db.depositByWrapId(ev.wrapId);
      if (!d) {
        // a mint we never issued a voucher for (DB lost, or signer key misuse): loud
        this.db.audit("claim_unknown_wrapid", { wrapId: ev.wrapId, to: ev.to, amount: ev.amount.toString(), txHash: ev.txHash });
        this.db.halt(`WrapClaimed for unknown wrapId ${ev.wrapId} (tx ${ev.txHash})`);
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
