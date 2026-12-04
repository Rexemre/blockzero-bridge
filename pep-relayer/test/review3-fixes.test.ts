/**
 * Fixes of the third independent review (docs: jarvis state/tmp/wpep-audit3.md, findings A3-A20).
 * Own small fakes: a Pepecoin node whose wallet behaves like the 1.14 RPC, and a BSC chain whose supply follows the
 * event stream (supply at a block = claims - unwraps up to that block).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { PepDb } from "../src/db.js";
import { isValidPepAddress } from "../src/pep-address.js";
import { HttpPepRpc, RawNumber, parseJsonLossless, pepToUnits, rpcBody, type ListTx, type PepRpc, type SinceBlockTx, type WalletTx } from "../src/pep-rpc.js";
import { BscScanner, ROLES, type BridgeEvent, type BscChain, type ChainLimits, type PauseTarget } from "../src/bsc.js";
import { PayoutWorker } from "../src/payout.js";
import { Relayer, startChecks, type RelayerOptions } from "../src/service.js";
import { createApi } from "../src/api.js";
import { wrapIdFor } from "../src/voucher.js";
import { parseTiers, requiredConfirmations } from "../src/watcher.js";

const PEP = 100_000_000n;
const USER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const ATTACKER = "0x00000000000000000000000000000000000000aa";
const SIGNER = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const CLAIM = "0x5FbDB2315678afecb367f032d93F642f64180aa3" as const;
const WPEP = "0x0000000000000000000000000000000000000001" as const;
const BRIDGE = "0x0000000000000000000000000000000000000003" as const;
const ADMIN = "0x05099631d705210ab9b62fd696111a27446e1117";
const T1 = "a1".repeat(32);

function pepAddr(n: number): string {
  const sha = (b: Buffer) => createHash("sha256").update(b).digest();
  const payload = Buffer.concat([Buffer.from([56]), Buffer.alloc(16), Buffer.from(n.toString(16).padStart(8, "0"), "hex")]);
  let x = BigInt("0x" + Buffer.concat([payload, sha(sha(payload)).subarray(0, 4)]).toString("hex"));
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let out = "";
  while (x > 0n) { out = A[Number(x % 58n)] + out; x /= 58n; }
  return out;
}
const DEP_ADDR = pepAddr(1);
const OUT_ADDR = pepAddr(2);

class Node implements PepRpc {
  txs: SinceBlockTx[] = [];
  walletTxs = new Map<string, WalletTx>();
  listed: ListTx[] = [];
  sent: { address: string; amount: string; txid: string }[] = [];
  balance = 0;
  cold = 0;
  utxos: { txid?: string; vout?: number; address?: string; account?: string; amount: number | string; confirmations: number; spendable?: boolean }[] = [];
  locks: string[] = [];
  fee = "-0.00226000";
  failBalance = false;
  async getBlockchainInfo() { return { chain: "main", blocks: 100, headers: 100, verificationprogress: 1, bestblockhash: "h" }; }
  async getBlockHash() { return "h"; }
  async getNewAddress() { return DEP_ADDR; }
  async validateAddress(a: string) { return { isvalid: isValidPepAddress(a) }; }
  async listSinceBlock() { return { transactions: this.txs, lastblock: "b1" }; }
  async getConnectionCount() { return 8; }
  async getTransaction(txid: string) {
    if (this.walletTxs.has(txid)) return this.walletTxs.get(txid)!;
    const outs = this.txs.filter((t) => t.txid === txid);
    if (outs.length) return { txid, amount: outs[0].amount, confirmations: outs[0].confirmations, details: outs.map((t) => ({ address: t.address, category: t.category, amount: t.amount, vout: t.vout })) };
    const s = this.sent.find((x) => x.txid === txid);
    return s ? { txid, amount: "-" + s.amount, fee: this.fee, confirmations: 0 } : null;
  }
  async sendToAddress(address: string, amount: string, comment: string) {
    const txid = (this.sent.length + 1).toString(16).padStart(64, "0");
    this.sent.push({ address, amount, txid });
    this.listed.push({ txid, category: "send", amount: "-" + amount, address, comment });
    return txid;
  }
  async listTransactions() { return this.listed; }
  async getBalance() {
    if (this.failBalance) throw new Error("node down");
    return this.balance + this.txs.filter((t) => t.category === "receive" && t.confirmations >= 1).reduce((x, t) => x + Number(t.amount), 0);
  }
  async getWalletInfo() { return { balance: this.balance }; }
  async walletPassphrase() {}
  async walletLock() {}
  async keypoolRefill() {}
  async importAddress() {}
  async listUnspent() { return this.cold ? [{ address: pepAddr(9), amount: this.cold, spendable: false, confirmations: 10 }] : []; }
  async listUnspentAll() { return this.utxos; }
  async lockUnspent(unlock: boolean, outs: { txid: string; vout: number }[]) {
    for (const o of outs) this.locks.push(`${unlock ? "unlock" : "lock"} ${o.txid.slice(0, 4)}:${o.vout}`);
    return true;
  }
}

class Chain implements BscChain {
  head = 1000n;
  fin: bigint | null = null;
  pending: BridgeEvent[] = [];
  supplyExtra = 0n; // unbacked mint the DB cannot explain
  supply = 0n;
  lim: Partial<ChainLimits> = {};
  paused: PauseTarget[] = [];
  ps: Awaited<ReturnType<NonNullable<BscChain["pauserStatus"]>>> = { address: "0xpauser", claimRole: true, bridgeRole: true, wpepRole: true, bnbWei: 10n ** 16n };
  async tip() { return this.head; }
  async finalized() { return this.fin; }
  /** B1: getLogs down -> block-scan mode, events of `hidden` txs (smart wallets) invisible there */
  getLogsDown = false;
  hidden = new Set<string>();
  async events(from: bigint, to: bigint) {
    const evs = this.pending.filter((e) => e.block >= from && e.block <= to);
    if (!this.getLogsDown) return { events: evs, scanEnd: to };
    return { events: evs.filter((e) => !("txHash" in e) || !this.hidden.has(e.txHash)), scanEnd: to, blockScan: true };
  }
  async logsOnly(from: bigint, to: bigint) {
    if (this.getLogsDown) throw new Error("no getLogs endpoint");
    return this.pending.filter((e) => e.block >= from && e.block <= to);
  }
  async unwrapLogs() { return []; }
  async isClaimed() { return false; }
  async nextUnwrapId() { return BigInt(this.pending.filter((e) => e.kind === "unwrap").length); }
  async totalSupply(block?: bigint) {
    if (block === undefined) return this.supply;
    let s = this.supplyExtra;
    for (const e of this.pending) if (e.block <= block) s += e.kind === "claimed" ? e.amount : e.kind === "unwrap" ? -e.amount : 0n;
    return s;
  }
  async limits(): Promise<ChainLimits> {
    return {
      feeBps: 80, maxClaimUnits: 10n ** 30n, dailyMintCapUnits: 10n ** 30n, minUnwrapUnits: 10n * PEP, claimPaused: this.paused.includes("claim"), bridgePaused: false,
      bridgeFeeBps: 80, claimFeeRecipient: ADMIN, bridgeFeeRecipient: ADMIN, claimSigner: SIGNER.address, wpepPaused: this.paused.includes("wpep"), ...this.lim,
    };
  }
  async pauseClaim() { return this.pause("claim") as Promise<Hex>; }
  async pause(t: PauseTarget) { this.paused.push(t); return `0xpause${t}` as Hex; }
  async pauserStatus() { return this.ps; }
}

function options(o: Partial<RelayerOptions> = {}): RelayerOptions {
  return {
    mode: "live", depositsEnabled: true, network: "main", confirmations: 60, tiers: parseTiers("100000:60,1000000:120,10000000:360,*:720"),
    minDepositUnits: 10n * PEP, maxClaimUnits: (1n << 128n) - 1n, chainId: 56,
    contracts: { wPEP: WPEP, pepWrapClaim: CLAIM, pepBridge: BRIDGE },
    bsc: { startBlock: 900n, lagBlocks: 15n, chunkBlocks: 500n }, voucherValiditySeconds: 72 * 3600, signer: SIGNER,
    payout: { enabled: true, maxUnits: (1n << 128n) - 1n, dailyUnits: (1n << 128n) - 1n, walletPassphrase: "", unlockSeconds: 5, maxNetworkFeeUnits: PEP },
    coldAddresses: [pepAddr(9)], newAddressesPerHour: 10, walletPassphrase: "", unlockSeconds: 5,
    expected: { feeBps: 80, feeRecipient: ADMIN, admins: [ADMIN], maxClaimUnits: null, dailyCapUnits: null },
    ...o,
  };
}

function setup(o: Partial<RelayerOptions> = {}) {
  const db = new PepDb(":memory:");
  const node = new Node();
  const chain = new Chain();
  const relayer = new Relayer(node, db, chain, options(o));
  return { db, node, chain, relayer };
}
const dep = (o: Partial<SinceBlockTx> = {}): SinceBlockTx => ({ category: "receive", address: DEP_ADDR, amount: "100.00000000", vout: 0, confirmations: 61, txid: T1, ...o });
const claimEv = (o: Partial<Extract<BridgeEvent, { kind: "claimed" }>> = {}): BridgeEvent => ({
  kind: "claimed", wrapId: wrapIdFor(T1, 0), to: USER, amount: 100n * PEP, fee: 80_000_000n, txHash: `0x${"ee".repeat(32)}`, block: 1050n, ...o,
});
const unwrapEv = (id: bigint, o: Partial<Extract<BridgeEvent, { kind: "unwrap" }>> = {}): BridgeEvent => ({
  kind: "unwrap", id, user: USER, amount: 20n * PEP, fee: 16_000_000n, pepAddress: OUT_ADDR, txHash: `0x${"cd".repeat(32)}`, block: 920n, ...o,
});

/** deposit -> voucher -> claimed, all consistent */
async function claimedDeposit() {
  const s = setup();
  await s.relayer.depositAddress(USER);
  s.node.txs = [dep()];
  await s.relayer.cycle();
  assert.equal(s.db.getDeposit(T1, 0)?.status, "voucher_signed");
  s.chain.head = 1100n; // claims below land at block 1050, above the first cycle's cursor (985)
  return s;
}

// ---- A5: lossless amounts ----

test("A5: lossless JSON keeps 1 000 000 000.12345678 PEP exact, strings untouched, safe ints stay numbers", () => {
  const v = parseJsonLossless('{"result":{"amount":1000000000.12345678,"fee":-0.00226,"confirmations":61,"label":"x: 1.5","big":123456789012345678901},"error":null}') as any;
  assert.equal(v.result.amount, "1000000000.12345678");
  assert.equal(pepToUnits(v.result.amount), 100_000_000_012_345_678n);
  assert.equal(v.result.fee, "-0.00226");
  assert.equal(v.result.confirmations, 61);
  assert.equal(v.result.label, "x: 1.5");
  assert.equal(v.result.big, "123456789012345678901");
  assert.throws(() => pepToUnits("-1.0"));
  assert.throws(() => pepToUnits("1.123456789"));
  const body = rpcBody(1, "sendtoaddress", ["P", new RawNumber("1000000000.12345678"), "c", "", true]);
  assert.match(body, /"params":\["P",1000000000\.12345678,"c","",true\]/);
});

test("A5: HttpPepRpc reads a 1e9 PEP balance exactly and sends the amount as an exact literal", async () => {
  let lastBody = "";
  const srv = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      lastBody = b;
      const m = JSON.parse(b).method;
      res.end(m === "getbalance" ? '{"result":1000000000.12345678,"error":null,"id":1}' : '{"result":"' + "ab".repeat(32) + '","error":null,"id":2}');
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const rpc = new HttpPepRpc(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`, "u", "p");
    assert.equal(pepToUnits(await rpc.getBalance(1)), 100_000_000_012_345_678n);
    await rpc.sendToAddress(OUT_ADDR, "1000000000.12345678", "c");
    assert.match(lastBody, /1000000000\.12345678,"c"/);
    await assert.rejects(() => rpc.sendToAddress(OUT_ADDR, "1.5", "c"), /8-decimal/);
  } finally {
    srv.close();
  }
});

// ---- A3: claim must match the voucher ----

test("A3: WrapClaimed with a larger amount for a known wrapId halts and pauses claim, bridge and wPEP", async () => {
  const { db, chain, relayer } = await claimedDeposit();
  chain.pending = [claimEv({ amount: 1_000_000n * PEP })];
  await relayer.cycle();
  assert.match(db.haltState().reason ?? "", /does not match the voucher/);
  assert.deepEqual(chain.paused.sort(), ["bridge", "claim", "wpep"]);
});

test("A3: WrapClaimed to another address or for a deposit without voucher halts", async () => {
  const a = await claimedDeposit();
  a.chain.pending = [claimEv({ to: ATTACKER })];
  await a.relayer.cycle();
  assert.match(a.db.haltState().reason ?? "", /does not match/);

  const b = setup();
  await b.relayer.depositAddress(USER);
  b.node.txs = [dep({ confirmations: 5 })]; // seen only, no voucher yet
  await b.relayer.cycle();
  b.chain.head = 1100n;
  b.chain.pending = [claimEv()];
  await b.relayer.cycle();
  assert.match(b.db.haltState().reason ?? "", /status seen/);
});

test("A3: a correct claim passes and is recorded for the supply invariant", async () => {
  const { db, chain, relayer } = await claimedDeposit();
  chain.pending = [claimEv()];
  await relayer.cycle();
  assert.equal(db.haltState().active, false);
  assert.equal(db.getDeposit(T1, 0)?.status, "claimed");
  assert.equal(db.explainedSupplyAt(2000n), 100n * PEP);
});

// ---- A4: invariants + automatic pause ----

test("A4: unexplained supply at the cursor (unbacked mint) halts and pauses incl. wPEP", async () => {
  const { db, chain, relayer } = setup();
  chain.supplyExtra = 5n * PEP;
  await relayer.cycle();
  assert.match(db.haltState().reason ?? "", /supply invariant broken/);
  assert.ok(chain.paused.includes("wpep"));
  assert.ok(chain.paused.includes("claim"));
});

test("A4: less supply than recorded (missed burn) halts without pausing wPEP", async () => {
  const { db, chain, relayer } = setup();
  chain.supplyExtra = -3n;
  await relayer.cycle();
  assert.match(db.haltState().reason ?? "", /supply invariant broken/);
  assert.ok(!chain.paused.includes("wpep"));
});

test("A4: reserve below liabilities blocks payouts at once and halts + pauses after the second measurement", async () => {
  const { db, node, chain, relayer } = setup();
  node.balance = 5; // owes 20 PEP for unwrap 0
  chain.pending = [unwrapEv(0n)];
  await relayer.cycle();
  assert.equal(node.sent.length, 0);
  assert.equal(db.getUnwrap(0)?.status, "queued");
  assert.equal(db.haltState().active, false, "one measurement: block only");
  await relayer.cycle();
  assert.equal(db.haltState().active, false, "B2: a short dip (sweep in flight) only blocks");
  assert.equal(node.sent.length, 0);
  db.setKv("undercover_since", new Date(Date.now() - 16 * 60_000).toISOString());
  await relayer.cycle();
  assert.match(db.haltState().reason ?? "", /below liabilities/);
  assert.deepEqual(chain.paused.sort(), ["bridge", "claim"]);
  assert.equal(node.sent.length, 0);
});

test("B2: a sweep in flight (shortfall < 15 min that recovers) never halts or pauses", async () => {
  const { db, node, chain, relayer } = setup();
  node.balance = 5;
  chain.pending = [unwrapEv(0n)];
  for (let i = 0; i < 4; i++) await relayer.cycle();
  assert.equal(db.haltState().active, false);
  assert.equal(chain.paused.length, 0);
  node.balance = 100; // cold output confirmed / refill arrived
  await relayer.cycle();
  assert.equal(db.getKv("undercover_since") || "", "");
  assert.equal(db.haltState().active, false);
  assert.equal(chain.paused.length, 0);
});

test("A4: reserve unreadable -> no voucher, no payout, no halt", async () => {
  const { db, node, chain, relayer } = setup();
  await relayer.depositAddress(USER);
  node.txs = [dep()];
  node.failBalance = true;
  chain.pending = [unwrapEv(0n)];
  await relayer.cycle();
  assert.equal(db.getDeposit(T1, 0)?.status, "confirmed");
  assert.equal(node.sent.length, 0);
  assert.equal(db.haltState().active, false);
  assert.ok(db.getKv("reserve_unreadable"));
});

test("A4: payout preflight runs before every single send", async () => {
  const { node, db } = setup();
  let calls = 0;
  for (const id of [0, 1]) db.insertUnwrap({ id, evmTx: "0x1", bscBlock: 1, user: USER, amountUnits: 10n * PEP, feeUnits: 0n, pepAddress: OUT_ADDR, status: "queued" });
  node.balance = 100;
  const w = new PayoutWorker(node, db, { enabled: true, maxUnits: 10n ** 20n, dailyUnits: 10n ** 20n, walletPassphrase: "", unlockSeconds: 5, preflight: async () => (++calls === 2 ? "stop now" : null) });
  await w.run();
  assert.equal(calls, 2);
  assert.equal(node.sent.length, 1);
  assert.equal(db.getKv("payout_blocked"), "stop now");
});

// ---- A6 / A12 / A20: start checks ----

test("A6/A12/A20: start checks refuse live without pauser role/BNB, a foreign deployment and a new DB next to a used wallet", async () => {
  const dpl = { chainId: 56, wPEP: WPEP, pepWrapClaim: CLAIM, pepBridge: BRIDGE };
  const p = (o = {}) => ({ mode: "live" as const, initDb: false, pauserMinWei: 10n ** 15n, deployment: dpl, ...o });
  let s = setup();
  s.chain.ps = { ...s.chain.ps!, claimRole: false };
  await assert.rejects(() => startChecks(s.relayer, p()), /no PAUSER_ROLE/);
  s = setup();
  s.chain.ps = { ...s.chain.ps!, bnbWei: 10n ** 14n };
  await assert.rejects(() => startChecks(s.relayer, p()), /BNB/);
  s = setup();
  (s.chain as any).pauserStatus = async () => null;
  await assert.rejects(() => startChecks(s.relayer, p()), /PEP_PAUSER_KEY is missing/);
  s = setup();
  assert.ok(await startChecks(s.relayer, p()));
  await assert.rejects(() => startChecks(s.relayer, p({ deployment: { ...dpl, pepBridge: "0x0000000000000000000000000000000000000009" } })), /another deployment/);
  // A20
  s = setup();
  s.node.listed = [{ txid: "11".repeat(32), category: "send", amount: "-1.0" }];
  await assert.rejects(() => startChecks(s.relayer, p()), /DB is new/);
  assert.ok(await startChecks(s.relayer, p({ initDb: true })));
  assert.ok(await startChecks(s.relayer, p()), "once initialized it starts normally");
  // preview needs no pauser
  s = setup({ mode: "preview" });
  (s.chain as any).pauserStatus = async () => null;
  assert.equal(await startChecks(s.relayer, p({ mode: "preview" })), null);
});

// ---- A7: governance watch ----

test("A7: fee, fee recipient, signer or a raised limit ceiling change -> halt + pause", async () => {
  for (const lim of [{ feeBps: 9000 }, { bridgeFeeRecipient: ATTACKER }, { claimSigner: ATTACKER }]) {
    const { db, chain, relayer } = setup();
    chain.lim = lim;
    await relayer.cycle();
    assert.match(db.haltState().reason ?? "", /governance/, JSON.stringify(lim));
    assert.ok(chain.paused.includes("claim"));
  }
  const s = setup({ expected: { feeBps: 80, feeRecipient: ADMIN, admins: [ADMIN], maxClaimUnits: 10n ** 30n, dailyCapUnits: null } });
  await s.relayer.cycle();
  assert.equal(s.db.haltState().active, false);
  s.chain.lim = { maxClaimUnits: 10n ** 31n };
  await s.relayer.cycle();
  assert.match(s.db.haltState().reason ?? "", /maxClaimAmount/);
});

test("A7: RoleGranted MINTER to anyone but PepWrapClaim halts + pauses wPEP; PAUSER grants are only audited", async () => {
  const role = (r: Hex, account: string, block = 950n): BridgeEvent => ({ kind: "role", contract: WPEP, role: r, account, granted: true, txHash: `0x${"77".repeat(32)}`, block });
  let s = setup();
  s.chain.pending = [role(ROLES.PAUSER, "0x00000000000000000000000000000000000000bb"), role(ROLES.MINTER, CLAIM)];
  await s.relayer.cycle();
  assert.equal(s.db.haltState().active, false);
  s = setup();
  s.chain.pending = [role(ROLES.MINTER, ATTACKER)];
  await s.relayer.cycle();
  assert.match(s.db.haltState().reason ?? "", /MINTER_ROLE granted/);
  assert.ok(s.chain.paused.includes("wpep"));
  s = setup();
  s.chain.pending = [role(ROLES.DEFAULT_ADMIN, ATTACKER)];
  await s.relayer.cycle();
  assert.match(s.db.haltState().reason ?? "", /DEFAULT_ADMIN granted/);
});

// ---- A8: confirmations by amount ----

test("A8: tiers parse/validate and a 500 000 PEP deposit needs 120 confirmations", async () => {
  const t = parseTiers("100000:60,1000000:120,10000000:360,*:720");
  assert.equal(requiredConfirmations(99_999n * PEP, 60, t), 60);
  assert.equal(requiredConfirmations(100_000n * PEP, 60, t), 120);
  assert.equal(requiredConfirmations(50_000_000n * PEP, 60, t), 720);
  assert.throws(() => parseTiers("100:60,50:120"));
  assert.throws(() => parseTiers("100:120,1000:60"));
  const { db, node, relayer } = setup();
  await relayer.depositAddress(USER);
  node.balance = 0;
  node.txs = [dep({ amount: "500000.00000000", confirmations: 61 })];
  await relayer.cycle();
  assert.equal(db.getDeposit(T1, 0)?.status, "seen");
  node.txs = [dep({ amount: "500000.00000000", confirmations: 120 })];
  await relayer.cycle();
  assert.equal(db.getDeposit(T1, 0)?.status, "voucher_signed");
});

// ---- A9: step status ----

test("A9: every step records ok/since/lastOk/error", async () => {
  const { db, node, relayer } = setup();
  node.listSinceBlock = async () => { throw new Error("node gone"); };
  await relayer.cycle();
  const st = db.steps();
  assert.equal(st.watcher.ok, false);
  assert.match(st.watcher.error ?? "", /node gone/);
  assert.equal(st.bsc.ok, true);
  assert.equal(st.vouchers.ok, false, "no vouchers when the watcher failed (A13)");
});

// ---- A10: finalized ----

test("A10: the scan never passes the finalized block", async () => {
  const db = new PepDb(":memory:");
  const chain = new Chain();
  chain.fin = 970n;
  const sc = new BscScanner(chain, db, new Node(), { startBlock: 900n, lagBlocks: 15n, chunkBlocks: 500n, network: "main" });
  await sc.scan();
  assert.equal(db.getCursor("bsc_cursor"), "970");
  chain.fin = null; // tag unsupported: tip - lag
  await sc.scan();
  assert.equal(db.getCursor("bsc_cursor"), "985");
});

// ---- A11: atomic paying + lease ----

test("A11: queued -> paying only once; a second serve cannot take the lease while the first is alive", () => {
  const db = new PepDb(":memory:");
  db.insertUnwrap({ id: 0, evmTx: "0x1", bscBlock: 1, user: USER, amountUnits: PEP, feeUnits: 0n, pepAddress: OUT_ADDR, status: "queued" });
  assert.equal(db.takeForPaying(0), true);
  assert.equal(db.takeForPaying(0), false);
  const t = 1_000_000;
  assert.deepEqual(db.acquireLease("a", 90_000, t), { ok: true });
  const r = db.acquireLease("b", 90_000, t + 1000);
  assert.equal(r.ok, false);
  assert.equal(db.renewLease("a", t + 2000), true);
  assert.deepEqual(db.acquireLease("b", 90_000, t + 200_000), { ok: true }, "stale lease is taken over");
  assert.equal(db.renewLease("a", t + 201_000), false, "old holder notices and stops");
});

// ---- A13: fresh node check before signing ----

test("A13: no voucher when the wallet tx pays another amount/address or a conflict is confirmed", async () => {
  const s = setup();
  await s.relayer.depositAddress(USER);
  s.node.txs = [dep()];
  s.node.walletTxs.set(T1, { txid: T1, amount: "1.0", confirmations: 61, details: [{ address: DEP_ADDR, category: "receive", amount: "1.00000000", vout: 0 }] });
  await s.relayer.cycle();
  assert.equal(s.db.getDeposit(T1, 0)?.status, "confirmed");
  assert.match(s.db.getKv(`voucher_blocked:${T1}:0`) ?? "", /amount/);

  const c = setup();
  await c.relayer.depositAddress(USER);
  c.node.txs = [dep()];
  c.node.walletTxs.set(T1, { txid: T1, amount: "100", confirmations: 61, walletconflicts: ["ff".repeat(32)], details: [{ address: DEP_ADDR, category: "receive", amount: "100.00000000", vout: 0 }] });
  c.node.walletTxs.set("ff".repeat(32), { txid: "ff".repeat(32), amount: "100", confirmations: 3 });
  await c.relayer.cycle();
  assert.equal(c.db.getDeposit(T1, 0)?.status, "confirmed");
});

// ---- A14: unsettled deposits ----

test("A14: a seen deposit is neither reserve nor liability and its UTXO is locked during a payout", async () => {
  const { db, node, chain, relayer } = setup();
  await relayer.depositAddress(USER);
  node.balance = 50;
  node.txs = [dep({ confirmations: 5 })]; // counted by getbalance(1), not final
  node.utxos = [{ txid: T1, vout: 0, address: DEP_ADDR, amount: "100.00000000", confirmations: 5, spendable: true }];
  await relayer.watcher.poll();
  const r = await relayer.reserve();
  assert.equal(r.hotUnits, 50n * PEP);
  assert.equal(r.unsettledUnits, 100n * PEP);
  chain.pending = [unwrapEv(0n)];
  await relayer.cycle();
  assert.equal(db.getUnwrap(0)?.status, "paid");
  assert.deepEqual(node.locks, [`lock ${T1.slice(0, 4)}:0`, `unlock ${T1.slice(0, 4)}:0`]);
});

// ---- A17: vouchers only while claimable ----

test("A17: the API hands out a signature only for voucher_signed deposits and not while halted", async () => {
  const { db, relayer } = await claimedDeposit();
  const api = createApi(relayer, { allowedOrigins: [], payoutsEnabled: true });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(api.address() as AddressInfo).port}/api/pep/account/${USER}`;
  try {
    let v = (await (await fetch(url)).json()).vouchers[0];
    assert.equal(v.claimable, true);
    assert.match(v.signature, /^0x/);
    db.halt("test");
    v = (await (await fetch(url)).json()).vouchers[0];
    assert.equal(v.claimable, false);
    assert.equal(v.signature, null);
    assert.equal(v.reason, "halted");
    const st = await (await fetch(url.replace(/account\/.*/, "status"))).json();
    assert.ok(st.steps.watcher && st.invariant);
  } finally {
    api.close();
  }
});

// ---- A18 / A19 ----

test("A18: a wallet send found by comment but conflicted now (fresh gettransaction) goes to needs_review", async () => {
  const { db, node } = setup();
  db.insertUnwrap({ id: 0, evmTx: "0x1", bscBlock: 1, user: USER, amountUnits: 20n * PEP, feeUnits: 0n, pepAddress: OUT_ADDR, status: "queued" });
  node.listed = [{ txid: "99".repeat(32), category: "send", amount: "-20.0", address: OUT_ADDR, comment: "wpep-unwrap-0", confirmations: 3 }];
  node.walletTxs.set("99".repeat(32), { txid: "99".repeat(32), amount: "-20", confirmations: -4 });
  node.balance = 100;
  await new PayoutWorker(node, db, { enabled: true, maxUnits: 10n ** 20n, dailyUnits: 10n ** 20n, walletPassphrase: "", unlockSeconds: 5 }).run();
  assert.equal(db.getUnwrap(0)?.status, "needs_review");
  assert.equal(node.sent.length, 0);
});

test("A19: the network fee of every payout is audited, a too high one raises payout_fee_high", async () => {
  const { db, node } = setup();
  db.insertUnwrap({ id: 0, evmTx: "0x1", bscBlock: 1, user: USER, amountUnits: 20n * PEP, feeUnits: 0n, pepAddress: OUT_ADDR, status: "queued" });
  node.balance = 100;
  node.fee = "-2.50000000";
  await new PayoutWorker(node, db, { enabled: true, maxUnits: 10n ** 20n, dailyUnits: 10n ** 20n, walletPassphrase: "", unlockSeconds: 5, maxNetworkFeeUnits: PEP }).run();
  assert.equal(db.getUnwrap(0)?.status, "paid");
  assert.match(db.getKv("payout_fee_high") ?? "", /fee 250000000/);
});


test("B1: smart-wallet unwrap invisible to the block scan: no halt/pause, getLogs backfill heals it", async () => {
  const { db, node, chain, relayer } = setup();
  node.balance = 500;
  const ev = unwrapEv(0n);
  chain.pending = [ev];
  chain.getLogsDown = true;
  chain.hidden.add((ev as { txHash: string }).txHash);
  await relayer.cycle();
  assert.equal(db.haltState().active, false, "mismatch while block-scanned ranges are pending must not halt");
  assert.equal(chain.paused.length, 0);
  assert.equal(node.sent.length, 0);
  assert.ok(relayer.scanner.gaps().length > 0);
  chain.getLogsDown = false;
  await relayer.cycle();
  assert.equal(relayer.scanner.gaps().length, 0);
  assert.ok(db.getUnwrap(0), "backfill stored the unwrap");
  assert.equal(db.haltState().active, false);
  assert.equal(chain.paused.length, 0);
});

test("B3: WrapClaimed for an unknown wrapId also pauses wPEP transfers", async () => {
  const { db, chain, relayer } = setup();
  chain.pending = [{ kind: "claimed", wrapId: `0x${"99".repeat(32)}`, to: USER, amount: 5n * PEP, fee: 0n, txHash: `0x${"ee".repeat(32)}`, block: 901n }];
  await relayer.cycle();
  assert.match(db.haltState().reason ?? "", /unknown wrapId/);
  assert.ok(chain.paused.includes("wpep"));
});
