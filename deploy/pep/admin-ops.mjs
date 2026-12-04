// wPEP admin operations with the operator/admin key on the VPS (Marlon's MetaMask 0x0509…1117, also BLOZ operator).
// Dry run by default; CONFIRM=1 sends. Each step is skipped when the chain already has the target state, so a rerun
// after an RPC hiccup is safe.
//
//   cd /opt/wpep-relayer && ACTION=pauser PAUSER=0x… FUND_BNB=0.00008 [CONFIRM=1] node /opt/wpep-ops/admin-ops.mjs
//   cd /opt/wpep-relayer && ACTION=limits [CONFIRM=1] node /opt/wpep-ops/admin-ops.mjs      (no limits: 2^128-1)
//
// Key: BSC_OPERATOR_PRIVATE_KEY from /opt/blockzero-bridge/.env (read here, never printed).
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, parseAbi, parseEther, keccak256, toHex, formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bsc } from "viem/chains";

const ADMIN = "0x05099631d705210ab9b62fd696111a27446e1117";
const C = {
  wPEP: "0xFb9E713401B7b9Eb60901e6528Cb59c1149Ccf3F",
  pepWrapClaim: "0x04C2D088beb6A8f96E3B12f49D858Fd3313fAe29",
  pepBridge: "0x648183BdEC71E54326B80216d64417505a4aD089",
};
const UNLIMITED = (1n << 128n) - 1n;
const PAUSER_ROLE = keccak256(toHex("PAUSER_ROLE"));
const abi = parseAbi([
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function grantRole(bytes32 role, address account)",
  "function maxClaimAmount() view returns (uint256)",
  "function dailyMintCap() view returns (uint256)",
  "function setLimits(uint256 maxClaim, uint256 dailyCap)",
]);

const env = Object.fromEntries(
  readFileSync("/opt/blockzero-bridge/.env", "utf8").split("\n")
    .map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=\s*"?([^"\r]*)"?\s*$/)).filter(Boolean).map((m) => [m[1], m[2]]),
);
let pk = env.BSC_OPERATOR_PRIVATE_KEY || "";
if (pk && !pk.startsWith("0x")) pk = "0x" + pk;
const account = privateKeyToAccount(pk);
if (account.address.toLowerCase() !== ADMIN) throw new Error("operator key is not the wPEP admin");

const transport = http(process.env.BSC_RPC || "https://bsc-rpc.publicnode.com", { timeout: 20_000, retryCount: 3 });
const pub = createPublicClient({ chain: bsc, transport });
const wal = createWalletClient({ chain: bsc, transport, account });
const confirm = process.env.CONFIRM === "1";
const log = (...a) => console.log(new Date().toISOString(), ...a);

async function send(label, req) {
  if (!confirm) return log("DRY", label);
  const hash = await wal.writeContract(req);
  log("sent", label, hash);
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (r.status !== "success") throw new Error(`${label} reverted ${hash}`);
  log("ok", label, "block", r.blockNumber.toString());
}

log("admin", account.address, "BNB", formatEther(await pub.getBalance({ address: account.address })), confirm ? "CONFIRM" : "dry run");

if (process.env.ACTION === "pauser") {
  const pauser = (process.env.PAUSER || "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(pauser)) throw new Error("PAUSER=0x… required");
  const fund = parseEther(process.env.FUND_BNB || "0");
  const have = await pub.getBalance({ address: pauser });
  log("pauser", pauser, "BNB", formatEther(have));
  if (fund > 0n && have < fund) {
    const value = fund - have;
    if (!confirm) log("DRY fund", formatEther(value));
    else {
      const hash = await wal.sendTransaction({ to: pauser, value });
      log("sent fund", formatEther(value), hash);
      const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
      if (r.status !== "success") throw new Error("fund failed");
      log("ok fund block", r.blockNumber.toString());
    }
  }
  for (const [name, addr] of Object.entries(C)) {
    if (await pub.readContract({ address: addr, abi, functionName: "hasRole", args: [PAUSER_ROLE, pauser] })) {
      log("skip", name, "already PAUSER");
      continue;
    }
    await send(`grantRole PAUSER ${name}`, { address: addr, abi, functionName: "grantRole", args: [PAUSER_ROLE, pauser] });
  }
  for (const [name, addr] of Object.entries(C)) {
    log("check", name, "PAUSER", await pub.readContract({ address: addr, abi, functionName: "hasRole", args: [PAUSER_ROLE, pauser] }));
  }
} else if (process.env.ACTION === "limits") {
  const [m, d] = await Promise.all([
    pub.readContract({ address: C.pepWrapClaim, abi, functionName: "maxClaimAmount" }),
    pub.readContract({ address: C.pepWrapClaim, abi, functionName: "dailyMintCap" }),
  ]);
  log("limits now", m.toString(), d.toString());
  if (m === UNLIMITED && d === UNLIMITED) log("skip limits, already unlimited");
  else await send("setLimits unlimited", { address: C.pepWrapClaim, abi, functionName: "setLimits", args: [UNLIMITED, UNLIMITED] });
  const [m2, d2] = await Promise.all([
    pub.readContract({ address: C.pepWrapClaim, abi, functionName: "maxClaimAmount" }),
    pub.readContract({ address: C.pepWrapClaim, abi, functionName: "dailyMintCap" }),
  ]);
  log("limits after", m2.toString(), d2.toString());
} else {
  throw new Error("ACTION=pauser|limits");
}
log("admin BNB after", formatEther(await pub.getBalance({ address: account.address })));
