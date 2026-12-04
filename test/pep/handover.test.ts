import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { handoverCalls, verifyHandover, verifyTimelock } from "../../scripts/pep/handover";

const PEP = 10n ** 8n;
const DELAY = 48n * 3600n;

// Mirrors the mainnet state of 04.12.2026: one interim admin (DEFAULT_ADMIN + FEE_MANAGER + feeRecipient),
// guardian as pauser. "safe" is an EOA stand-in for the Safe 2-of-3.
async function setup() {
  const [admin, guardian, signer, safe, alice, outsider] = await ethers.getSigners();
  const wpep = await (await ethers.getContractFactory("WPEP")).deploy(admin.address, guardian.address);
  const claim = await (await ethers.getContractFactory("PepWrapClaim")).deploy(
    await wpep.getAddress(), signer.address, admin.address, guardian.address, 1000n * PEP, 5000n * PEP,
    admin.address, 80, admin.address,
  );
  const bridge = await (await ethers.getContractFactory("PepBridge")).deploy(
    await wpep.getAddress(), admin.address, guardian.address, 56, 22, 10n * PEP, admin.address, 80, admin.address,
  );
  await wpep.connect(admin).grantRole(await wpep.MINTER_ROLE(), await claim.getAddress());
  const tl = await (await ethers.getContractFactory("TimelockControllerHarness")).deploy(
    DELAY, [safe.address], [safe.address], ethers.ZeroAddress,
  );
  const c = { wpep, claim, bridge };
  const calls = await handoverCalls(c, admin.address, await tl.getAddress(), safe.address);
  for (const call of calls) await (await admin.sendTransaction({ to: call.to, data: call.data })).wait();
  return { ...c, tl, admin, guardian, signer, safe, alice, outsider, calls };
}

async function viaTimelock(tl: any, safe: any, target: any, fn: string, args: unknown[], salt = ethers.ZeroHash) {
  const to = await target.getAddress();
  const data = target.interface.encodeFunctionData(fn, args);
  await tl.connect(safe).schedule(to, 0, data, ethers.ZeroHash, salt, DELAY);
  return { run: () => tl.connect(safe).execute(to, 0, data, ethers.ZeroHash, salt) };
}

describe("Role handover to Safe + 48 h timelock", () => {
  it("verifyTimelock accepts a Safe-only timelock and rejects extra admins, proposers and short delays", async () => {
    const [admin, , , safe, , outsider] = await ethers.getSigners();
    const F = await ethers.getContractFactory("TimelockControllerHarness");
    const good = await F.deploy(DELAY, [safe.address], [safe.address], ethers.ZeroAddress);
    await verifyTimelock(good, safe.address);
    const openExec = await F.deploy(DELAY, [safe.address], [ethers.ZeroAddress], ethers.ZeroAddress);
    await verifyTimelock(openExec, safe.address);
    const withAdmin = await F.deploy(DELAY, [safe.address], [safe.address], admin.address);
    await expect(verifyTimelock(withAdmin, safe.address)).to.be.rejectedWith(/extra timelock admin/);
    // the extra admin can really bypass the Safe: it makes itself proposer
    await withAdmin.connect(admin).grantRole(await withAdmin.PROPOSER_ROLE(), outsider.address);
    await expect(verifyTimelock(withAdmin, safe.address)).to.be.rejectedWith(/extra timelock admin|proposers/);
    const twoProposers = await F.deploy(DELAY, [safe.address, outsider.address], [safe.address], ethers.ZeroAddress);
    await expect(verifyTimelock(twoProposers, safe.address)).to.be.rejectedWith(/proposers must be exactly the Safe/);
    const short = await F.deploy(3600, [safe.address], [safe.address], ethers.ZeroAddress);
    await expect(verifyTimelock(short, safe.address)).to.be.rejectedWith(/< 48 h/);
    // an admin that renounced is fine again
    await withAdmin.connect(admin).revokeRole(await withAdmin.PROPOSER_ROLE(), outsider.address);
    await withAdmin.connect(admin).revokeRole(await withAdmin.CANCELLER_ROLE(), outsider.address).catch(() => undefined);
    await withAdmin.connect(admin).renounceRole(await withAdmin.DEFAULT_ADMIN_ROLE(), admin.address);
    await verifyTimelock(withAdmin, safe.address);
  });

  it("moves every admin/fee role and leaves the interim admin without rights", async () => {
    const { wpep, claim, bridge, tl, admin, safe, calls } = await setup();
    expect(calls.length).to.equal(15);
    await verifyHandover({ wpep, claim, bridge }, admin.address, await tl.getAddress(), safe.address);
    await expect(claim.connect(admin).setLimits(1n, 1n)).to.be.revertedWithCustomError(claim, "AccessControlUnauthorizedAccount");
    await expect(claim.connect(admin).setFee(0, admin.address)).to.be.revertedWithCustomError(claim, "AccessControlUnauthorizedAccount");
    await expect(wpep.connect(admin).grantRole(await wpep.MINTER_ROLE(), admin.address))
      .to.be.revertedWithCustomError(wpep, "AccessControlUnauthorizedAccount");
  });

  it("admin changes need the timelock: not directly by the Safe, not before 48 h", async () => {
    const { claim, tl, safe, outsider } = await setup();
    await expect(claim.connect(safe).setClaimSigner(outsider.address)).to.be.revertedWithCustomError(claim, "AccessControlUnauthorizedAccount");
    const op = await viaTimelock(tl, safe, claim, "setClaimSigner", [outsider.address]);
    await time.increase(DELAY - 60n);
    await expect(op.run()).to.be.revertedWithCustomError(tl, "TimelockUnexpectedOperationState");
    await time.increase(120);
    await op.run();
    expect(await claim.claimSigner()).to.equal(outsider.address);
    // only the Safe may propose
    await expect(tl.connect(outsider).schedule(await claim.getAddress(), 0, "0x", ethers.ZeroHash, ethers.ZeroHash, DELAY))
      .to.be.revertedWithCustomError(tl, "AccessControlUnauthorizedAccount");
  });

  it("pause is immediate (Safe and guardian), unpause only through the timelock", async () => {
    const { wpep, claim, bridge, tl, guardian, safe } = await setup();
    await claim.connect(safe).pause();
    await bridge.connect(guardian).pause();
    await wpep.connect(guardian).pause();
    expect(await claim.paused()).to.equal(true);
    await expect(claim.connect(safe).unpause()).to.be.revertedWithCustomError(claim, "AccessControlUnauthorizedAccount");
    const op = await viaTimelock(tl, safe, claim, "unpause", []);
    await time.increase(DELAY);
    await op.run();
    expect(await claim.paused()).to.equal(false);
  });

  it("fee changes stay immediate for the Safe and go to the Safe", async () => {
    const { claim, bridge, safe, admin } = await setup();
    expect(await claim.feeBps()).to.equal(80);
    expect(await bridge.feeRecipient()).to.equal(safe.address);
    await claim.connect(safe).setFee(50, safe.address);
    expect(await claim.feeBps()).to.equal(50);
    await expect(bridge.connect(admin).setFee(0, admin.address)).to.be.revertedWithCustomError(bridge, "AccessControlUnauthorizedAccount");
  });

  it("minter changes on WPEP only via the timelock", async () => {
    const { wpep, tl, safe, outsider } = await setup();
    const MINTER = await wpep.MINTER_ROLE();
    const op = await viaTimelock(tl, safe, wpep, "grantRole", [MINTER, outsider.address]);
    await time.increase(DELAY);
    await op.run();
    expect(await wpep.hasRole(MINTER, outsider.address)).to.equal(true);
  });
});
