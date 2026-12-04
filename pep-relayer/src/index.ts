import { mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { config } from "./config.js";
import { parseTiers } from "./watcher.js";
import { PepDb } from "./db.js";
import { HttpPepRpc } from "./pep-rpc.js";
import { ViemBscChain } from "./bsc.js";
import { Relayer, startChecks } from "./service.js";
import { createApi } from "./api.js";

/**
 * wpep-relayer commands:
 *   serve            poll loop (PEP watcher -> vouchers -> BSC scan -> payouts) + HTTP API on 127.0.0.1:3020
 *   status           node sync state (read-only)
 *   health           one JSON line for pep-health (node, cursors, halt, open/held/needs_review, reserve vs supply)
 *   unhalt "<note>"  operator clears the halt switch (audited); PepWrapClaim is unpaused separately by the admin
 *   restore-guard <bscBlock> "<note>"  after putting back a DB and/or wallet backup: halt, every queued/paying
 *                    unwrap up to that BSC block (and any rescanned later) -> needs_review, full wallet re-index
 *   release <id> "<note>"  operator puts a held / needs_review unwrap back into the payout queue (audited; the
 *                    wallet is searched for an earlier payout of that id before anything is sent)
 * PEP_START_HALTED=true: serve starts halted (restore guard after putting back a DB backup, see docs/pep/BETRIEB.md).
 */
function build(): Relayer {
  if (config.dbPath !== ":memory:") mkdirSync(dirname(config.dbPath), { recursive: true });
  const db = new PepDb(config.dbPath);
  const rpc = new HttpPepRpc(config.pep.rpcUrl, config.pep.rpcUser, config.pep.rpcPassword);
  const chain = new ViemBscChain({
    chainId: config.bsc.chainId,
    rpcUrls: config.bsc.rpcUrls,
    timeoutMs: config.bsc.rpcTimeoutMs,
    wPEP: config.bsc.wPEP,
    claimContract: config.bsc.claimContract,
    bridgeContract: config.bsc.bridgeContract,
    pauserKey: config.bsc.pauserKey,
  });
  const signer = config.mode === "live" && config.bsc.signerKey ? privateKeyToAccount(config.bsc.signerKey) : null;
  return new Relayer(rpc, db, chain, {
    mode: config.mode,
    depositsEnabled: config.depositsEnabled,
    network: config.pep.network,
    confirmations: config.pep.confirmations,
    tiers: parseTiers(config.pep.confirmationTiers),
    minDepositUnits: config.minDepositUnits,
    maxClaimUnits: config.bsc.maxClaimUnits,
    chainId: config.bsc.chainId,
    contracts: { wPEP: config.bsc.wPEP, pepWrapClaim: config.bsc.claimContract, pepBridge: config.bsc.bridgeContract },
    bsc: { startBlock: config.bsc.startBlock, lagBlocks: config.bsc.scanLagBlocks, chunkBlocks: config.bsc.logChunkBlocks },
    voucherValiditySeconds: config.bsc.voucherValiditySeconds,
    undercoverHaltMs: config.undercoverHaltMinutes * 60_000,
    signer,
    payout: {
      enabled: config.payoutsEnabled, maxUnits: config.payout.maxUnits, dailyUnits: config.payout.dailyUnits,
      walletPassphrase: config.pep.walletPassphrase, unlockSeconds: config.pep.unlockSeconds,
      maxNetworkFeeUnits: config.payout.maxNetworkFeeUnits, matchWindowSeconds: config.payout.matchWindowSeconds,
    },
    coldAddresses: config.pep.coldAddresses,
    newAddressesPerHour: config.api.newAddressesPerHour,
    newAddressesPerIpHour: config.api.newAddressesPerIpHour,
    walletPassphrase: config.pep.walletPassphrase,
    unlockSeconds: config.pep.unlockSeconds,
    expected: config.bsc.expected,
  });
}

async function serve(): Promise<void> {
  const relayer = build();
  // A11: exactly one serve per DB (a second one would race the payout queue)
  const owner = `${hostname()}:${process.pid}`;
  const lease = relayer.db.acquireLease(owner);
  if (!lease.ok) throw new Error(`refusing to start: another relayer (${lease.holder}) holds the DB lease (heartbeat ${lease.ageS}s ago)`);
  try {
    const pauser = await startChecks(relayer, {
      mode: config.mode,
      initDb: config.initDb,
      pauserMinWei: config.bsc.pauserMinWei,
      deployment: { chainId: config.bsc.chainId, wPEP: config.bsc.wPEP, pepWrapClaim: config.bsc.claimContract, pepBridge: config.bsc.bridgeContract },
    });
    if (pauser) console.log(`[wpep] pauser ${pauser.address}: PAUSER_ROLE claim=${pauser.claimRole} bridge=${pauser.bridgeRole} wpep=${pauser.wpepRole}, ${formatEther(pauser.bnbWei)} BNB`);
  } catch (e) {
    relayer.db.releaseLease(owner);
    throw e;
  }
  if (config.startHalted && relayer.db.halt("restore guard: PEP_START_HALTED (DB may be older than the wallet/chain)")) {
    console.error("[wpep] started HALTED (PEP_START_HALTED): reconcile, then `unhalt` and remove the flag");
  }
  console.log(`[wpep] mode=${config.mode} deposits=${relayer.depositsOpen} payouts=${config.payoutsEnabled} network=${config.pep.network} chain=${config.bsc.chainId} claim=${config.bsc.claimContract}`);
  // watch-only cold reserve (idempotent; no rescan, the cold addresses are fresh)
  for (const a of config.pep.coldAddresses) {
    await relayer.rpc.importAddress(a, "reserve-cold", false).catch((e) => console.error(`[wpep] importaddress ${a}: ${e.message}`));
  }
  const api = createApi(relayer, { allowedOrigins: config.api.allowedOrigins, payoutsEnabled: config.payoutsEnabled });
  api.listen(config.api.port, config.api.host, () => console.log(`[wpep] api on ${config.api.host}:${config.api.port}`));

  let stopping = false;
  const stop = () => {
    stopping = true;
    api.close();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  let lastErrors = "";
  while (!stopping) {
    if (!relayer.db.renewLease(owner)) {
      console.error("[wpep] DB lease lost to another process: stopping");
      api.close();
      process.exitCode = 3;
      return;
    }
    const log = await relayer.cycle();
    const errors = log.filter((s) => !s.ok).map((s) => `${s.step}: ${s.error}`).join(" | ");
    // log changes only (one line per state, not one per 15 s poll)
    if (errors !== lastErrors) {
      if (errors) console.error(`[wpep] cycle issues: ${errors}`);
      else console.log("[wpep] cycle ok");
      lastErrors = errors;
    }
    // one line per step that changed something
    for (const s of log) {
      const info = s.info as Record<string, unknown> | number | undefined;
      const busy =
        typeof info === "number"
          ? info > 0
          : !!info && typeof info === "object" &&
            (["newDeposits", "confirmed", "reorged", "claimed", "unwraps", "paid", "held", "needsReview", "reconciledClaims"].some((k) => (info[k] as number) > 0) ||
              (Array.isArray(info.reorgAfterVoucher) && info.reorgAfterVoucher.length > 0));
      if (s.ok && busy) console.log(`[wpep] ${s.step}: ${JSON.stringify(info, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    }
    await new Promise((r) => setTimeout(r, config.pollMs));
  }
  relayer.db.releaseLease(owner);
}

async function status(): Promise<void> {
  const rpc = new HttpPepRpc(config.pep.rpcUrl, config.pep.rpcUser, config.pep.rpcPassword);
  const info = await rpc.getBlockchainInfo();
  const peers = await rpc.getConnectionCount();
  console.log(JSON.stringify({
    chain: info.chain,
    blocks: info.blocks,
    headers: info.headers,
    // verificationprogress of this core version reports 1 during IBD, so measure against the header count
    syncedPercent: info.headers ? Math.round((info.blocks / info.headers) * 10000) / 100 : 0,
    initialBlockDownload: info.initialblockdownload ?? null,
    peers,
    confirmationsRequired: config.pep.confirmations,
    mode: config.mode,
  }, null, 2));
}

/** Read-only health snapshot for deploy/pep pep-health (exit 0 = ok, 1 = warn, 2 = alarm). */
async function health(): Promise<number> {
  const relayer = build();
  const db = relayer.db;
  const out: Record<string, unknown> = { ts: new Date().toISOString(), mode: config.mode };
  const alarms: string[] = [];
  const warns: string[] = [];
  try {
    const info = await relayer.rpc.getBlockchainInfo();
    const peers = await relayer.rpc.getConnectionCount();
    out.pep = { blocks: info.blocks, headers: info.headers, peers };
    if (peers === 0) alarms.push("pep_node:peers");
    if (info.headers - info.blocks > 5) warns.push("pep_node:behind");
  } catch (e) {
    alarms.push("pep_node:down");
  }
  const age = (k: string) => {
    const v = db.getKv(k);
    return v ? Math.round((Date.now() - Date.parse(v)) / 1000) : null;
  };
  out.lastCycleAgeS = age("last_cycle");
  out.pepPollAgeS = age("pep_last_poll");
  out.bscCursorAgeS = age("bsc_cursor_at");
  out.bscCursor = db.getCursor("bsc_cursor");
  out.bscTip = db.getKv("bsc_tip");
  if ((out.lastCycleAgeS as number | null) === null || (out.lastCycleAgeS as number) > 300) alarms.push("relayer:stalled");
  if ((out.pepPollAgeS as number | null) === null || (out.pepPollAgeS as number) > 300) alarms.push("pep_watcher:stalled");
  const steps = db.steps();
  out.steps = steps;
  for (const [name, s] of Object.entries(steps)) {
    if (!s.ok && Date.now() - Date.parse(s.since) > 900_000) alarms.push(`step:${name}:failing_15min`);
  }
  const inv = db.getKv("invariant");
  out.invariant = inv ? JSON.parse(inv) : null;
  if ((out.bscCursorAgeS as number | null) !== null && (out.bscCursorAgeS as number) > 900) warns.push("bsc_cursor:stuck");
  const halt = db.haltState();
  out.halted = halt;
  if (halt.active) alarms.push(`halted:${halt.reason}`);
  if (db.getKv("pause_needed") === "1") alarms.push("pause_needed");
  const gap = db.getKv("unwrap_gap");
  if (gap) alarms.push(`unwrap_gap:${gap}`);
  const deposits = db.countsByStatus("deposits");
  const unwraps = db.countsByStatus("unwraps");
  out.deposits = deposits;
  out.unwraps = unwraps;
  if (unwraps.needs_review) alarms.push(`unwraps:needs_review=${unwraps.needs_review}`);
  if (unwraps.paying) warns.push(`unwraps:paying=${unwraps.paying}`);
  if (unwraps.held) warns.push(`unwraps:held=${unwraps.held}`);
  if (unwraps.invalid) warns.push(`unwraps:invalid=${unwraps.invalid}`);
  if (deposits.orphan) warns.push(`deposits:orphan=${deposits.orphan}`);
  if (deposits.over_cap) warns.push(`deposits:over_cap=${deposits.over_cap}`);
  if (db.getKv("payout_waiting_funds")) warns.push("payout:waiting_for_funds");
  const unconfirmed = db.getKv("paid_unconfirmed");
  if (unconfirmed) alarms.push(`unwraps:paid_unconfirmed=${unconfirmed}`);
  const queuedOld = db.unwrapsByStatus("queued").filter((u) => Date.now() - Date.parse(u.created_at) > 3600_000).length;
  if (queuedOld && config.payoutsEnabled) alarms.push(`unwraps:queued_over_1h=${queuedOld}`);
  try {
    const r = await relayer.reserve();
    const reserve = r.hotUnits + r.coldUnits;
    out.reserve = { hotUnits: r.hotUnits.toString(), coldUnits: r.coldUnits.toString(), totalSupplyUnits: r.totalSupplyUnits.toString(), liabilitiesUnits: r.liabilitiesUnits.toString(), surplusUnits: (reserve - r.liabilitiesUnits).toString() };
    if (reserve < r.liabilitiesUnits) alarms.push("reserve:below_liabilities");
  } catch (e) {
    warns.push("reserve:unreadable");
  }
  out.alarms = alarms;
  out.warnings = warns;
  out.overall = alarms.length ? "alarm" : warns.length ? "warn" : "ok";
  console.log(JSON.stringify(out));
  return alarms.length ? 2 : warns.length ? 1 : 0;
}

const cmd = process.argv[2] ?? "status";
const run: Record<string, () => Promise<number | void>> = {
  serve,
  status,
  health,
  unhalt: async () => {
    const note = process.argv.slice(3).join(" ").trim();
    if (!note) throw new Error('usage: unhalt "<why it is safe again>"');
    const db = new PepDb(config.dbPath);
    db.unhalt(note);
    for (const k of ["claim_pause_tx", "bridge_pause_tx", "wpep_pause_tx", "pause_needed", "pause_wpep", "undercover_count", "undercover_since"]) db.setKv(k, "");
    console.log("halt cleared (paused contracts stay paused until the admin unpauses them)");
  },
  "restore-guard": async () => {
    const block = Number(process.argv[3]);
    const note = process.argv.slice(4).join(" ").trim();
    if (!Number.isInteger(block) || block <= 0 || !note) throw new Error('usage: restore-guard <bscBlockAtRestore> "<what was restored>"');
    const db = new PepDb(config.dbPath);
    const n = db.restoreGuard(block, note);
    console.log(`halted; ${n} queued/paying unwrap(s) up to BSC block ${block} -> needs_review; reconcile, then release one by one and unhalt`);
  },
  release: async () => {
    const id = Number(process.argv[3]);
    const note = process.argv.slice(4).join(" ").trim();
    if (!Number.isInteger(id) || id < 0 || !note) throw new Error('usage: release <unwrapId> "<why it is safe to pay>"');
    const db = new PepDb(config.dbPath);
    db.releaseUnwrap(id, note);
    console.log(`unwrap ${id} queued again (the wallet is checked for an earlier payout before sending)`);
  },
};
if (!run[cmd]) {
  console.error(`unknown command ${cmd} (available: ${Object.keys(run).join(", ")})`);
  process.exit(2);
}
run[cmd]()
  .then((code) => {
    // exitCode instead of exit(): lets open HTTP keep-alive handles close (process.exit aborts on Windows libuv)
    if (typeof code === "number") process.exitCode = code;
  })
  .catch((e) => {
    console.error(String(e));
    process.exit(1);
  });
