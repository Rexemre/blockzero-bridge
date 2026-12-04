import { ethers, network } from "hardhat";
import * as fs from "fs";
import * as path from "path";

// wPEP deploy: WPEP, PepWrapClaim, PepBridge. Usage: npx hardhat --config hardhat.pep.config.ts run scripts/pep/deploy.ts --network bsc
// PEP_ADMIN = Safe/multisig (DEFAULT_ADMIN_ROLE + feeManager), never the deployer on mainnet.
const PEP = 10n ** 8n;

function need(name: string): string {
  const v = process.env[name];
  if (!v || !ethers.isAddress(v)) throw new Error(`${name} missing or not an address`);
  return v;
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const admin = need("PEP_ADMIN");
  const pauser = need("PEP_PAUSER");
  const signer = need("PEP_CLAIM_SIGNER");
  const feeRecipient = need("PEP_FEE_RECIPIENT");
  const feeBps = Number(process.env.PEP_FEE_BPS ?? 80);
  const maxClaim = BigInt(process.env.PEP_MAX_CLAIM ?? 10_000) * PEP;
  const dailyCap = BigInt(process.env.PEP_DAILY_CAP ?? 50_000) * PEP;
  const minUnwrap = BigInt(process.env.PEP_MIN_UNWRAP ?? 10) * PEP;
  if (network.name === "bsc" && admin.toLowerCase() === deployer.address.toLowerCase()) {
    throw new Error("PEP_ADMIN must not be the deployer on mainnet");
  }

  const wpep = await (await ethers.getContractFactory("WPEP")).deploy(deployer.address, pauser);
  await wpep.waitForDeployment();
  const claim = await (await ethers.getContractFactory("PepWrapClaim")).deploy(
    await wpep.getAddress(), signer, admin, pauser, maxClaim, dailyCap, admin, feeBps, feeRecipient,
  );
  await claim.waitForDeployment();
  // Pepecoin mainnet address versions: P2PKH 56, P2SH 22
  const bridge = await (await ethers.getContractFactory("PepBridge")).deploy(
    await wpep.getAddress(), admin, pauser, 56, 22, minUnwrap, admin, feeBps, feeRecipient,
  );
  await bridge.waitForDeployment();

  await (await wpep.grantRole(await wpep.MINTER_ROLE(), await claim.getAddress())).wait();
  await (await wpep.grantRole(await wpep.DEFAULT_ADMIN_ROLE(), admin)).wait();
  await (await wpep.renounceRole(await wpep.DEFAULT_ADMIN_ROLE(), deployer.address)).wait();

  const out = {
    network: network.name,
    chainId: Number((await ethers.provider.getNetwork()).chainId),
    wPEP: await wpep.getAddress(),
    pepWrapClaim: await claim.getAddress(),
    pepBridge: await bridge.getAddress(),
    admin, pauser, claimSigner: signer, feeRecipient, feeBps,
  };
  console.log(out);
  if (network.name !== "hardhat") {
    fs.writeFileSync(path.join(__dirname, "..", "..", "deployments.pep.json"), JSON.stringify(out, null, 2));
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
