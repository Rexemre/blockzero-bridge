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

/**
 * Strict check of the timelock itself (review finding L2): delay >= 48 h, nobody but the timelock holds its
 * DEFAULT_ADMIN_ROLE (an extra admin could make itself proposer and bypass the Safe), and PROPOSER / CANCELLER /
 * EXECUTOR are held by the Safe only (EXECUTOR may also be open = address(0)). Holders are rebuilt from the
 * RoleGranted/RoleRevoked events (AccessControl has no enumeration), so it needs an RPC that serves eth_getLogs for
 * the timelock's address from `fromBlock` (its deploy block) on.
 */
export async function verifyTimelock(tl: any, safe: string, fromBlock = 0): Promise<void> {
  const must = (ok: boolean, msg: string) => { if (!ok) throw new Error(`timelock check failed: ${msg}`); };
  const self = (await tl.getAddress()).toLowerCase();
  const delay = await tl.getMinDelay();
  must(delay >= 48n * 3600n, `delay ${delay}s < 48 h`);
  const holders = new Map<string, Set<string>>();
  const evs = [
    ...(await tl.queryFilter(tl.filters.RoleGranted(), fromBlock)),
    ...(await tl.queryFilter(tl.filters.RoleRevoked(), fromBlock)),
  ].sort((a: any, b: any) => a.blockNumber - b.blockNumber || a.index - b.index);
  for (const e of evs as any[]) {
    const [role, account] = [e.args[0] as string, (e.args[1] as string).toLowerCase()];
    if (!holders.has(role)) holders.set(role, new Set());
    if (e.fragment.name === "RoleGranted") holders.get(role)!.add(account);
    else holders.get(role)!.delete(account);
  }
  const of = (role: string) => [...(holders.get(role) ?? [])];
  const s = safe.toLowerCase();
  const admins = of(await tl.DEFAULT_ADMIN_ROLE());
  must(admins.every((a) => a === self), `extra timelock admin(s): ${admins.filter((a) => a !== self).join(", ")}`);
  const proposers = of(await tl.PROPOSER_ROLE());
  must(proposers.length === 1 && proposers[0] === s, `proposers must be exactly the Safe, got ${proposers.join(", ") || "none"}`);
  const cancellers = of(await tl.CANCELLER_ROLE());
  must(cancellers.every((a) => a === s), `cancellers other than the Safe: ${cancellers.join(", ")}`);
  const executors = of(await tl.EXECUTOR_ROLE());
  must(executors.length > 0 && executors.every((a) => a === s || a === ethers.ZeroAddress), `executors other than the Safe: ${executors.join(", ")}`);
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
  // the timelock must really be a 48 h timelock that only the Safe controls (no extra admin/proposer)
  const tl = await ethers.getContractAt("TimelockControllerHarness", timelock);
  await verifyTimelock(tl, safe, Number(process.env.PEP_TIMELOCK_FROM_BLOCK ?? 0));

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
