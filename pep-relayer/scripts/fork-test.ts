// Fork test against the REAL deployed wPEP contracts (BSC mainnet bytecode + state, local Hardhat fork, no mainnet tx).
// Admin is impersonated to point claimSigner at a test key and to grant PAUSER_ROLE to a test key; the PEP side is a
// stub (the real node path is covered by scripts/e2e.ts on regtest).
// Usage: node on 8547 from scripts/hardhat.fork.config.ts, then  FORK_RPC=http://127.0.0.1:8547 npx tsx scripts/fork-test.ts
import { createPublicClient, createTestClient, createWalletClient, http, keccak256, toHex, type Abi, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { PepDb } from "../src/db.js";
import { isValidPepAddress } from "../src/pep-address.js";
import type { PepRpc, SinceBlockTx } from "../src/pep-rpc.js";
import { ViemBscChain, CLAIM_ABI, BRIDGE_ABI, WPEP_ABI } from "../src/bsc.js";
import { MAINNET } from "../src/config.js";
import { Relayer } from "../src/service.js";

const PEP = 100_000_000n;
const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8547";
const ADMIN = "0x05099631D705210ab9B62fd696111A27446e1117" as const;
const USER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as const;
const SIGNER_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as const;
const PAUSER_KEY = "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6" as const;
const DEP_ADDR = "PcTz35ubZVG31DGibMAXRNd8vEM8mu9Cii";
const PAYOUT_ADDR = "9vyUZPmoRMWFCUXmm5qgw7NPX5b4aiRABc";
const TXID = "f0".repeat(32);

const chain = { id: 31337, name: "bsc-fork", nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } } as Chain;
const pub = createPublicClient({ chain, transport: http() });
const testc = createTestClient({ chain, mode: "hardhat", transport: http() });
const log = (...a: unknown[]) => console.log("[fork]", ...a);
function check(cond: boolean, what: string): void {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`);
  log(`ok  ${what}`);
}
async function tx(from: Hex | `0x${string}`, address: `0x${string}`, abi: Abi, functionName: string, args: unknown[], impersonated = false) {
  const w = impersonated
    ? createWalletClient({ account: from as `0x${string}`, chain, transport: http() })
    : createWalletClient({ account: privateKeyToAccount(from as Hex), chain, transport: http() });
  const hash = await w.writeContract({ address, abi, functionName, args, chain } as any);
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`${functionName} reverted`);
  return hash;
}

/** PEP side stub: one deposit to DEP_ADDR (confirmations configurable), addresses checked offline. */
class StubNode implements Partial<PepRpc> {
  conf = 61;
  async getBlockchainInfo() { return { chain: "main", blocks: 1, headers: 1, verificationprogress: 1, bestblockhash: "x" }; }
  async getConnectionCount() { return 8; }
  async listSinceBlock() {
    const t: SinceBlockTx = { category: "receive", address: DEP_ADDR, amount: 100, vout: 0, confirmations: this.conf, txid: TXID };
    return { transactions: [t], lastblock: "x" };
  }
  async getTransaction() { return { txid: TXID, amount: 100, confirmations: this.conf }; }
  async validateAddress(a: string) { return { isvalid: isValidPepAddress(a) }; }
  async getNewAddress() { return DEP_ADDR; }
  async getBalance() { return 0; }
  async listTransactions() { return []; }
  async listUnspent() { return []; }
}

async function main() {
  const fork = await pub.getBlockNumber();
  // execute on a locally mined block: Hardhat has no hardfork history for chain 56 at the fork block itself
  await testc.mine({ blocks: 1 });
  const code = await pub.getCode({ address: MAINNET.pepWrapClaim });
  check(!!code && code.length > 1000, `fork at BSC block ${fork}: PepWrapClaim bytecode present (${(code!.length - 2) / 2} bytes)`);
  const user = privateKeyToAccount(USER_KEY).address;
  const signer = privateKeyToAccount(SIGNER_KEY).address;
  const pauser = privateKeyToAccount(PAUSER_KEY).address;
  const feeRecipient = await pub.readContract({ address: MAINNET.pepWrapClaim, abi: [{ type: "function", name: "feeRecipient", inputs: [], outputs: [{ type: "address" }], stateMutability: "view" }], functionName: "feeRecipient" });
  const supply0 = await pub.readContract({ address: MAINNET.wPEP, abi: WPEP_ABI, functionName: "totalSupply" });
  log({ feeRecipient, supply0 });

  await testc.impersonateAccount({ address: ADMIN });
  await testc.setBalance({ address: ADMIN, value: 10n ** 18n });
  await testc.setBalance({ address: pauser, value: 10n ** 18n });
  await tx(ADMIN, MAINNET.pepWrapClaim, parseAbiAdmin, "setClaimSigner", [signer], true);
  await tx(ADMIN, MAINNET.pepWrapClaim, parseAbiAdmin, "grantRole", [keccak256(toHex("PAUSER_ROLE")), pauser], true);
  log("admin impersonated: claimSigner -> test key, PAUSER_ROLE -> test key (fork only)");

  const db = new PepDb(":memory:");
  const node = new StubNode();
  const relayer = new Relayer(
    node as unknown as PepRpc,
    db,
    new ViemBscChain({ chainId: 31337, rpcUrls: [RPC], timeoutMs: 20_000, wPEP: MAINNET.wPEP, claimContract: MAINNET.pepWrapClaim, bridgeContract: MAINNET.pepBridge, pauserKey: PAUSER_KEY }),
    {
      mode: "live", depositsEnabled: true, network: "main", confirmations: 60, minDepositUnits: 10n * PEP, maxClaimUnits: 10_000n * PEP, chainId: 31337,
      contracts: { wPEP: MAINNET.wPEP, pepWrapClaim: MAINNET.pepWrapClaim, pepBridge: MAINNET.pepBridge },
      bsc: { startBlock: fork + 1n, lagBlocks: 0n, chunkBlocks: 500n }, voucherValiditySeconds: 3600, signer: privateKeyToAccount(SIGNER_KEY),
      payout: { enabled: false, maxUnits: 0n, dailyUnits: 0n, walletPassphrase: "", unlockSeconds: 5 }, coldAddresses: [], newAddressesPerHour: 5, walletPassphrase: "", unlockSeconds: 5,
    },
  );
  check((await relayer.depositAddress(user)) === DEP_ADDR, "deposit address mapped to the test user");
  let steps = await relayer.cycle();
  check(steps.every((s) => s.ok), `cycle ok (${steps.map((s) => s.step).join(",")})`);
  check(relayer.limits?.feeBps === 80 && relayer.limits.maxClaimUnits === 10_000n * PEP, "limits read from the real contracts: fee 80 bps, max claim 10 000 PEP");
  const v = db.vouchersFor(user)[0];
  check(!!v, "voucher signed by the relayer");

  const claimTx = await tx(USER_KEY, MAINNET.pepWrapClaim, CLAIM_ABI as Abi, "claim", [user, BigInt(v.amount_units), `0x${v.txid}`, v.vout, BigInt(v.deadline), v.signature]);
  const bal = await pub.readContract({ address: MAINNET.wPEP, abi: WPEP_ABI, functionName: "balanceOf", args: [user] });
  check(bal === 99n * PEP + 20_000_000n, `claim on the real PepWrapClaim minted 99.2 wPEP to the user (tx ${claimTx})`);
  await relayer.cycle();
  check(db.getDeposit(TXID, 0)?.status === "claimed", "relayer saw WrapClaimed on the fork -> claimed");

  const nextId = await pub.readContract({ address: MAINNET.pepBridge, abi: BRIDGE_ABI, functionName: "nextUnwrapId" });
  await tx(USER_KEY, MAINNET.wPEP, WPEP_ABI as Abi, "approve", [MAINNET.pepBridge, 50n * PEP]);
  let badReverted = false;
  try {
    await tx(USER_KEY, MAINNET.pepBridge, BRIDGE_ABI as Abi, "unwrap", [50n * PEP, "PcTz35ubZVG31DGibMAXRNd8vEM8mu9Cij"]);
  } catch {
    badReverted = true;
  }
  check(badReverted, "unwrap to a mistyped P-address reverts on the real PepBridge");
  const unwrapTx = await tx(USER_KEY, MAINNET.pepBridge, BRIDGE_ABI as Abi, "unwrap", [50n * PEP, PAYOUT_ADDR]);
  steps = await relayer.cycle();
  const u = db.getUnwrap(Number(nextId));
  check(!!u && u.status === "queued" && u.amount_units === (49_600_000_00n).toString() && u.fee_units === (40_000_000n).toString() && u.pep_address === PAYOUT_ADDR,
    `UnwrapRequested ${nextId} detected: net 49.6 PEP, fee 0.4 wPEP, to ${PAYOUT_ADDR}, queued (payouts off) (tx ${unwrapTx})`);
  const supply = await pub.readContract({ address: MAINNET.wPEP, abi: WPEP_ABI, functionName: "totalSupply" });
  check(supply - supply0 === 100n * PEP - 49_600_000_00n, "supply delta 50.4 = 100 deposited - 49.6 to pay out");

  // reorg_after_voucher on the real contract: second deposit gets a voucher, then loses its depth
  node.conf = 61;
  const T2 = "e1".repeat(32);
  (node as any).listSinceBlock = async () => ({ transactions: [{ category: "receive", address: DEP_ADDR, amount: 30, vout: 0, confirmations: node.conf, txid: T2 }], lastblock: "y" });
  (node as any).getTransaction = async (t: string) => ({ txid: t, amount: 30, confirmations: t === T2 ? node.conf : 61 });
  await relayer.cycle();
  check(db.getDeposit(T2, 0)?.status === "voucher_signed", "deposit 2 -> voucher_signed");
  node.conf = 0;
  await relayer.cycle();
  const paused = await pub.readContract({ address: MAINNET.pepWrapClaim, abi: CLAIM_ABI, functionName: "paused" });
  check(db.haltState().active && paused === true, `reorg_after_voucher -> halted and the real PepWrapClaim paused (tx ${db.getKv("claim_pause_tx")})`);
  log("FORK TEST PASSED");
}

const parseAbiAdmin = [
  { type: "function", name: "setClaimSigner", inputs: [{ type: "address" }], outputs: [], stateMutability: "nonpayable" },
  { type: "function", name: "grantRole", inputs: [{ type: "bytes32" }, { type: "address" }], outputs: [], stateMutability: "nonpayable" },
] as const as unknown as Abi;

main().catch((e) => {
  console.error("[fork] FAILED:", e instanceof Error ? e.message : e);
  process.exit(1);
});
