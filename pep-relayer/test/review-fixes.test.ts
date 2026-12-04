// Regression tests for the independent review of 04.12.2026 (findings H1-H2, M1-M5, L4-L6), one test per finding.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { PepDb } from "../src/db.js";
import { RpcError } from "../src/pep-rpc.js";
import { PayoutWorker, payoutComment, MAX_ATTEMPTS } from "../src/payout.js";
import { BscScanner } from "../src/bsc.js";
import { Relayer, RateLimited } from "../src/service.js";
import { DepositWatcher } from "../src/watcher.js";
import { isValidPepAddress } from "../src/pep-address.js";
import { clientIp, createApi } from "../src/api.js";

const PEP = 100_000_000n;

function pepAddr(n: number): string {
  const sha = (b: Buffer) => createHash("sha256").update(b).digest();
  const payload = Buffer.concat([Buffer.from([56]), Buffer.alloc(16), Buffer.from(n.toString(16).padStart(8, "0"), "hex")]);
  let x = BigInt("0x" + Buffer.concat([payload, sha(sha(payload)).subarray(0, 4)]).toString("hex"));
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let out = "";
  while (x > 0n) {
    out = A[Number(x % 58n)] + out;
    x /= 58n;
  }
  return out;
}

/** Fake Pepecoin node with the Bitcoin-0.14 CommitTransaction order (AddToWallet before the mempool check). */
class Node {
  listed: any[] = [];
  sent: any[] = [];
  balance = 1_000_000;
  mode: "ok" | "commitfail" | "toosmall" = "ok";
  mine = new Set<string>();
  n = 0;
  async sendToAddress(address: string, amount: string, comment: string) {
    if (this.mode === "toosmall" && Number(amount) < 1) throw new RpcError("sendtoaddress", -4, "The transaction amount is too small to pay the fee");
    const txid = (++this.n).toString(16).padStart(64, "0");
    this.sent.push({ address, amount, comment, txid });
    this.listed.push({ txid, category: "send", amount: -Number(amount), address, comment });
    if (this.mode === "commitfail") throw new RpcError("sendtoaddress", -4, "Error: The transaction was rejected! Reason given: too-long-mempool-chain");
    return txid;
  }
  async listTransactions(count: number, skip: number) {
    return this.listed.slice(skip, skip + count);
  }
  async getBalance() {
    return this.balance;
  }
  async walletPassphrase() {}
  async walletLock() {}
  async validateAddress(a: string) {
    return { isvalid: isValidPepAddress(a), ismine: this.mine.has(a) };
  }
  async getNewAddress() {
    await new Promise((r) => setTimeout(r, 5));
    return pepAddr(++this.n);
  }
  async listUnspent() {
    return [];
  }
  unspentAll: any[] = [];
  async listUnspentAll() {
    return this.unspentAll;
  }
  txs = new Map<string, any>();
  async getTransaction(txid: string) {
    if (this.txs.has(txid)) return this.txs.get(txid);
    // like the real node: a tx in the wallet history is known to gettransaction
    const l = this.listed.find((t: any) => t.txid === txid);
    return l ? { txid, amount: l.amount, confirmations: l.confirmations ?? 0 } : null;
  }
}

const cfg = { enabled: true, maxUnits: 1000n * PEP, dailyUnits: 100_000n * PEP, walletPassphrase: "", unlockSeconds: 5 };
const ins = (db: PepDb, id: number, amount = 10n * PEP) =>
  db.insertUnwrap({ id, evmTx: "0x" + "e".repeat(64), bscBlock: 1, user: "0x" + "1".repeat(40), amountUnits: amount, feeUnits: 0n, pepAddress: pepAddr(id + 1), status: "queued" });

function relayerFor(node: Node, db: PepDb, chain: any = {}, extra: Record<string, unknown> = {}) {
  return new Relayer(node as any, db, chain, {
    mode: "live", depositsEnabled: true, network: "main", confirmations: 60, minDepositUnits: 10n * PEP, maxClaimUnits: 1000n * PEP, chainId: 56,
    contracts: { wPEP: "0x0000000000000000000000000000000000000001", pepWrapClaim: "0x0000000000000000000000000000000000000002", pepBridge: "0x0000000000000000000000000000000000000003" },
    bsc: { startBlock: 0n, lagBlocks: 15n, chunkBlocks: 50n }, voucherValiditySeconds: 3600, signer: null,
    payout: cfg, coldAddresses: [], newAddressesPerHour: 3, walletPassphrase: "", unlockSeconds: 1, ...extra,
  } as any);
}

test("H1: DB restored from a backup does not pay an unwrap the wallet already paid", async () => {
  const db = new PepDb(":memory:");
  const node = new Node();
  ins(db, 0);
  // paid after the backup was taken: only the wallet remembers it, deep in its history (pagination)
  for (let i = 0; i < 1200; i++) node.listed.push({ txid: "cd".repeat(32), category: "receive", amount: 1 });
  node.listed.push({ txid: "aa".repeat(32), category: "send", amount: -10, comment: payoutComment(0) });
  const r = await new PayoutWorker(node as any, db, cfg).run();
  assert.equal(node.sent.length, 0, "no second payout");
  assert.equal(db.getUnwrap(0)!.status, "paid");
  assert.equal(db.getUnwrap(0)!.pep_txid, "aa".repeat(32));
  assert.equal(r.recovered, 1);
});

test("H2: -4 after the tx reached the wallet is resolved as paid, never sent twice", async () => {
  const db = new PepDb(":memory:");
  const node = new Node();
  ins(db, 0);
  node.mode = "commitfail";
  await new PayoutWorker(node as any, db, cfg).run();
  assert.equal(db.getUnwrap(0)!.status, "paid");
  node.mode = "ok";
  await new PayoutWorker(node as any, db, cfg).run();
  assert.equal(node.sent.length, 1, "exactly one wallet send for one unwrap");
});

test("M1: a permanently failing unwrap goes to held after MAX_ATTEMPTS and does not block the queue", async () => {
  const db = new PepDb(":memory:");
  const node = new Node();
  node.mode = "toosmall";
  ins(db, 0, 50_000_000n);
  ins(db, 1, 100n * PEP);
  await new PayoutWorker(node as any, db, cfg).run();
  assert.equal(db.getUnwrap(1)!.status, "paid", "the next unwrap is paid in the same cycle");
  for (let i = 1; i < MAX_ATTEMPTS; i++) await new PayoutWorker(node as any, db, cfg).run();
  const u0 = db.getUnwrap(0)!;
  assert.equal(u0.status, "held");
  assert.equal(u0.attempts, MAX_ATTEMPTS);
  assert.equal(node.sent.length, 1);
});

test("L5: release puts a held unwrap back into the queue (audited), other states are refused", async () => {
  const db = new PepDb(":memory:");
  ins(db, 0);
  db.setUnwrapStatus(0, "held", { error: "limit" });
  db.releaseUnwrap(0, "checked by operator");
  assert.equal(db.getUnwrap(0)!.status, "queued");
  assert.equal(db.getUnwrap(0)!.attempts, 0);
  db.setUnwrapStatus(0, "paid", { pepTxid: "ab".repeat(32) });
  assert.throws(() => db.releaseUnwrap(0, "x"), /only held\/needs_review/);
  const ev = db.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'unwrap_released'").get() as { n: number };
  assert.equal(ev.n, 1);
});

test("M2: reserve proof counts open unwraps and unminted deposits as liabilities", async () => {
  const db = new PepDb(":memory:");
  const node = new Node();
  node.balance = 90;
  const chain = { totalSupply: async () => 80n * PEP, isClaimed: async () => false };
  const r = relayerFor(node, db, chain);
  ins(db, 0, 10n * PEP); // burned, not paid yet
  db.insertDeposit({ txid: "11".repeat(32), vout: 0, pep_address: pepAddr(99), evm_address: "0x" + "2".repeat(40), amount_units: (5n * PEP).toString(), confirmations: 60, status: "voucher_signed", wrap_id: "0x" + "33".repeat(32) });
  const res = await r.reserve();
  assert.equal(res.liabilitiesUnits, 95n * PEP);
  assert.ok(res.hotUnits + res.coldUnits < res.liabilitiesUnits, "90 PEP do not cover 80 supply + 10 owed + 5 unminted");
});

test("M3: 20 parallel deposit-address requests respect the global and the per-IP limit", async () => {
  const db = new PepDb(":memory:");
  const node = new Node();
  const r = relayerFor(node, db, {}, { newAddressesPerHour: 3 });
  const evms = Array.from({ length: 20 }, (_, i) => "0x" + (i + 1).toString(16).padStart(40, "0"));
  const out = await Promise.allSettled(evms.map((e) => r.depositAddress(e)));
  assert.equal(out.filter((o) => o.status === "fulfilled").length, 3);
  assert.ok(out.filter((o) => o.status === "rejected").every((o) => (o as PromiseRejectedResult).reason instanceof RateLimited));

  const db2 = new PepDb(":memory:");
  const r2 = relayerFor(new Node(), db2, {}, { newAddressesPerHour: 100, newAddressesPerIpHour: 2 });
  const out2 = await Promise.allSettled(evms.map((e) => r2.depositAddress(e, new Date(), "203.0.113.7")));
  assert.equal(out2.filter((o) => o.status === "fulfilled").length, 2);
  // an existing mapping is always returned, also over the limit
  assert.equal(await r2.depositAddress(evms[0], new Date(), "203.0.113.7"), db2.depositAddressFor(evms[0]));
});

test("M3: client IP trusts X-Forwarded-For only from the local proxy", () => {
  const mk = (peer: string, xff?: string) => ({ socket: { remoteAddress: peer }, headers: xff ? { "x-forwarded-for": xff } : {} }) as unknown as IncomingMessage;
  assert.equal(clientIp(mk("127.0.0.1", "1.2.3.4, 198.51.100.9")), "198.51.100.9");
  assert.equal(clientIp(mk("::ffff:127.0.0.1", "198.51.100.9")), "198.51.100.9");
  assert.equal(clientIp(mk("203.0.113.5", "1.2.3.4")), "203.0.113.5");
});

test("M4: an unwrap inside the lag window is not a gap (nextUnwrapId read at the cursor block)", async () => {
  const db = new PepDb(":memory:");
  let getLogsCalls = 0;
  let readAt: bigint | undefined;
  const chain: any = {
    async tip() { return 100_000n; },
    async events() { return { events: [], scanEnd: 100_000n - 15n }; },
    async unwrapLogs() { getLogsCalls++; return []; },
    async isClaimed() { return false; },
    async nextUnwrapId(block?: bigint) { readAt = block; return block !== undefined && block < 99_995n ? 0n : 1n; },
  };
  db.setCursor("bsc_cursor", String(100_000n - 16n));
  const s = new BscScanner(chain, db, new Node() as any, { startBlock: 0n, lagBlocks: 15n, chunkBlocks: 2000n, network: "main" });
  const res = await s.scan();
  assert.equal(readAt, 100_000n - 15n);
  assert.deepEqual(res.gap, []);
  assert.equal(getLogsCalls, 0);
  assert.equal(db.getKv("unwrap_gap"), "");
});

test("M5: dust below the minimum ends in below_min and is not re-checked any more", async () => {
  const db = new PepDb(":memory:");
  const dep = pepAddr(5);
  db.addDepositAddress(dep, "0x" + "4".repeat(40));
  let gettx = 0;
  const rpc: any = {
    async listSinceBlock() { return { transactions: [{ category: "receive", address: dep, amount: 0.5, vout: 0, confirmations: 70, txid: "55".repeat(32) }], lastblock: "b1" }; },
    async getTransaction() { gettx++; return { confirmations: 80 }; },
  };
  const w = new DepositWatcher(rpc, db, { confirmations: 60, maxClaimUnits: 1000n * PEP, minDepositUnits: 10n * PEP });
  await w.poll();
  assert.equal(db.getDeposit("55".repeat(32), 0)!.status, "below_min");
  rpc.listSinceBlock = async () => ({ transactions: [], lastblock: "b2" });
  await w.poll();
  assert.equal(gettx, 0, "final state: no gettransaction re-check");
});

test("L6: an unwrap to a bridge-owned PEP address is marked invalid, never paid", async () => {
  const db = new PepDb(":memory:");
  const node = new Node();
  const own = pepAddr(7);
  node.mine.add(own);
  const s = new BscScanner({} as any, db, node as any, { startBlock: 0n, lagBlocks: 15n, chunkBlocks: 50n, network: "main" });
  const res = { scannedTo: null, claimed: 0, unwraps: 0, invalid: 0, reconciledClaims: 0, gap: [] as string[] };
  await s.apply({ kind: "unwrap", id: 0n, user: "0x" + "1".repeat(40), amount: 10n * PEP, fee: 0n, pepAddress: own, txHash: "0x" + "f".repeat(64), block: 1n } as any, res);
  assert.equal(db.getUnwrap(0)!.status, "invalid");
  assert.match(db.getUnwrap(0)!.error ?? "", /bridge-owned/);
});

test("L4: /status and /reserve are cached, so a burst hits the node once", async () => {
  const db = new PepDb(":memory:");
  const node: any = new Node();
  let calls = 0;
  node.getBlockchainInfo = async () => { calls++; return { chain: "main", blocks: 1, headers: 1 }; };
  node.getConnectionCount = async () => 8;
  const r = relayerFor(node, db, { totalSupply: async () => 0n });
  const api = createApi(r, { allowedOrigins: [], payoutsEnabled: false, cacheMs: 60_000 });
  await new Promise<void>((ok) => api.listen(0, "127.0.0.1", ok));
  const port = (api.address() as { port: number }).port;
  try {
    for (let i = 0; i < 5; i++) await (await fetch(`http://127.0.0.1:${port}/api/pep/status`)).json();
    assert.equal(calls, 1);
    const rs = await (await fetch(`http://127.0.0.1:${port}/api/pep/reserve`)).json();
    assert.equal(rs.liabilitiesUnits, "0");
    assert.equal(rs.backed, true);
    const st = await (await fetch(`http://127.0.0.1:${port}/api/pep/status`)).json();
    assert.equal(typeof st.alerts.queuedOver1h, "number");
  } finally {
    await new Promise((ok) => api.close(ok));
  }
});
