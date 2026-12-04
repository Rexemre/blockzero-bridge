import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";
import { isValidPepAddress } from "../src/pep-address.js";
import type { Hex } from "viem";
import { PepDb } from "../src/db.js";
import { RpcError, unitsToPep, type ListTx, type PepRpc, type SinceBlockTx, type WalletTx } from "../src/pep-rpc.js";
import { BscScanner, type BridgeEvent, type BscChain, type ChainLimits } from "../src/bsc.js";
import { PayoutWorker, payoutComment } from "../src/payout.js";
import { Relayer, type RelayerOptions } from "../src/service.js";
import { createApi } from "../src/api.js";
import { wrapIdFor } from "../src/voucher.js";

const PEP = 100_000_000n;

/** Valid mainnet P2PKH address from a counter (base58check, version 56). */
function pepAddr(n: number): string {
  const sha = (b: Buffer) => createHash("sha256").update(b).digest();
  const payload = Buffer.concat([Buffer.from([56]), Buffer.alloc(16), Buffer.from(n.toString(16).padStart(8, "0"), "hex")]);
  let x = BigInt("0x" + Buffer.concat([payload, sha(sha(payload)).subarray(0, 4)]).toString("hex"));
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let out = "";
  while (x > 0n) { out = A[Number(x % 58n)] + out; x /= 58n; }
  return out;
}
const USER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const P2PKH = "PcTz35ubZVG31DGibMAXRNd8vEM8mu9Cii";
const P2SH = "9vyUZPmoRMWFCUXmm5qgw7NPX5b4aiRABc";
const SIGNER = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const CLAIM = "0x5FbDB2315678afecb367f032d93F642f64180aa3" as const;

/** In-memory Pepecoin node: wallet txs, balance, sends; every call is recorded. */
class FakeNode implements PepRpc {
  txs: SinceBlockTx[] = [];
  walletTxs = new Map<string, WalletTx>();
  lastblock = "b1";
  balance = 0;
  sent: { address: string; amount: string; comment: string; txid: string }[] = [];
  listed: ListTx[] = [];
  sendBehaviour: "ok" | "timeout" | "insufficient" = "ok";
  locked = true;
  encrypted = true;
  calls: string[] = [];
  addrN = 0;

  async getBlockchainInfo() { return { chain: "main", blocks: 100, headers: 100, verificationprogress: 1, bestblockhash: "h" }; }
  async getBlockHash() { return "h"; }
  async getNewAddress(label: string) { this.calls.push(`getnewaddress ${label}`); return this.addrN++ === 0 ? P2PKH : pepAddr(this.addrN); }
  async validateAddress(a: string) { return { isvalid: isValidPepAddress(a) }; }
  async listSinceBlock() { return { transactions: this.txs, lastblock: this.lastblock }; }
  async getConnectionCount() { return 8; }
  async getTransaction(txid: string) {
    this.calls.push(`gettransaction ${txid.slice(0, 4)}`);
    const w = this.walletTxs.get(txid);
    if (w) return w;
    // a tx in the current listing is known to the wallet with its receive outputs (like the real node)
    const outs = this.txs.filter((t) => t.txid === txid);
    if (!outs.length) return null;
    return {
      txid, amount: outs[0].amount, confirmations: outs[0].confirmations,
      details: outs.map((t) => ({ address: t.address, category: t.category, amount: t.amount, vout: t.vout })),
    };
  }
  async sendToAddress(address: string, amount: string, comment: string) {
    this.calls.push(`send ${amount}`);
    if (this.encrypted && this.locked) throw new RpcError("sendtoaddress", -13, "Please enter the wallet passphrase");
    if (this.sendBehaviour === "insufficient") throw new RpcError("sendtoaddress", -6, "Insufficient funds");
    const txid = `${(this.sent.length + 1).toString(16).padStart(2, "0")}`.repeat(32);
    this.sent.push({ address, amount, comment, txid });
    this.listed.push({ txid, category: "send", amount: -Number(amount), address, comment });
    this.walletTxs.set(txid, { txid, amount: -Number(amount), confirmations: 0 });
    if (this.sendBehaviour === "timeout") throw new Error("fetch failed: socket hang up");
    return txid;
  }
  async listTransactions() { return this.listed; }
  /** hot balance: the test's own value + confirmed deposits of the current listing (like getbalance minconf 1) */
  async getBalance() { return this.balance + this.txs.filter((t) => t.category === "receive" && t.confirmations >= 1).reduce((x, t) => x + Number(t.amount), 0); }
  async getWalletInfo() { return { balance: this.balance }; }
  async walletPassphrase(p: string) { this.calls.push("unlock"); if (p !== "pw") throw new RpcError("walletpassphrase", -14, "wrong"); this.locked = false; }
  async walletLock() { this.calls.push("lock"); this.locked = true; }
  async keypoolRefill() {}
  async importAddress() {}
  coldAmount = 7;
  async listUnspent() { return [{ address: P2SH, amount: this.coldAmount, spendable: false, confirmations: 10 }]; }
  async listUnspentAll() { return []; }
}

class FakeChain implements BscChain {
  head = 1000n;
  pending: BridgeEvent[] = [];
  claimedOnChain = new Set<string>();
  next = 0n;
  supply = 0n;
  paused = false;
  pauseKey = true;
  pauseCalls = 0;
  failGetLogsFrom: bigint | null = null;
  hidden: BridgeEvent[] = [];
  async tip() { return this.head; }
  async events(from: bigint, to: bigint) {
    const end = this.failGetLogsFrom !== null && this.failGetLogsFrom <= to ? this.failGetLogsFrom - 1n : to;
    return { events: this.pending.filter((e) => e.block >= from && e.block <= end), scanEnd: end };
  }
  async unwrapLogs(ids: bigint[], from: bigint, to: bigint) {
    return this.hidden.filter((e) => e.kind === "unwrap" && ids.includes(e.id) && e.block >= from && e.block <= to);
  }
  async isClaimed(w: Hex) { return this.claimedOnChain.has(w); }
  async nextUnwrapId() { return this.next; }
  /** Current supply = `supply` (as set by a test); at a block: claims - unwraps of the event stream (or an override). */
  supplyAtOverride: bigint | null = null;
  async totalSupply(block?: bigint) {
    if (block === undefined) return this.supply;
    if (this.supplyAtOverride !== null) return this.supplyAtOverride;
    let s = 0n;
    for (const e of [...this.pending, ...this.hidden]) {
      if (e.block > block) continue;
      if (e.kind === "claimed") s += e.amount;
      if (e.kind === "unwrap") s -= e.amount;
    }
    return s;
  }
  async limits(): Promise<ChainLimits> {
    return { feeBps: 80, maxClaimUnits: 10_000n * PEP, dailyMintCapUnits: 50_000n * PEP, minUnwrapUnits: 10n * PEP, claimPaused: this.paused, bridgePaused: false };
  }
  async pauseClaim() {
    this.pauseCalls++;
    if (!this.pauseKey) return null;
    this.paused = true;
    return "0xpause" as Hex;
  }
}

function options(o: Partial<RelayerOptions> = {}): RelayerOptions {
  return {
    mode: "live",
    depositsEnabled: true,
    network: "main",
    confirmations: 60,
    minDepositUnits: 10n * PEP,
    maxClaimUnits: 100_000n * PEP,
    chainId: 97,
    contracts: { wPEP: "0x0000000000000000000000000000000000000001", pepWrapClaim: CLAIM, pepBridge: "0x0000000000000000000000000000000000000003" },
    bsc: { startBlock: 900n, lagBlocks: 15n, chunkBlocks: 50n },
    voucherValiditySeconds: 72 * 3600,
    signer: SIGNER,
    payout: { enabled: true, maxUnits: 1_000n * PEP, dailyUnits: 2_000n * PEP, walletPassphrase: "pw", unlockSeconds: 5 },
    coldAddresses: [P2SH],
    newAddressesPerHour: 3,
    walletPassphrase: "pw",
    unlockSeconds: 5,
    ...o,
  };
}

function setup(o: Partial<RelayerOptions> = {}) {
  const db = new PepDb(":memory:");
  const node = new FakeNode();
  const chain = new FakeChain();
  const relayer = new Relayer(node, db, chain, options(o));
  return { db, node, chain, relayer };
}

const T1 = "a1".repeat(32);
const dep = (o: Partial<SinceBlockTx> = {}): SinceBlockTx => ({ category: "receive", address: P2PKH, amount: 100, vout: 0, confirmations: 61, txid: T1, ...o });
const unwrapEv = (id: bigint, o: Partial<Extract<BridgeEvent, { kind: "unwrap" }>> = {}): BridgeEvent => ({
  kind: "unwrap", id, user: USER, amount: 20n * PEP, fee: 16_000_000n, pepAddress: P2PKH, txHash: `0x${"cd".repeat(32)}`, block: 920n, ...o,
});

test("deposit -> voucher -> WrapClaimed marks the deposit claimed", async () => {
  const { db, node, chain, relayer } = setup();
  await relayer.depositAddress(USER);
  node.txs = [dep()];
  await relayer.cycle();
  assert.equal(db.getDeposit(T1, 0)?.status, "voucher_signed");
  const wrapId = wrapIdFor(T1, 0);
  chain.pending = [{ kind: "claimed", wrapId, to: USER, amount: 100n * PEP, fee: 80_000_000n, txHash: `0x${"ee".repeat(32)}`, block: 960n }];
  assert.equal(db.getCursor("bsc_cursor"), "949"); // first cycle: 900 + chunk 50 - 1, never jumps to the tip
  await relayer.cycle();
  assert.equal(db.getDeposit(T1, 0)?.status, "claimed");
  assert.equal(db.getCursor("bsc_cursor"), "985"); // tip 1000 - lag 15
});

test("claimed(wrapId) reconciliation catches a claim the scan did not see (smart wallet)", async () => {
  const { db, node, chain, relayer } = setup();
  await relayer.depositAddress(USER);
  node.txs = [dep()];
  await relayer.cycle();
  chain.claimedOnChain.add(wrapIdFor(T1, 0));
  await relayer.cycle();
  assert.equal(db.getDeposit(T1, 0)?.status, "claimed");
});

test("seen deposit not listed any more is re-checked with gettransaction (mempool eviction / double spend)", async () => {
  const { db, node, relayer } = setup();
  await relayer.depositAddress(USER);
  node.txs = [dep({ confirmations: 0 })];
  await relayer.watcher.poll();
  assert.equal(db.getDeposit(T1, 0)?.status, "seen");
  node.txs = [];
  // wallet no longer knows the tx -> reorged
  let r = await relayer.watcher.poll();
  assert.equal(r.rechecked, 1);
  assert.equal(db.getDeposit(T1, 0)?.status, "reorged");
  // a second deposit gets conflicted (double spend)
  const T2 = "b2".repeat(32);
  node.txs = [dep({ txid: T2, confirmations: 3 })];
  await relayer.watcher.poll();
  node.txs = [];
  node.walletTxs.set(T2, { txid: T2, amount: 100, confirmations: -2 });
  r = await relayer.watcher.poll();
  assert.equal(db.getDeposit(T2, 0)?.status, "reorged");
  // and one that matured after the cursor moved on is promoted via gettransaction
  const T3 = "c3".repeat(32);
  node.txs = [dep({ txid: T3, confirmations: 59 })];
  await relayer.watcher.poll();
  node.txs = [];
  node.walletTxs.set(T3, { txid: T3, amount: 100, confirmations: 61 });
  await relayer.watcher.poll();
  assert.equal(db.getDeposit(T3, 0)?.status, "confirmed");
});

test("reorg_after_voucher halts (no vouchers, no payouts) and pauses PepWrapClaim exactly once", async () => {
  const { db, node, chain, relayer } = setup();
  await relayer.depositAddress(USER);
  node.txs = [dep()];
  await relayer.cycle();
  assert.equal(db.getDeposit(T1, 0)?.status, "voucher_signed");
  // deposit drops out of the listing and the wallet sees it back at 0 confirmations
  node.txs = [];
  node.walletTxs.set(T1, { txid: T1, amount: 100, confirmations: 0 });
  await relayer.cycle();
  const h = db.haltState();
  assert.equal(h.active, true);
  assert.match(h.reason!, /reorg_after_voucher/);
  assert.equal(chain.paused, true);
  assert.equal(chain.pauseCalls, 1);
  assert.equal(db.getKv("claim_pause_tx"), "0xpause");
  // further cycles: no second pause, no new vouchers, no payouts
  const T2 = "b2".repeat(32);
  node.txs = [dep({ txid: T2 })];
  chain.head = 1100n;
  chain.pending = [unwrapEv(0n, { block: 990n })];
  chain.next = 1n;
  node.balance = 1000;
  await relayer.cycle();
  assert.equal(chain.pauseCalls, 1);
  assert.equal(db.getDeposit(T2, 0)?.status, "confirmed");
  assert.equal(db.getUnwrap(0)?.status, "queued");
  assert.equal(node.sent.length, 0);
  // API: deposits closed while halted
  assert.equal(relayer.depositsOpen, false);
});

test("without pauser key the halt is reported as pause_needed", async () => {
  const { db, node, chain, relayer } = setup();
  chain.pauseKey = false;
  await relayer.depositAddress(USER);
  node.txs = [dep()];
  await relayer.cycle();
  node.txs = [dep({ confirmations: -1 })];
  await relayer.cycle();
  assert.equal(db.haltState().active, true);
  assert.equal(db.getKv("pause_needed"), "1");
  assert.equal(chain.paused, false);
});

test("WrapClaimed for an unknown wrapId halts", async () => {
  const { db, chain, relayer } = setup();
  chain.pending = [{ kind: "claimed", wrapId: `0x${"99".repeat(32)}`, to: USER, amount: 5n, fee: 0n, txHash: `0x${"ee".repeat(32)}`, block: 901n }];
  await relayer.cycle();
  assert.match(db.haltState().reason ?? "", /unknown wrapId/);
});

test("unwrap: paid once with comment, wallet unlocked only around the send", async () => {
  const { db, node, chain, relayer } = setup();
  node.balance = 500;
  chain.pending = [unwrapEv(0n)];
  chain.next = 1n;
  await relayer.cycle();
  const u = db.getUnwrap(0)!;
  assert.equal(u.status, "paid");
  assert.equal(node.sent.length, 1);
  assert.deepEqual(node.sent[0], { address: P2PKH, amount: "20.00000000", comment: payoutComment(0), txid: u.pep_txid });
  assert.deepEqual(node.calls.filter((c) => ["unlock", "lock"].includes(c) || c.startsWith("send")), ["unlock", "send 20.00000000", "lock"]);
  assert.equal(node.locked, true);
  await relayer.cycle();
  assert.equal(node.sent.length, 1, "never paid twice");
});

test("unwrap to an invalid address is stored as invalid and never paid", async () => {
  const { db, node, chain, relayer } = setup();
  node.balance = 500;
  chain.pending = [unwrapEv(0n, { pepAddress: "PcTz35ubZVG31DGibMAXRNd8vEM8mu9Cij" }), unwrapEv(1n, { pepAddress: "D9gJSGA76oDFjweTxSWEp7YgZ7ecJZhGeU" })];
  chain.next = 2n;
  await relayer.cycle();
  assert.equal(db.getUnwrap(0)?.status, "invalid");
  assert.equal(db.getUnwrap(1)?.status, "invalid");
  assert.equal(node.sent.length, 0);
});

test("payout limits: above per-unwrap max and above the 24 h ceiling -> held; low hot balance -> wait (FIFO)", async () => {
  const { db, node, chain, relayer } = setup();
  node.balance = 5000;
  chain.pending = [
    unwrapEv(0n, { amount: 1_500n * PEP }), // > max 1000
    unwrapEv(1n, { amount: 900n * PEP }),
    unwrapEv(2n, { amount: 900n * PEP }),
    unwrapEv(3n, { amount: 900n * PEP }), // 1800 + 900 > daily 2000
  ];
  chain.next = 4n;
  await relayer.cycle();
  assert.equal(db.getUnwrap(0)?.status, "held");
  assert.equal(db.getUnwrap(1)?.status, "paid");
  assert.equal(db.getUnwrap(2)?.status, "paid");
  assert.equal(db.getUnwrap(3)?.status, "held");

  // A16: an unwrap larger than the hot balance waits for a refill without blocking a smaller later one
  const s = setup();
  s.node.balance = 15;
  s.node.coldAmount = 100;
  s.chain.pending = [unwrapEv(0n), unwrapEv(1n, { amount: 10n * PEP })];
  s.chain.next = 2n;
  await s.relayer.cycle();
  assert.equal(s.db.getUnwrap(0)?.status, "queued");
  assert.equal(s.db.getUnwrap(1)?.status, "paid", "the smaller later unwrap is paid meanwhile");
  assert.match(s.db.getKv("payout_waiting_funds") ?? "", /unwrap 0/);
});

test("crash between paying and txid: recovered via wallet comment, otherwise needs_review, never resent", async () => {
  const { db, node, chain, relayer } = setup();
  node.balance = 500;
  node.sendBehaviour = "timeout"; // node sent it, but the reply got lost
  chain.pending = [unwrapEv(0n)];
  chain.next = 1n;
  await relayer.cycle();
  assert.equal(db.getUnwrap(0)?.status, "paying");
  node.sendBehaviour = "ok";
  await relayer.cycle();
  assert.equal(db.getUnwrap(0)?.status, "paid");
  assert.equal(db.getUnwrap(0)?.pep_txid, node.sent[0].txid);
  assert.equal(node.sent.length, 1);

  // simulated crash: row left in paying, nothing in the wallet
  const s = setup();
  s.db.insertUnwrap({ id: 7, evmTx: "0x1", bscBlock: 1, user: USER, amountUnits: 20n * PEP, feeUnits: 0n, pepAddress: P2PKH, status: "queued" });
  s.db.setUnwrapStatus(7, "paying");
  s.node.balance = 500;
  const w = new PayoutWorker(s.node, s.db, { enabled: true, maxUnits: 1000n * PEP, dailyUnits: 2000n * PEP, walletPassphrase: "pw", unlockSeconds: 5 });
  const r = await w.run();
  assert.equal(r.needsReview, 1);
  assert.equal(s.db.getUnwrap(7)?.status, "needs_review");
  await w.run();
  assert.equal(s.node.sent.length, 0);
});

test("node error on send (insufficient funds) re-queues without a tx", async () => {
  const { db, node, chain, relayer } = setup();
  node.balance = 500;
  node.sendBehaviour = "insufficient";
  chain.pending = [unwrapEv(0n)];
  chain.next = 1n;
  await relayer.cycle();
  assert.equal(db.getUnwrap(0)?.status, "queued");
  assert.match(db.getUnwrap(0)?.error ?? "", /Insufficient/);
  assert.equal(node.locked, true);
});

test("preview mode: no deposit addresses, no vouchers, no payouts, but scanning", async () => {
  const { db, node, chain, relayer } = setup({ mode: "preview" });
  assert.equal(relayer.issuer, null);
  assert.equal(relayer.depositsOpen, false);
  db.addDepositAddress(P2PKH, USER); // as if created earlier
  node.txs = [dep()];
  node.balance = 500;
  chain.pending = [unwrapEv(0n)];
  chain.next = 1n;
  await relayer.cycle();
  assert.equal(db.getDeposit(T1, 0)?.status, "confirmed");
  assert.equal(db.getUnwrap(0)?.status, "queued");
  assert.equal(node.sent.length, 0);
});

test("BSC cursor stops before an unscannable block and nextUnwrapId gap is recovered via getLogs", async () => {
  const db = new PepDb(":memory:");
  const node = new FakeNode();
  const chain = new FakeChain();
  const scanner = new BscScanner(chain, db, node, { startBlock: 900n, lagBlocks: 15n, chunkBlocks: 200n, network: "main" });
  chain.failGetLogsFrom = 950n;
  await scanner.scan();
  assert.equal(db.getCursor("bsc_cursor"), "949");
  chain.failGetLogsFrom = null;
  // unwrap 0 happened via a smart wallet: not in the normal event stream, only findable by id
  chain.hidden = [unwrapEv(0n, { block: 920n })];
  chain.next = 1n;
  const r = await scanner.scan();
  assert.equal(db.getCursor("bsc_cursor"), "985");
  assert.deepEqual(r.gap, []);
  assert.equal(db.getUnwrap(0)?.status, "queued");
  // a gap that cannot be found is reported
  chain.next = 2n;
  const r2 = await scanner.scan();
  assert.deepEqual(r2.gap, ["1"]);
  assert.equal(db.getKv("unwrap_gap"), "1");
});

test("API: shapes, preview lock, rate limit, address check, CORS", async () => {
  const { relayer, node, chain, db } = setup({ mode: "preview" });
  const api = createApi(relayer, { allowedOrigins: ["https://bridge.bloz.org"], payoutsEnabled: false });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  try {
    chain.supply = 3n * PEP;
    node.balance = 2;
    await relayer.cycle();
    const st = await (await fetch(`${base}/api/pep/status`)).json();
    assert.equal(st.mode, "preview");
    assert.equal(st.depositsEnabled, false);
    assert.equal(st.feeBps, 80);
    assert.equal(st.limits.minDepositUnits, (10n * PEP).toString());
    assert.equal(st.pep.synced, true);
    assert.ok(st.bsc.wPEP && st.halted.active === false);

    const rs = await (await fetch(`${base}/api/pep/reserve`)).json();
    assert.equal(rs.hotUnits, (2n * PEP).toString());
    assert.equal(rs.coldUnits, (7n * PEP).toString());
    assert.equal(rs.reserveUnits, (9n * PEP).toString());
    assert.equal(rs.backed, true);
    assert.equal(rs.surplusUnits, (6n * PEP).toString());

    let res = await fetch(`${base}/api/pep/deposit-address`, { method: "POST", body: JSON.stringify({ evm: USER }), headers: { origin: "https://bridge.bloz.org" } });
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { error: "deposits_disabled" });
    assert.equal(res.headers.get("access-control-allow-origin"), "https://bridge.bloz.org");
    res = await fetch(`${base}/api/pep/deposit-address`, { method: "POST", body: JSON.stringify({ evm: USER }), headers: { origin: "https://evil.example" } });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("access-control-allow-origin"), null);

    let v = await (await fetch(`${base}/api/pep/validate-address?address=${P2PKH}`)).json();
    assert.deepEqual(v, { valid: true, reason: null });
    v = await (await fetch(`${base}/api/pep/validate-address?address=PcTz35ubZVG31DGibMAXRNd8vEM8mu9Cij`)).json();
    assert.equal(v.valid, false);
    assert.match(v.reason, /checksum/);
    v = await (await fetch(`${base}/api/pep/validate-address?address=PcTz35ubZVG31DGlbMAXRNd8vEM8mu9Cii`)).json();
    assert.match(v.reason, /base58/);

    const acc = await (await fetch(`${base}/api/pep/account/${USER}`)).json();
    assert.deepEqual(acc, { depositAddress: null, deposits: [], vouchers: [], unwraps: [] });
    assert.equal((await fetch(`${base}/api/pep/account/0x123`)).status, 404);
    void db;
  } finally {
    api.close();
  }

  // live: address once per EVM address, global hourly limit
  const s = setup();
  const api2 = createApi(s.relayer, { allowedOrigins: [], payoutsEnabled: true });
  await new Promise<void>((r) => api2.listen(0, "127.0.0.1", r));
  const b2 = `http://127.0.0.1:${(api2.address() as AddressInfo).port}`;
  try {
    const post = (evm: string) => fetch(`${b2}/api/pep/deposit-address`, { method: "POST", body: JSON.stringify({ evm }) });
    const a1 = await (await post(USER)).json();
    assert.equal(a1.pepAddress, P2PKH);
    assert.equal(a1.confirmations, 60);
    assert.equal((await (await post(USER.toLowerCase())).json()).pepAddress, P2PKH, "same address again");
    assert.equal((await post("0x0000000000000000000000000000000000000aaa")).status, 200);
    assert.equal((await post("0x0000000000000000000000000000000000000bbb")).status, 200);
    assert.equal((await post("0x0000000000000000000000000000000000000ccc")).status, 429);
    assert.equal((await post("nope")).status, 400);

    s.node.txs = [dep()];
    await s.relayer.cycle();
    const acc = await (await fetch(`${b2}/api/pep/account/${USER}`)).json();
    assert.equal(acc.depositAddress, P2PKH);
    assert.equal(acc.deposits[0].status, "voucher_signed");
    assert.equal(acc.deposits[0].required, 60);
    const vch = acc.vouchers[0];
    assert.equal(vch.amountUnits, (100n * PEP).toString());
    assert.equal(vch.feeUnits, (80_000_000n).toString());
    assert.equal(vch.netUnits, (9_920_000_000n).toString());
    assert.equal(vch.pepTxid, `0x${T1}`);
    assert.equal(vch.claimed, false);
    assert.match(vch.signature, /^0x[0-9a-f]{130}$/);
  } finally {
    api2.close();
  }
});

test("unitsToPep formats 8 decimals", () => {
  assert.equal(unitsToPep(1n), "0.00000001");
  assert.equal(unitsToPep(1_984_000_000n), "19.84000000");
  assert.equal(unitsToPep(0n), "0.00000000");
});
