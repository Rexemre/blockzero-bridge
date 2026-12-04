// Regression tests for the follow-up review of 04.12.2026 (findings N1-N4, N6), one test per finding.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PepDb } from "../src/db.js";
import { PayoutWorker, payoutComment } from "../src/payout.js";
import { Relayer } from "../src/service.js";
import { ipBucket } from "../src/api.js";
import { isValidPepAddress } from "../src/pep-address.js";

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

/** Fake wallet: listtransactions pages from the newest entry backwards (skip 0 = newest), each page oldest-first. */
class Node {
  listed: any[] = [];
  sent: any[] = [];
  balance = 1_000_000;
  calls = 0;
  n = 0;
  txs = new Map<string, any>();
  unspentAll: any[] = [];
  async sendToAddress(address: string, amount: string, comment: string) {
    const txid = (++this.n).toString(16).padStart(64, "0");
    this.sent.push({ address, amount, comment, txid });
    this.listed.push({ txid, category: "send", amount: -(Number(amount) - 0.00226), fee: -0.00226, address, comment, confirmations: 0, time: Math.floor(Date.now() / 1000) });
    return txid;
  }
  async listTransactions(count: number, skip: number) {
    this.calls++;
    const end = this.listed.length - skip;
    if (end <= 0) return [];
    return this.listed.slice(Math.max(0, end - count), end);
  }
  async getBalance() {
    return this.balance;
  }
  async walletPassphrase() {}
  async walletLock() {}
  async validateAddress(a: string) {
    return { isvalid: isValidPepAddress(a) };
  }
  async getTransaction(txid: string) {
    if (this.txs.has(txid)) return this.txs.get(txid);
    // like the real node: a tx in the wallet history is known to gettransaction
    const l = this.listed.find((t: any) => t.txid === txid);
    return l ? { txid, amount: l.amount, confirmations: l.confirmations ?? 0 } : null;
  }
  async listUnspent() {
    return [];
  }
  async listUnspentAll() {
    return this.unspentAll;
  }
}

const cfg = { enabled: true, maxUnits: 1000n * PEP, dailyUnits: 100_000n * PEP, walletPassphrase: "", unlockSeconds: 5, maxNetworkFeeUnits: PEP };
const now = () => Math.floor(Date.now() / 1000);
const ins = (db: PepDb, id: number, amount = 10n * PEP, addr = pepAddr(id + 1), bscBlock = 1) =>
  db.insertUnwrap({ id, evmTx: "0x" + "e".repeat(64), bscBlock, user: "0x" + "1".repeat(40), amountUnits: amount, feeUnits: 0n, pepAddress: addr, status: "queued" });

test("N1: wallet + DB restored together (payout comment lost): a send to the same address and net amount counts as paid", async () => {
  const db = new PepDb(":memory:");
  const node = new Node();
  ins(db, 0, 10n * PEP);
  // rescanned payout of unwrap 0: no comment (wallet metadata lost with the restore), network fee subtracted
  node.listed.push({ txid: "aa".repeat(32), category: "send", amount: -9.99774, address: pepAddr(1), confirmations: 12, time: now() - 3600 });
  await new PayoutWorker(node as any, db, cfg).run();
  assert.equal(node.sent.length, 0, "no second payout");
  assert.equal(db.getUnwrap(0)!.status, "paid");
  assert.equal(db.getUnwrap(0)!.pep_txid, "aa".repeat(32));
  const ev = db.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'matched_by_address_amount'").get() as { n: number };
  assert.equal(ev.n, 1);
});

test("N1: two open unwraps could own the same send -> needs_review, nothing sent", async () => {
  const db = new PepDb(":memory:");
  const node = new Node();
  const addr = pepAddr(7);
  ins(db, 0, 10n * PEP, addr);
  ins(db, 1, 10n * PEP, addr);
  node.listed.push({ txid: "bb".repeat(32), category: "send", amount: -9.99774, address: addr, confirmations: 12, time: now() - 60 });
  await new PayoutWorker(node as any, db, cfg).run();
  assert.equal(node.sent.length, 0);
  assert.equal(db.getUnwrap(0)!.status, "needs_review");
  assert.equal(db.getUnwrap(1)!.status, "needs_review");
});

test("N1: a send already attributed to an earlier unwrap does not swallow a second unwrap of the same amount", async () => {
  const db = new PepDb(":memory:");
  const node = new Node();
  const addr = pepAddr(8);
  ins(db, 0, 10n * PEP, addr);
  const w = new PayoutWorker(node as any, db, cfg);
  await w.run();
  assert.equal(db.getUnwrap(0)!.status, "paid");
  ins(db, 1, 10n * PEP, addr);
  await w.run();
  assert.equal(db.getUnwrap(1)!.status, "paid");
  assert.equal(node.sent.length, 2, "the second unwrap is paid, not matched to the first send");
  assert.notEqual(db.getUnwrap(0)!.pep_txid, db.getUnwrap(1)!.pep_txid);
});

test("N1: restore-guard halts and parks queued/paying rows up to the BSC block, also rows rescanned later", async () => {
  const db = new PepDb(":memory:");
  const node = new Node();
  ins(db, 0, 10n * PEP, pepAddr(1), 100);
  ins(db, 1, 10n * PEP, pepAddr(2), 300);
  const n = db.restoreGuard(200, "restored backup of 03:00");
  assert.equal(n, 1);
  assert.equal(db.haltState().active, true);
  assert.equal(db.getUnwrap(0)!.status, "needs_review");
  assert.equal(db.getUnwrap(1)!.status, "queued", "above the restore point");
  db.unhalt("reconciled");
  ins(db, 2, 10n * PEP, pepAddr(3), 150); // rescanned after the guard, below the restore point
  await new PayoutWorker(node as any, db, cfg).run();
  assert.equal(db.getUnwrap(2)!.status, "needs_review", "rescanned row below the restore point is not paid");
  assert.equal(db.getUnwrap(1)!.status, "paid");
  db.releaseUnwrap(2, "checked: never paid");
  await new PayoutWorker(node as any, db, cfg).run();
  assert.equal(db.getUnwrap(2)!.status, "paid", "released row is paid");
  assert.equal(node.sent.length, 2);
});

test("N2: a conflicted payout (confirmations < 0) is needs_review, not paid; unconfirmed paid rows raise an alert", async () => {
  const db = new PepDb(":memory:");
  const node = new Node();
  ins(db, 0);
  node.listed.push({ txid: "cc".repeat(32), category: "send", amount: -9.99, address: pepAddr(1), comment: payoutComment(0), confirmations: -3, time: now() });
  await new PayoutWorker(node as any, db, cfg).run();
  assert.equal(db.getUnwrap(0)!.status, "needs_review");
  assert.equal(node.sent.length, 0);

  const db2 = new PepDb(":memory:");
  ins(db2, 5);
  db2.setUnwrapStatus(5, "paid", { pepTxid: "dd".repeat(32) });
  db2.db.prepare("UPDATE unwraps SET paid_at = ? WHERE id = 5").run(new Date(Date.now() - 45 * 60_000).toISOString());
  node.txs.set("dd".repeat(32), { txid: "dd".repeat(32), amount: -10, confirmations: 0 });
  const w = new PayoutWorker(node as any, db2, cfg);
  assert.deepEqual(await w.checkPaidConfirmations(), [5]);
  assert.equal(db2.getKv("paid_unconfirmed"), "5");
  node.txs.set("dd".repeat(32), { txid: "dd".repeat(32), amount: -10, confirmations: 3 });
  assert.deepEqual(await w.checkPaidConfirmations(), []);
  assert.equal(db2.getKv("paid_unconfirmed"), "");
});

test("N3: deposits under review are liabilities, the operator buffer is reported, a claimed voucher is not counted twice", async () => {
  const db = new PepDb(":memory:");
  const node = new Node();
  node.balance = 200;
  node.unspentAll = [{ account: "reserve-buffer-1", amount: 100, confirmations: 6 }, { account: "wpep-dep-x", amount: 100, confirmations: 6 }];
  const claimed = new Set(["0x" + "44".repeat(32)]);
  const chain = { totalSupply: async () => 50n * PEP, isClaimed: async (w: string) => claimed.has(w) };
  const r = new Relayer(node as any, db, chain as any, {
    mode: "live", depositsEnabled: true, network: "main", confirmations: 60, minDepositUnits: 10n * PEP, maxClaimUnits: 1000n * PEP, chainId: 56,
    contracts: { wPEP: "0x0000000000000000000000000000000000000001", pepWrapClaim: "0x0000000000000000000000000000000000000002", pepBridge: "0x0000000000000000000000000000000000000003" },
    bsc: { startBlock: 0n, lagBlocks: 15n, chunkBlocks: 50n }, voucherValiditySeconds: 3600, signer: null,
    payout: cfg, coldAddresses: [], newAddressesPerHour: 3, walletPassphrase: "", unlockSeconds: 1,
  } as any);
  const dep = (i: number, status: string, amount: bigint, wrap = "0x" + i.toString(16).padStart(2, "0").repeat(32)) =>
    db.insertDeposit({ txid: i.toString(16).padStart(2, "0").repeat(32), vout: 0, pep_address: pepAddr(90 + i), evm_address: "0x" + "2".repeat(40), amount_units: amount.toString(), confirmations: 60, status: status as any, wrap_id: wrap });
  dep(0x11, "orphan", 7n * PEP);
  dep(0x12, "over_cap", 20n * PEP);
  dep(0x13, "below_min", 1n * PEP);
  dep(0x44, "voucher_signed", 30n * PEP); // already claimed on BSC: part of the 50 supply
  dep(0x45, "voucher_signed", 5n * PEP);
  const res = await r.reserve();
  assert.equal(res.reviewDepositUnits, 28n * PEP);
  assert.equal(res.openVoucherUnits, 5n * PEP, "the claimed voucher is not counted again");
  assert.equal(res.liabilitiesUnits, (50n + 5n + 28n) * PEP);
  assert.equal(res.bufferUnits, 100n * PEP);
});

test("N4: the wallet index is incremental: a large history is read once, later cycles read one page", async () => {
  const db = new PepDb(":memory:");
  const node = new Node();
  for (let i = 0; i < 5000; i++) node.listed.push({ txid: (i + 1e6).toString(16).padStart(64, "0"), category: "receive", amount: 10, address: pepAddr(500 + (i % 50)), confirmations: 100, time: now() - 9000 });
  const w = new PayoutWorker(node as any, db, cfg);
  ins(db, 0);
  await w.run();
  const first = node.calls;
  assert.ok(first >= 10, `first pass reads the whole history (${first} calls)`);
  assert.equal(db.getUnwrap(0)!.status, "paid");
  for (let i = 1; i <= 5; i++) {
    ins(db, i);
    const before = node.calls;
    await w.run();
    assert.ok(node.calls - before <= 2, `cycle ${i}: ${node.calls - before} listtransactions calls`);
    assert.equal(db.getUnwrap(i)!.status, "paid");
  }
  // a payout made by an earlier process (comment in the wallet, row back in queued) is still found incrementally
  ins(db, 99);
  node.listed.push({ txid: "ef".repeat(32), category: "send", amount: -9.99, address: pepAddr(100), comment: payoutComment(99), confirmations: 1, time: now() });
  await w.run();
  assert.equal(db.getUnwrap(99)!.pep_txid, "ef".repeat(32));
  assert.equal(node.sent.length, 6);
  // restore-guard forces a full re-index
  db.restoreGuard(1, "test");
  db.unhalt("ok");
  const before = node.calls;
  await w.refreshIndex();
  assert.ok(node.calls - before >= 10, "full pass after restore-guard");
});

test("N6: IPv6 clients are rate-limited per /64, IPv4 per address", () => {
  assert.equal(ipBucket("2001:db8:1:2:aaaa::1"), "2001:db8:1:2::/64");
  assert.equal(ipBucket("2001:db8:1:2:ffff:ffff:ffff:ffff"), "2001:db8:1:2::/64");
  assert.equal(ipBucket("2001:0db8:0001:0002::5"), "2001:db8:1:2::/64");
  assert.equal(ipBucket("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(ipBucket("::1"), "0:0:0:0::/64");
  assert.equal(ipBucket("203.0.113.9"), "203.0.113.9");
});
