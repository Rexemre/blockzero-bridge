import { ethers, network } from "hardhat";
import * as fs from "fs";
import * as path from "path";

// Role handover of the wPEP contracts from the interim admin (Marlon's MetaMask) to
//   - TimelockController (48 h, proposer/executor = Safe 2-of-3): DEFAULT_ADMIN_ROLE on WPEP, PepWrapClaim, PepBridge
//   - Safe directly: FEE_MANAGER_ROLE (fee changes take effect immediately, Marlon 04.12.2026), PAUSER_ROLE, and
//     feeRecipient (fee bps unchanged)
// then the interim admin renounces DEFAULT_ADMIN_ROLE and FEE_MANAGER_ROLE. Existing pausers (guardian) stay.
//
// Usage:
//   PEP_TIMELOCK=0x… PEP_SAFE=0x… npx hardhat --config hardhat.pep.config.ts run scripts/pep/handover.ts --network bsc
//     -> prints the transaction list (to, data, what) for the interim admin to send from MetaMask; sends nothing.
//   On hardhat/localhost with EXECUTE=1 the admin signer sends them (tests, fork rehearsal).
// Mainnet sending is never done by this script (Geld-Regel: Marlon signs in MetaMask, after his Ja).

export interface Contracts {
  wpep: any;
  claim: any;
  bridge: any;
}

export interface Call {
  to: string;
  data: string;
  what: string;
}

export async function handoverCalls(c: Contracts, oldAdmin: string, timelock: string, safe: string): Promise<Call[]> {
  if (!ethers.isAddress(timelock) || !ethers.isAddress(safe)) throw new Error("timelock/safe must be addresses");
  const ADMIN = await c.wpep.DEFAULT_ADMIN_ROLE();
  const PAUSER = await c.wpep.PAUSER_ROLE();
  const FEE = await c.claim.FEE_MANAGER_ROLE();
  const calls: Call[] = [];
  const push = async (contract: any, name: string, fn: string, args: unknown[]) =>
    calls.push({ to: await contract.getAddress(), data: contract.interface.encodeFunctionData(fn, args), what: `${name}.${fn}` });

  // 1) grant first (never leave a contract without an admin)
  for (const [name, k] of [["WPEP", c.wpep], ["PepWrapClaim", c.claim], ["PepBridge", c.bridge]] as const) {
    await push(k, name, "grantRole", [ADMIN, timelock]);
    await push(k, name, "grantRole", [PAUSER, safe]);
  }
  for (const [name, k] of [["PepWrapClaim", c.claim], ["PepBridge", c.bridge]] as const) {
    await push(k, name, "grantRole", [FEE, safe]);
    // fee recipient -> Safe, same bps (the old admin is still fee manager at this point)
    await push(k, name, "setFee", [await k.feeBps(), safe]);
  }
  // 2) renounce last
  for (const [name, k] of [["PepWrapClaim", c.claim], ["PepBridge", c.bridge]] as const) {
    await push(k, name, "renounceRole", [FEE, oldAdmin]);
  }
  for (const [name, k] of [["WPEP", c.wpep], ["PepWrapClaim", c.claim], ["PepBridge", c.bridge]] as const) {
    await push(k, name, "renounceRole", [ADMIN, oldAdmin]);
  }
  return calls;
}

/** Post-conditions; throws on the first violation. */
export async function verifyHandover(c: Contracts, oldAdmin: string, timelock: string, safe: string): Promise<void> {
  const ADMIN = await c.wpep.DEFAULT_ADMIN_ROLE();
  const PAUSER = await c.wpep.PAUSER_ROLE();
  const FEE = await c.claim.FEE_MANAGER_ROLE();
  const must = async (ok: boolean, msg: string) => { if (!ok) throw new Error(`handover check failed: ${msg}`); };
  for (const [name, k] of [["WPEP", c.wpep], ["PepWrapClaim", c.claim], ["PepBridge", c.bridge]] as const) {
    await must(await k.hasRole(ADMIN, timelock), `${name}: timelock admin`);
    await must(!(await k.hasRole(ADMIN, oldAdmin)), `${name}: old admin still admin`);
    await must(!(await k.hasRole(ADMIN, safe)), `${name}: safe must not be admin (only via timelock)`);
    await must(await k.hasRole(PAUSER, safe), `${name}: safe pauser`);
  }
  for (const [name, k] of [["PepWrapClaim", c.claim], ["PepBridge", c.bridge]] as const) {
    await must(await k.hasRole(FEE, safe), `${name}: safe fee manager`);
    await must(!(await k.hasRole(FEE, oldAdmin)), `${name}: old admin still fee manager`);
    await must((await k.feeRecipient()).toLowerCase() === safe.toLowerCase(), `${name}: fee recipient = safe`);
  }
}

async function main() {
  const dep = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "deployments.pep.json"), "utf8"));
  const timelock = process.env.PEP_TIMELOCK ?? "";
  const safe = process.env.PEP_SAFE ?? "";
  const c: Contracts = {
    wpep: await ethers.getContractAt("WPEP", dep.wPEP),
    claim: await ethers.getContractAt("PepWrapClaim", dep.pepWrapClaim),
    bridge: await ethers.getContractAt("PepBridge", dep.pepBridge),
  };
  // the timelock must really be a 48 h timelock whose proposer is the Safe
  const tl = await ethers.getContractAt("TimelockControllerHarness", timelock);
  const delay = await tl.getMinDelay();
  if (delay < 48n * 3600n) throw new Error(`timelock delay ${delay}s < 48 h`);
  if (!(await tl.hasRole(await tl.PROPOSER_ROLE(), safe))) throw new Error("safe is not proposer of the timelock");

  const calls = await handoverCalls(c, dep.admin, timelock, safe);
  console.log(JSON.stringify({ network: network.name, from: dep.admin, timelock, safe, calls }, null, 2));
  if (process.env.EXECUTE === "1") {
    if (network.name !== "hardhat" && network.name !== "localhost") throw new Error("EXECUTE only on hardhat/localhost");
    const admin = await ethers.getImpersonatedSigner(dep.admin);
    for (const call of calls) await (await admin.sendTransaction({ to: call.to, data: call.data })).wait();
    await verifyHandover(c, dep.admin, timelock, safe);
    console.log("handover executed and verified");
  }
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
