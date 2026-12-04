import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isAddress } from "viem";
import { decodeBase58Check25, isValidPepAddress, PEP_VERSIONS } from "./pep-address.js";
import { RateLimited, type Relayer } from "./service.js";

/**
 * Public HTTP API under /api/pep/* (Caddy proxies it; bind 127.0.0.1). JSON only, amounts as decimal strings of
 * base units (1 PEP = 100 000 000). Spec: docs/pep/API.md.
 */
export interface ApiOptions {
  allowedOrigins: string[];
  payoutsEnabled: boolean;
  /** /status and /reserve are cached this long (each call hits the node and BSC RPCs). */
  cacheMs?: number;
}

/** Rate-limit bucket: IPv4 as is, IPv6 bundled to its /64 (one end user usually owns a whole /64). */
export function ipBucket(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const full = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return full.slice(0, 4).map((x) => (x || "0").replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

/** Client IP: the socket peer, or the X-Forwarded-For hop added by Caddy when the peer is the local proxy. */
export function clientIp(req: IncomingMessage): string {
  const peer = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
  const local = peer === "127.0.0.1" || peer === "::1";
  const xff = req.headers["x-forwarded-for"];
  if (local && typeof xff === "string" && xff.trim()) {
    const hops = xff.split(",").map((h) => h.trim()).filter(Boolean);
    return hops[hops.length - 1] ?? peer; // the last hop is the one our own proxy appended
  }
  return peer;
}

const MAX_BODY = 4096;

function send(res: ServerResponse, status: number, body: unknown, origin: string | null): void {
  const json = JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  };
  if (origin) {
    headers["access-control-allow-origin"] = origin;
    headers["vary"] = "Origin";
  }
  res.writeHead(status, headers);
  res.end(json);
}

async function readJson(req: IncomingMessage): Promise<any> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function addressReason(a: string, network: keyof typeof PEP_VERSIONS): string | null {
  if (!a) return "empty";
  if (a.length < 26 || a.length > 35) return "length";
  if (a[0] === "1") return "leading 1 (Bitcoin-style address)";
  if (/[^1-9A-HJ-NP-Za-km-z]/.test(a)) return "character outside base58 (0, O, I, l are not allowed)";
  const d = decodeBase58Check25(a);
  if (!d) return "checksum mismatch (typo?)";
  const v = PEP_VERSIONS[network];
  if (d.version !== v.p2pkh && d.version !== v.p2sh) return "not a Pepecoin address (wrong network prefix)";
  return null;
}

export function createApi(relayer: Relayer, o: ApiOptions): Server {
  const db = relayer.db;
  const net = relayer.o.network;

  async function status() {
    let pep: Record<string, unknown> = { ok: false };
    try {
      const info = await relayer.rpc.getBlockchainInfo();
      const peers = await relayer.rpc.getConnectionCount();
      pep = { ok: true, chain: info.chain, blocks: info.blocks, headers: info.headers, peers, synced: info.blocks >= info.headers - 2 };
    } catch {
      pep = { ok: false };
    }
    const l = relayer.limits;
    return {
      mode: relayer.o.mode,
      network: net,
      depositsEnabled: relayer.depositsOpen,
      payoutsEnabled: o.payoutsEnabled && relayer.o.mode === "live",
      halted: db.haltState(),
      pauseNeeded: db.getKv("pause_needed") === "1",
      pep,
      bsc: {
        chainId: relayer.o.chainId,
        wPEP: relayer.o.contracts.wPEP,
        pepWrapClaim: relayer.o.contracts.pepWrapClaim,
        pepBridge: relayer.o.contracts.pepBridge,
        cursor: db.getCursor("bsc_cursor"),
        tip: db.getKv("bsc_tip"),
        claimPaused: l?.claimPaused ?? null,
        bridgePaused: l?.bridgePaused ?? null,
      },
      feeBps: l?.feeBps ?? null,
      limits: {
        confirmations: relayer.o.confirmations,
        minDepositUnits: relayer.o.minDepositUnits.toString(),
        maxClaimUnits: (l && l.maxClaimUnits < relayer.o.maxClaimUnits ? l.maxClaimUnits : relayer.o.maxClaimUnits).toString(),
        dailyMintCapUnits: l?.dailyMintCapUnits.toString() ?? null,
        minUnwrapUnits: l?.minUnwrapUnits.toString() ?? null,
      },
      confirmationTiers: (relayer.o.tiers ?? []).map((t) => ({ belowUnits: t.belowUnits === null ? null : t.belowUnits.toString(), confirmations: t.confirmations })),
      counts: { deposits: db.countsByStatus("deposits"), unwraps: db.countsByStatus("unwraps") },
      alerts: alerts(),
      lastCycle: db.getKv("last_cycle"),
      pepLastPoll: db.getKv("pep_last_poll"),
      /** pauser key of the automatic emergency stop: address, roles, BNB (wei) */
      pauser: (() => {
        const v = db.getKv("pauser");
        return v ? JSON.parse(v) : null;
      })(),
      /** per relayer step: ok, since (start of the current state), last ok, last error (audit A9) */
      steps: db.steps(),
      /** supply + reserve invariant of the last check (audit A4) */
      invariant: (() => {
        const v = db.getKv("invariant");
        return v ? JSON.parse(v) : null;
      })(),
      ts: new Date().toISOString(),
    };
  }

  /** Operational alarms for pep-health (same rules as `index.ts health`). */
  function alerts() {
    const u = db.countsByStatus("unwraps");
    const queuedOver1h = db.unwrapsByStatus("queued").filter((x) => Date.now() - Date.parse(x.created_at) > 3600_000).length;
    return {
      queuedOver1h,
      unwrapGap: db.getKv("unwrap_gap") || null,
      payoutWaitingFunds: db.getKv("payout_waiting_funds") || null,
      needsReview: u.needs_review ?? 0,
      held: u.held ?? 0,
      invalid: u.invalid ?? 0,
      pauseNeeded: db.getKv("pause_needed") === "1",
      /** ids of payouts still unconfirmed / conflicted 30 min after paying (last 24 h) */
      paidUnconfirmed: db.getKv("paid_unconfirmed") || null,
      /** payouts stopped by the invariant preflight (reason) */
      payoutBlocked: db.getKv("payout_blocked") || null,
      payoutFeeHigh: db.getKv("payout_fee_high") || null,
      reserveUnreadableSince: db.getKv("reserve_unreadable") || null,
      undercoverCount: Number(db.getKv("undercover_count") || "0"),
      undercoverSince: db.getKv("undercover_since") || null,
      wpepPauseRequested: db.getKv("pause_wpep") === "1",
    };
  }

  async function reserve() {
    const r = await relayer.reserve();
    const reserveUnits = r.hotUnits + r.coldUnits;
    return {
      ts: new Date().toISOString(),
      hotUnits: r.hotUnits.toString(),
      coldUnits: r.coldUnits.toString(),
      reserveUnits: reserveUnits.toString(),
      totalSupplyUnits: r.totalSupplyUnits.toString(),
      openUnwrapUnits: r.openUnwrapUnits.toString(),
      openVoucherUnits: r.openVoucherUnits.toString(),
      reviewDepositUnits: r.reviewDepositUnits.toString(),
      bufferUnits: r.bufferUnits.toString(),
      liabilitiesUnits: r.liabilitiesUnits.toString(),
      backed: reserveUnits >= r.liabilitiesUnits,
      surplusUnits: (reserveUnits - r.liabilitiesUnits).toString(),
      coldAddresses: relayer.o.coldAddresses,
      reserveNote:
        "Custodial: the PEP backing wPEP is held by Block Zero (node hot wallet + 2-of-3 multisig cold reserve). " +
        "Reserve counts confirmed PEP only; liabilities = wPEP totalSupply (read live on BSC) + PEP owed for burned, " +
        "not yet paid unwraps + PEP received but not minted yet (confirmed deposits, unclaimed vouchers, and deposits " +
        "under manual review: orphan, over cap, below minimum). bufferUnits = operator's own PEP (label reserve-buffer), " +
        "part of the hot reserve, it absorbs network fees of sweeps and refills.",
    };
  }

  function account(evm: string) {
    const deposits = db.depositsFor(evm).map((d) => ({
      txid: d.txid,
      vout: d.vout,
      amountUnits: d.amount_units,
      confirmations: d.confirmations,
      required: relayer.requiredConfirmations(d.amount_units),
      status: d.status,
      wrapId: d.wrap_id,
    }));
    const statusOf = new Map(db.depositsFor(evm).map((d) => [d.wrap_id, d.status]));
    const halted = db.haltState().active;
    const feeBps = BigInt(relayer.limits?.feeBps ?? 0);
    const vouchers = db.vouchersFor(evm).map((v) => {
      const amount = BigInt(v.amount_units);
      const fee = (amount * feeBps) / 10_000n;
      const st = statusOf.get(v.wrap_id);
      // A17: a signature is handed out only while the deposit is voucher_signed and the relayer is not halted
      const claimable = st === "voucher_signed" && !halted;
      return {
        wrapId: v.wrap_id,
        to: evm.toLowerCase(),
        amountUnits: v.amount_units,
        feeUnits: fee.toString(),
        netUnits: (amount - fee).toString(),
        pepTxid: `0x${v.txid}`,
        vout: v.vout,
        deadline: v.deadline,
        signature: claimable ? v.signature : null,
        claimed: st === "claimed",
        claimable,
        reason: claimable || st === "claimed" ? null : halted ? "halted" : `deposit ${st ?? "unknown"}`,
      };
    });
    const unwraps = db.unwrapsFor(evm).map((u) => ({
      id: u.id,
      amountUnits: u.amount_units,
      feeUnits: u.fee_units,
      pepAddress: u.pep_address,
      status: u.status,
      pepTxid: u.pep_txid,
      evmTx: u.evm_tx,
    }));
    return { depositAddress: db.depositAddressFor(evm), deposits, vouchers, unwraps };
  }

  const cacheMs = o.cacheMs ?? 15_000;
  const cache = new Map<string, { at: number; body: Promise<unknown> }>();
  function cached(key: string, fn: () => Promise<unknown>): Promise<unknown> {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < cacheMs) return hit.body;
    const body = fn();
    cache.set(key, { at: Date.now(), body });
    body.catch(() => cache.delete(key)); // never cache a failure
    return body;
  }

  return createServer(async (req, res) => {
    const reqOrigin = (req.headers.origin as string | undefined) ?? null;
    const origin = reqOrigin && o.allowedOrigins.includes(reqOrigin) ? reqOrigin : null;
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname.replace(/\/+$/, "");
      if (req.method === "OPTIONS") {
        res.writeHead(204, origin ? { "access-control-allow-origin": origin, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type", vary: "Origin" } : {});
        return res.end();
      }
      if (req.method === "GET" && path === "/api/pep/status") return send(res, 200, await cached("status", status), origin);
      if (req.method === "GET" && path === "/api/pep/reserve") return send(res, 200, await cached("reserve", reserve), origin);
      if (req.method === "GET" && path === "/api/pep/validate-address") {
        const a = (url.searchParams.get("address") ?? "").trim();
        const reason = addressReason(a, net);
        let valid = reason === null && isValidPepAddress(a, net);
        let why = reason;
        if (valid) {
          try {
            valid = (await relayer.rpc.validateAddress(a)).isvalid === true;
            if (!valid) why = "rejected by the Pepecoin node";
          } catch {
            // node unreachable: the offline check (same rule as PepBridge on-chain) still holds
          }
        }
        return send(res, 200, { valid, reason: valid ? null : why }, origin);
      }
      const m = path.match(/^\/api\/pep\/account\/(0x[0-9a-fA-F]{40})$/);
      if (req.method === "GET" && m) return send(res, 200, account(m[1]), origin);
      if (req.method === "POST" && path === "/api/pep/deposit-address") {
        // POST from a foreign origin: browsers send Origin; reject anything not on the allow list
        if (reqOrigin && !origin) return send(res, 403, { error: "origin_not_allowed" }, null);
        const body = await readJson(req).catch(() => null);
        const evm = typeof body?.evm === "string" ? body.evm.trim() : "";
        if (!isAddress(evm, { strict: false })) return send(res, 400, { error: "invalid_evm_address" }, origin);
        if (!relayer.depositsOpen) {
          return send(res, 403, { error: db.haltState().active ? "halted" : "deposits_disabled" }, origin);
        }
        try {
          const pepAddress = await relayer.depositAddress(evm, new Date(), ipBucket(clientIp(req)));
          return send(res, 200, {
            pepAddress,
            evm: evm.toLowerCase(),
            confirmations: relayer.o.confirmations,
            confirmationTiers: (relayer.o.tiers ?? []).map((t) => ({ belowUnits: t.belowUnits === null ? null : t.belowUnits.toString(), confirmations: t.confirmations })),
            minDepositUnits: relayer.o.minDepositUnits.toString(),
            maxClaimUnits: (relayer.limits && relayer.limits.maxClaimUnits < relayer.o.maxClaimUnits ? relayer.limits.maxClaimUnits : relayer.o.maxClaimUnits).toString(),
          }, origin);
        } catch (e) {
          if (e instanceof RateLimited) return send(res, 429, { error: "rate_limited" }, origin);
          throw e;
        }
      }
      return send(res, 404, { error: "not_found" }, origin);
    } catch (e) {
      console.error(`[wpep] api ${req.method} ${req.url}: ${e instanceof Error ? e.message : e}`);
      return send(res, 500, { error: "internal" }, origin);
    }
  });
}
