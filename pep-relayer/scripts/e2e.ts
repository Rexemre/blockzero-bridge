// End-to-end run: Pepecoin regtest node (encrypted wallet) + local Hardhat chain with freshly deployed contracts.
// PEP deposit -> confirmations -> voucher -> claim -> approve + unwrap -> relayer pays PEP -> receipt checked;
// then reorg_after_voucher (invalidateblock under a vouchered deposit) -> relayer halts + PepWrapClaim paused.
//
// Usage (tunnel to the regtest RPC and `npx hardhat --config hardhat.pep.config.ts node --port 8546` running):
//   E2E_PEP_RPC=http://127.0.0.1:34873 E2E_PEP_USER=e2e E2E_PEP_PASSWORD=... E2E_WALLET_PASSPHRASE=... \
//   E2E_BSC_RPC=http://127.0.0.1:8546 npx tsx scripts/e2e.ts
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, type Abi, type Hex, type Chain } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { PepDb } from "../src/db.js";
import { HttpPepRpc, pepToUnits } from "../src/pep-rpc.js";
import { ViemBscChain, CLAIM_ABI, BRIDGE_ABI, WPEP_ABI } from "../src/bsc.js";
import { Relayer } from "../src/service.js";

const PEP = 100_000_000n;
const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} missing`);
  return v;
};
// Hardhat default dev accounts (public test keys)
const KEYS = {
  deployer: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  user: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  signer: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  pauser: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  fee: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
} as const;

const chain: Chain = {
  id: 31337,
  name: "hardhat",
  nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [env("E2E_BSC_RPC")] } },
} as Chain;
const pub = createPublicClient({ chain, transport: http() });
const wallet = (k: Hex) => createWalletClient({ account: privateKeyToAccount(k), chain, transport: http() });
const art = (name: string) => JSON.parse(readFileSync(new URL(`../../artifacts-pep/contracts/pep/${name}.sol/${name}.json`, import.meta.url), "utf8")) as { abi: Abi; bytecode: Hex };

async function deploy(name: string, args: unknown[]): Promise<`0x${string}`> {
  const a = art(name);
  const hash = await wallet(KEYS.deployer).deployContract({ abi: a.abi, bytecode: a.bytecode, args });
  const rc = await pub.waitForTransactionReceipt({ hash });
  return rc.contractAddress!;
}
async function send(k: Hex, address: `0x${string}`, abi: Abi, functionName: string, args: unknown[]): Promise<Hex> {
  const hash = await wallet(k).writeContract({ address, abi, functionName, args } as any);
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`${functionName} reverted`);
  return hash;
}

const rpc = new HttpPepRpc(env("E2E_PEP_RPC"), env("E2E_PEP_USER"), env("E2E_PEP_PASSWORD"));
const passphrase = env("E2E_WALLET_PASSPHRASE");
const raw = <T>(m: string, p: unknown[] = []) => rpc.call<T>(m, p);
const log = (...a: unknown[]) => console.log("[e2e]", ...a);
function check(cond: boolean, what: string): void {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`);
  log(`ok  ${what}`);
}

async function main() {
  const info = await rpc.getBlockchainInfo();
  check(info.chain === "regtest", `PEP node is regtest (blocks ${info.blocks})`);
  const winfo = await rpc.getWalletInfo();
  check(winfo.unlocked_until !== undefined, "regtest wallet is encrypted (unlocked_until present)");
  const miner = await rpc.getNewAddress("e2e-miner");
  if (info.blocks < 120) await raw("generatetoaddress", [130, miner]);

  // ---- BSC: deploy with regtest address versions (P2PKH 111, P2SH 196)
  const A = Object.fromEntries(Object.entries(KEYS).map(([k, v]) => [k, privateKeyToAccount(v).address])) as Record<keyof typeof KEYS, `0x${string}`>;
  const wPEP = await deploy("WPEP", [A.deployer, A.pauser]);
  const claim = await deploy("PepWrapClaim", [wPEP, A.signer, A.deployer, A.pauser, 10_000n * PEP, 50_000n * PEP, A.deployer, 80, A.fee]);
  const bridge = await deploy("PepBridge", [wPEP, A.deployer, A.pauser, 111, 196, 10n * PEP, A.deployer, 80, A.fee]);
  const wArt = art("WPEP");
  await send(KEYS.deployer, wPEP, wArt.abi, "grantRole", [await pub.readContract({ address: wPEP, abi: wArt.abi, functionName: "MINTER_ROLE" }), claim]);
  log("contracts", { wPEP, claim, bridge });
  const startBlock = await pub.getBlockNumber();

  const db = new PepDb(":memory:");
  const relayer = new Relayer(
    rpc,
    db,
    new ViemBscChain({ chainId: 31337, rpcUrls: [env("E2E_BSC_RPC")], timeoutMs: 10_000, wPEP, claimContract: claim, bridgeContract: bridge, pauserKey: KEYS.pauser }),
    {
      mode: "live",
      depositsEnabled: true,
      network: "regtest",
      confirmations: 6,
      minDepositUnits: 10n * PEP,
      maxClaimUnits: 10_000n * PEP,
      chainId: 31337,
      contracts: { wPEP, pepWrapClaim: claim, pepBridge: bridge },
      bsc: { startBlock, lagBlocks: 0n, chunkBlocks: 2_000n },
      voucherValiditySeconds: 3600,
      signer: privateKeyToAccount(KEYS.signer),
      payout: { enabled: true, maxUnits: 1_000n * PEP, dailyUnits: 5_000n * PEP, walletPassphrase: passphrase, unlockSeconds: 5 },
      coldAddresses: [],
      newAddressesPerHour: 10,
      walletPassphrase: passphrase,
      unlockSeconds: 5,
    },
  );
  const cycle = async (label: string) => {
    const steps = await relayer.cycle();
    const bad = steps.filter((s) => !s.ok);
    log(`cycle ${label}: ${bad.length ? "issues " + JSON.stringify(bad) : "ok"}`);
  };
  await cycle("start");

  // ---- wrap: deposit 250 PEP
  const depAddr = await relayer.depositAddress(A.user);
  check(depAddr.startsWith("m") || depAddr.startsWith("n"), `deposit address ${depAddr} (regtest P2PKH)`);
  await rpc.walletPassphrase(passphrase, 10);
  const depTxid = await raw<string>("sendtoaddress", [depAddr, 250]);
  await rpc.walletLock();
  log("deposit tx", depTxid);
  await cycle("deposit in mempool");
  check(db.depositsFor(A.user)[0]?.status === "seen", "deposit seen with 0 confirmations");
  await raw("generatetoaddress", [6, miner]);
  await cycle("6 confirmations");
  const d = db.depositsFor(A.user)[0];
  check(d.status === "voucher_signed", `deposit ${d.txid.slice(0, 12)}:${d.vout} -> voucher_signed`);
  const v = db.vouchersFor(A.user)[0];

  const claimTx = await send(KEYS.user, claim, CLAIM_ABI as Abi, "claim", [A.user, BigInt(v.amount_units), `0x${v.txid}`, v.vout, BigInt(v.deadline), v.signature]);
  log("claim tx", claimTx);
  const bal = await pub.readContract({ address: wPEP, abi: WPEP_ABI, functionName: "balanceOf", args: [A.user] });
  const feeBal = await pub.readContract({ address: wPEP, abi: WPEP_ABI, functionName: "balanceOf", args: [A.fee] });
  check(bal === 248n * PEP && feeBal === 2n * PEP, `user got 248 wPEP, fee recipient 2 wPEP (0.8 % of 250)`);
  await cycle("after claim");
  check(db.depositsFor(A.user)[0].status === "claimed", "relayer saw WrapClaimed -> claimed");

  // ---- unwrap 100 wPEP to a fresh regtest address
  const receiver = await rpc.getNewAddress("e2e-receiver");
  await send(KEYS.user, wPEP, WPEP_ABI as Abi, "approve", [bridge, 100n * PEP]);
  const unwrapTx = await send(KEYS.user, bridge, BRIDGE_ABI as Abi, "unwrap", [100n * PEP, receiver]);
  log("unwrap tx", unwrapTx);
  await cycle("after unwrap");
  const u = db.getUnwrap(0)!;
  check(u.status === "paid" && !!u.pep_txid, `unwrap 0 (net ${u.amount_units} units, fee ${u.fee_units}) paid, PEP tx ${u.pep_txid}`);
  check(u.amount_units === (99_200_000_00n).toString() && u.fee_units === (80_000_000n).toString(), "unwrap net 99.2 PEP, fee 0.8 wPEP");
  await raw("generatetoaddress", [1, miner]);
  const ptx = await rpc.getTransaction(u.pep_txid!);
  const recv = await raw<number>("getreceivedbyaddress", [receiver, 1]);
  const fee = ptx?.fee ?? 0;
  check(pepToUnits(recv) + pepToUnits(Math.abs(fee)) === 99_200_000_00n, `receiver got ${recv} PEP = 99.2 minus network fee ${Math.abs(fee)} (confirmed)`);
  check((ptx?.details ?? []).length > 0 && ptx!.comment === "wpep-unwrap-0", "wallet tx carries comment wpep-unwrap-0");
  const supply = await pub.readContract({ address: wPEP, abi: WPEP_ABI, functionName: "totalSupply" });
  check(supply === 150n * PEP + 80_000_000n, `wPEP supply 150.8 = 250 deposited - 99.2 paid out`);
  await cycle("idempotent");
  check(db.unwrapsByStatus("paid").length === 1, "no second payout");
  const ws = await rpc.getWalletInfo();
  check(!ws.unlocked_until, "wallet locked again after payouts");

  // ---- reorg_after_voucher: deposit, voucher, then the block disappears
  await rpc.walletPassphrase(passphrase, 10);
  const dep2 = await raw<string>("sendtoaddress", [depAddr, 40]);
  await rpc.walletLock();
  const hashes = await raw<string[]>("generatetoaddress", [6, miner]);
  await cycle("deposit 2 confirmed");
  const d2 = db.getDeposit(dep2, db.depositsFor(A.user).find((x) => x.txid === dep2)!.vout)!;
  check(d2.status === "voucher_signed", "deposit 2 -> voucher_signed");
  await raw("invalidateblock", [hashes[0]]);
  log(`invalidateblock ${hashes[0].slice(0, 16)}… (block with deposit 2)`);
  await cycle("after reorg");
  const h = db.haltState();
  check(h.active && /reorg_after_voucher/.test(h.reason ?? ""), `relayer halted: ${h.reason}`);
  const paused = await pub.readContract({ address: claim, abi: CLAIM_ABI, functionName: "paused" });
  check(paused === true, `PepWrapClaim paused on-chain (tx ${db.getKv("claim_pause_tx")})`);
  check(relayer.depositsOpen === false, "deposits closed while halted");
  // the voucher of deposit 2 can no longer be claimed
  const v2 = db.vouchersFor(A.user).find((x) => x.txid === dep2)!;
  let reverted = false;
  try {
    await send(KEYS.user, claim, CLAIM_ABI as Abi, "claim", [A.user, BigInt(v2.amount_units), `0x${v2.txid}`, v2.vout, BigInt(v2.deadline), v2.signature]);
  } catch {
    reverted = true;
  }
  check(reverted, "claim of the reorged voucher reverts (paused)");
  await raw("reconsiderblock", [hashes[0]]);
  log("audit entries:", db.auditCount());
  log("E2E PASSED");
}

main().catch((e) => {
  console.error("[e2e] FAILED:", e instanceof Error ? e.message : e);
  process.exit(1);
});
