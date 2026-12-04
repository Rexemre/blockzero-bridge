import { test } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import { recoverTypedDataAddress } from "viem";
import { isValidPepAddress, decodeBase58Check25 } from "../src/pep-address.js";
import { wrapIdFor, signVoucher, CLAIM_TYPES, claimDomain } from "../src/voucher.js";
import { pepToUnits, type PepRpc, type SinceBlockTx } from "../src/pep-rpc.js";
import { PepDb } from "../src/db.js";
import { DepositWatcher, VoucherIssuer } from "../src/watcher.js";

// Same vectors as test/pep/wpep.test.ts (contract side)
const ADDR = {
  p2pkh: "PcTz35ubZVG31DGibMAXRNd8vEM8mu9Cii",
  p2sh: "9vyUZPmoRMWFCUXmm5qgw7NPX5b4aiRABc",
  testnet: "nYjNAGu22mfycvDezG9h4X8ynz2uKaoYPb",
  bitcoin: "15YCu1DToPJyCwTsDrWgGMP5fyvJw9N3VF",
  dogecoin: "D9gJSGA76oDFjweTxSWEp7YgZ7ecJZhGeU",
};
const VECTOR_WRAP_ID = "0xef8c84a9ad8ecdda9e031ceac2191d129ce83252ce1048241aac92312f3378dd";
const PEP = 100_000_000n;
const SIGNER = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const CLAIM = "0x5FbDB2315678afecb367f032d93F642f64180aa3" as const;

test("address validation matches the on-chain rule", () => {
  assert.equal(isValidPepAddress(ADDR.p2pkh), true);
  assert.equal(isValidPepAddress(ADDR.p2sh), true);
  assert.equal(isValidPepAddress(ADDR.testnet), false);
  assert.equal(isValidPepAddress(ADDR.testnet, "test"), true);
  for (const bad of [ADDR.bitcoin, ADDR.dogecoin, "", ADDR.p2pkh.slice(0, -1) + "j", ADDR.p2pkh.replace("Cii", "C11"),
    ADDR.p2pkh.replace("c", "l"), ADDR.p2pkh + "1", ADDR.p2pkh.slice(0, 20), "1PYZwHhaL8w15Wc9dmjWjcVjhD4roNXzhCJ", "1" + ADDR.p2pkh]) {
    assert.equal(isValidPepAddress(bad), false, bad);
  }
  assert.equal(decodeBase58Check25(ADDR.p2pkh)?.version, 56);
});

test("wrapId vector equals the contract", () => {
  assert.equal(wrapIdFor("11".repeat(32), 1), VECTOR_WRAP_ID);
  assert.throws(() => wrapIdFor("xyz", 0));
});

test("voucher signature recovers to the signer", async () => {
  const v = await signVoucher(SIGNER, { chainId: 97, claimContract: CLAIM, to: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", amount: 5n * PEP, txid: "ab".repeat(32), vout: 0, deadline: 2_000_000_000n });
  const rec = await recoverTypedDataAddress({ domain: claimDomain(97, CLAIM), types: CLAIM_TYPES, primaryType: "Claim", message: { to: v.to, amount: v.amount, wrapId: v.wrapId, deadline: v.deadline }, signature: v.signature });
  assert.equal(rec, SIGNER.address);
});

test("pepToUnits has no float drift", () => {
  assert.equal(pepToUnits(0.1 + 0.2), 30_000_000n);
  assert.equal(pepToUnits(12345.67891234), 1_234_567_891_234n);
  assert.equal(pepToUnits(1e-8), 1n);
  assert.throws(() => pepToUnits(-1));
  assert.throws(() => pepToUnits(1e9));
});

class FakeRpc implements Partial<PepRpc> {
  txs: SinceBlockTx[] = [];
  lastblock = "b1";
  calls: (string | null)[] = [];
  async listSinceBlock(hash: string | null) {
    this.calls.push(hash);
    return { transactions: this.txs, lastblock: this.lastblock };
  }
}

function setup() {
  const db = new PepDb(":memory:");
  const rpc = new FakeRpc();
  const w = new DepositWatcher(rpc as unknown as PepRpc, db, { confirmations: 60, maxClaimUnits: 1000n * PEP, minDepositUnits: 10n * PEP });
  db.addDepositAddress(ADDR.p2pkh, "0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
  return { db, rpc, w };
}
const tx = (o: Partial<SinceBlockTx>): SinceBlockTx => ({ category: "receive", address: ADDR.p2pkh, amount: 25, vout: 0, confirmations: 1, txid: "aa".repeat(32), ...o });

test("deposit goes seen -> confirmed at the threshold, cursor = returned lastblock", async () => {
  const { db, rpc, w } = setup();
  rpc.txs = [tx({ confirmations: 3 })];
  let r = await w.poll();
  assert.equal(r.newDeposits, 1);
  assert.equal(db.getDeposit("aa".repeat(32), 0)?.status, "seen");
  assert.equal(db.getCursor("pep_lastblock"), "b1");

  rpc.lastblock = "b2";
  rpc.txs = [tx({ confirmations: 60 })];
  r = await w.poll();
  assert.equal(r.confirmed, 1);
  assert.equal(rpc.calls[1], "b1");
  const d = db.getDeposit("aa".repeat(32), 0)!;
  assert.equal(d.status, "confirmed");
  assert.equal(d.amount_units, (25n * PEP).toString());
  assert.equal(d.evm_address, "0x70997970c51812dc3a010c7d01b50e0d17dc79c8");

  // idempotent: same tx again changes nothing
  r = await w.poll();
  assert.equal(r.newDeposits + r.confirmed, 0);
});

test("reorg before voucher marks reorged; reorg after voucher is flagged", async () => {
  const { db, rpc, w } = setup();
  rpc.txs = [tx({ confirmations: 2 }), tx({ txid: "bb".repeat(32), confirmations: 61 })];
  await w.poll();
  const issuer = new VoucherIssuer(db, SIGNER, { chainId: 97, claimContract: CLAIM, validitySeconds: 3600, minDepositUnits: 10n * PEP, confirmations: 60 });
  assert.equal(await issuer.issue(1_900_000_000), 1);
  assert.equal(db.getDeposit("bb".repeat(32), 0)?.status, "voucher_signed");
  assert.equal(db.vouchersFor("0x70997970C51812dc3A010C7d01b50e0d17dc79C8").length, 1);

  rpc.txs = [tx({ confirmations: -1 }), tx({ txid: "bb".repeat(32), confirmations: -1 })];
  const r = await w.poll();
  assert.equal(r.reorged, 1);
  assert.deepEqual(r.reorgAfterVoucher, [`${"bb".repeat(32)}:0`]);
  assert.equal(db.getDeposit("aa".repeat(32), 0)?.status, "reorged");
});

test("reorg back to the mempool demotes confirmed -> seen and alarms after a voucher", async () => {
  const { db, rpc, w } = setup();
  rpc.txs = [tx({ confirmations: 61 }), tx({ txid: "bb".repeat(32), confirmations: 61 })];
  await w.poll();
  const issuer = new VoucherIssuer(db, SIGNER, { chainId: 97, claimContract: CLAIM, validitySeconds: 3600, minDepositUnits: 10n * PEP, confirmations: 60 });
  db.updateDeposit("aa".repeat(32), 0, 61, "seen"); // only bb gets a voucher
  assert.equal(await issuer.issue(), 1);
  db.updateDeposit("aa".repeat(32), 0, 61, "confirmed");
  rpc.txs = [tx({ confirmations: 0 }), tx({ txid: "bb".repeat(32), confirmations: 0 })];
  const r = await w.poll();
  assert.equal(db.getDeposit("aa".repeat(32), 0)?.status, "seen");
  assert.equal(r.reorged, 1);
  assert.deepEqual(r.reorgAfterVoucher, [`${"bb".repeat(32)}:0`]);
  assert.equal(await issuer.issue(), 0);
});

test("unknown address -> orphan, over cap -> over_cap, reserve top-up ignored, sends ignored", async () => {
  const { db, rpc, w } = setup();
  rpc.txs = [
    tx({ address: ADDR.p2sh, txid: "cc".repeat(32), confirmations: 70 }),
    tx({ txid: "dd".repeat(32), amount: 5000, confirmations: 70 }),
    tx({ address: ADDR.p2sh, account: "reserve-topup-20261204", txid: "ee".repeat(32), confirmations: 70 }),
    tx({ category: "send", txid: "ff".repeat(32), amount: -3, confirmations: 70 }),
  ];
  const r = await w.poll();
  assert.equal(r.orphans, 1);
  assert.equal(db.getDeposit("cc".repeat(32), 0)?.status, "orphan");
  assert.equal(db.getDeposit("dd".repeat(32), 0)?.status, "over_cap");
  assert.equal(db.getDeposit("ee".repeat(32), 0), undefined);
  assert.equal(db.getDeposit("ff".repeat(32), 0), undefined);
  const issuer = new VoucherIssuer(db, SIGNER, { chainId: 97, claimContract: CLAIM, validitySeconds: 3600, minDepositUnits: 10n * PEP, confirmations: 60 });
  assert.equal(await issuer.issue(), 0);
});

test("audit log is append-only", () => {
  const { db } = setup();
  assert.ok(db.auditCount() >= 1);
  assert.throws(() => db.db.exec("DELETE FROM audit_log"), /append-only/);
  assert.throws(() => db.db.exec("UPDATE audit_log SET event = 'x'"), /append-only/);
});
