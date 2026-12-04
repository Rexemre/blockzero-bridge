import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

const PEP = 10n ** 8n;
const FEE_BPS = 80; // 0.8 % (Marlon 04.12.2026)
// Shared vector with pep-relayer/test/voucher.test.ts
const VECTOR_TXID = "0x" + "11".repeat(32);
const VECTOR_VOUT = 1;
const VECTOR_WRAP_ID = "0xef8c84a9ad8ecdda9e031ceac2191d129ce83252ce1048241aac92312f3378dd";

const ADDR = {
  p2pkh: "PcTz35ubZVG31DGibMAXRNd8vEM8mu9Cii",
  p2sh: "9vyUZPmoRMWFCUXmm5qgw7NPX5b4aiRABc",
  testnet: "nYjNAGu22mfycvDezG9h4X8ynz2uKaoYPb",
  bitcoin: "15YCu1DToPJyCwTsDrWgGMP5fyvJw9N3VF",
  dogecoin: "D9gJSGA76oDFjweTxSWEp7YgZ7ecJZhGeU",
};

async function deploy() {
  const [admin, pauser, signer, alice, bob, treasury, feeManager] = await ethers.getSigners();
  const wpep = await (await ethers.getContractFactory("WPEP")).deploy(admin.address, pauser.address);
  const claim = await (await ethers.getContractFactory("PepWrapClaim")).deploy(
    await wpep.getAddress(), signer.address, admin.address, pauser.address, 1000n * PEP, 5000n * PEP,
    feeManager.address, FEE_BPS, treasury.address,
  );
  const bridge = await (await ethers.getContractFactory("PepBridge")).deploy(
    await wpep.getAddress(), admin.address, pauser.address, 56, 22, 10n * PEP, feeManager.address, FEE_BPS, treasury.address,
  );
  await wpep.connect(admin).grantRole(await wpep.MINTER_ROLE(), await claim.getAddress());
  return { wpep, claim, bridge, admin, pauser, signer, alice, bob, treasury, feeManager };
}

async function voucher(claim: any, signer: any, to: string, amount: bigint, txid: string, vout: number, deadline: number) {
  const net = await ethers.provider.getNetwork();
  const wrapId = await claim.wrapIdFor(txid, vout);
  return signer.signTypedData(
    { name: "PepWrapClaim", version: "1", chainId: net.chainId, verifyingContract: await claim.getAddress() },
    {
      Claim: [
        { name: "to", type: "address" },
        { name: "amount", type: "uint256" },
        { name: "wrapId", type: "bytes32" },
        { name: "deadline", type: "uint256" },
      ],
    },
    { to, amount, wrapId, deadline },
  );
}

describe("WPEP", () => {
  it("has 8 decimals and the admin is not a minter", async () => {
    const { wpep, admin } = await deploy();
    expect(await wpep.decimals()).to.equal(8);
    expect(await wpep.symbol()).to.equal("wPEP");
    await expect(wpep.connect(admin).mint(admin.address, 1n)).to.be.revertedWithCustomError(
      wpep, "AccessControlUnauthorizedAccount",
    );
  });

  it("pauser can pause, only admin can unpause", async () => {
    const { wpep, pauser, admin } = await deploy();
    await wpep.connect(pauser).pause();
    await expect(wpep.connect(pauser).unpause()).to.be.revertedWithCustomError(wpep, "AccessControlUnauthorizedAccount");
    await wpep.connect(admin).unpause();
  });
});

describe("PepWrapClaim", () => {
  it("wrapId = keccak256(txid, vout) matches the relayer vector", async () => {
    const { claim } = await deploy();
    const expected = ethers.solidityPackedKeccak256(["bytes32", "uint32"], [VECTOR_TXID, VECTOR_VOUT]);
    expect(await claim.wrapIdFor(VECTOR_TXID, VECTOR_VOUT)).to.equal(expected);
    expect(expected).to.equal(VECTOR_WRAP_ID);
  });

  it("mints once per deposit output with a valid voucher, 0.8 % fee to treasury", async () => {
    const { wpep, claim, signer, alice, treasury } = await deploy();
    const deadline = (await time.latest()) + 3600;
    const sig = await voucher(claim, signer, alice.address, 100n * PEP, VECTOR_TXID, 0, deadline);
    await expect(claim.connect(alice).claim(alice.address, 100n * PEP, VECTOR_TXID, 0, deadline, sig))
      .to.emit(claim, "WrapClaimed").withArgs(await claim.wrapIdFor(VECTOR_TXID, 0), alice.address, 100n * PEP, 80_000_000n);
    expect(await wpep.balanceOf(alice.address)).to.equal(100n * PEP - 80_000_000n); // 99.2 wPEP
    expect(await wpep.balanceOf(treasury.address)).to.equal(80_000_000n); // 0.8 wPEP
    expect(await wpep.totalSupply()).to.equal(100n * PEP); // still 1:1 with the 100 PEP deposit
    await expect(claim.connect(alice).claim(alice.address, 100n * PEP, VECTOR_TXID, 0, deadline, sig))
      .to.be.revertedWith("claimed");
  });

  it("rejects wrong caller, expired, foreign signer, tampered amount or output", async () => {
    const { claim, signer, alice, bob } = await deploy();
    const deadline = (await time.latest()) + 3600;
    const sig = await voucher(claim, signer, alice.address, 5n * PEP, VECTOR_TXID, 2, deadline);
    await expect(claim.connect(bob).claim(alice.address, 5n * PEP, VECTOR_TXID, 2, deadline, sig)).to.be.revertedWith("wrong caller");
    await expect(claim.connect(alice).claim(alice.address, 6n * PEP, VECTOR_TXID, 2, deadline, sig)).to.be.revertedWith("bad sig");
    await expect(claim.connect(alice).claim(alice.address, 5n * PEP, VECTOR_TXID, 3, deadline, sig)).to.be.revertedWith("bad sig");
    const forged = await voucher(claim, bob, alice.address, 5n * PEP, VECTOR_TXID, 2, deadline);
    await expect(claim.connect(alice).claim(alice.address, 5n * PEP, VECTOR_TXID, 2, deadline, forged)).to.be.revertedWith("bad sig");
    await time.increase(3601);
    await expect(claim.connect(alice).claim(alice.address, 5n * PEP, VECTOR_TXID, 2, deadline, sig)).to.be.revertedWith("expired");
  });

  it("enforces per-claim max and the fixed 24 h window cap", async () => {
    const { claim, signer, alice } = await deploy();
    const deadline = (await time.latest()) + 86400 * 3;
    const big = await voucher(claim, signer, alice.address, 1001n * PEP, VECTOR_TXID, 9, deadline);
    await expect(claim.connect(alice).claim(alice.address, 1001n * PEP, VECTOR_TXID, 9, deadline, big)).to.be.revertedWith("above max claim");
    for (let v = 10; v < 15; v++) {
      const s = await voucher(claim, signer, alice.address, 1000n * PEP, VECTOR_TXID, v, deadline);
      await claim.connect(alice).claim(alice.address, 1000n * PEP, VECTOR_TXID, v, deadline, s);
    }
    const over = await voucher(claim, signer, alice.address, 1n * PEP, VECTOR_TXID, 15, deadline);
    await expect(claim.connect(alice).claim(alice.address, 1n * PEP, VECTOR_TXID, 15, deadline, over)).to.be.revertedWith("daily cap");
    await time.increase(86400);
    await claim.connect(alice).claim(alice.address, 1n * PEP, VECTOR_TXID, 15, deadline, over);
  });

  it("pause and signer rotation are role-gated", async () => {
    const { claim, admin, pauser, signer, alice, bob } = await deploy();
    await expect(claim.connect(alice).setClaimSigner(bob.address)).to.be.revertedWithCustomError(claim, "AccessControlUnauthorizedAccount");
    await claim.connect(pauser).pause();
    const deadline = (await time.latest()) + 3600;
    const sig = await voucher(claim, signer, alice.address, PEP, VECTOR_TXID, 20, deadline);
    await expect(claim.connect(alice).claim(alice.address, PEP, VECTOR_TXID, 20, deadline, sig)).to.be.revertedWithCustomError(claim, "EnforcedPause");
    await claim.connect(admin).unpause();
    await claim.connect(admin).setClaimSigner(bob.address);
    await expect(claim.connect(alice).claim(alice.address, PEP, VECTOR_TXID, 20, deadline, sig)).to.be.revertedWith("bad sig");
  });
});

describe("PepBridge", () => {
  it("validates Pepecoin mainnet addresses fully on-chain", async () => {
    const { bridge } = await deploy();
    expect(await bridge.isValidPepAddress(ADDR.p2pkh)).to.equal(true);
    expect(await bridge.isValidPepAddress(ADDR.p2sh)).to.equal(true);
    const bad = [
      ADDR.testnet, ADDR.bitcoin, ADDR.dogecoin, "",
      ADDR.p2pkh.slice(0, -1) + "j", // checksum broken
      ADDR.p2pkh.replace("Cii", "C11"), // typo in the last characters
      ADDR.p2pkh.replace("c", "l"), // 'l' is not base58
      ADDR.p2pkh + "1", // too long for 25 bytes
      ADDR.p2pkh.slice(0, 20),
      "1PYZwHhaL8w15Wc9dmjWjcVjhD4roNXzhCJ", // leading "1" = extra zero byte
      "1" + ADDR.p2pkh,
    ];
    for (const a of bad) {
      expect(await bridge.isValidPepAddress(a), a).to.equal(false);
    }
  });

  it("burns wPEP and emits UnwrapRequested; rejects invalid address before burning", async () => {
    const { wpep, claim, bridge, signer, alice, treasury } = await deploy();
    const deadline = (await time.latest()) + 3600;
    const sig = await voucher(claim, signer, alice.address, 50n * PEP, VECTOR_TXID, 30, deadline);
    await claim.connect(alice).claim(alice.address, 50n * PEP, VECTOR_TXID, 30, deadline, sig); // alice 49.6, treasury 0.4
    await wpep.connect(alice).approve(await bridge.getAddress(), 50n * PEP);

    await expect(bridge.connect(alice).unwrap(20n * PEP, ADDR.dogecoin)).to.be.revertedWith("invalid PEP address");
    await expect(bridge.connect(alice).unwrap(5n * PEP, ADDR.p2pkh)).to.be.revertedWith("below min");
    const tx = await bridge.connect(alice).unwrap(20n * PEP, ADDR.p2pkh);
    // 20 wPEP gross: 0.16 fee to treasury, 19.84 burned and paid out as PEP
    await expect(tx).to.emit(bridge, "UnwrapRequested").withArgs(0, alice.address, 20n * PEP - 16_000_000n, 16_000_000n, ADDR.p2pkh);
    console.log("      unwrap gas:", (await tx.wait())!.gasUsed.toString());
    expect(await wpep.balanceOf(alice.address)).to.equal(4960_000_000n - 20n * PEP);
    expect(await wpep.balanceOf(treasury.address)).to.equal(40_000_000n + 16_000_000n);
    expect(await wpep.totalSupply()).to.equal(50n * PEP - (20n * PEP - 16_000_000n)); // only the net payout is burned
    expect(await bridge.nextUnwrapId()).to.equal(1);
  });
});

describe("Bridge fee", () => {
  it("has 0.8 % default, rounds down, and only FEE_MANAGER_ROLE can change it", async () => {
    const { claim, bridge, admin, alice, treasury } = await deploy();
    expect(await claim.feeBps()).to.equal(80);
    expect(await bridge.feeOf(1000n)).to.equal(8n);
    expect(await bridge.feeOf(124n)).to.equal(0n); // rounds down in favour of the user
    await expect(bridge.connect(alice).setFee(0, treasury.address)).to.be.revertedWithCustomError(bridge, "AccessControlUnauthorizedAccount");
    // the (timelocked) default admin does not hold the fee role
    await expect(claim.connect(admin).setFee(0, treasury.address)).to.be.revertedWithCustomError(claim, "AccessControlUnauthorizedAccount");
  });

  it("changes immediately (no timelock) and without a 3 % cap, on both contracts", async () => {
    const { claim, bridge, feeManager, alice, treasury } = await deploy();
    await expect(claim.connect(feeManager).setFee(5000, alice.address)).to.emit(claim, "FeeChanged").withArgs(5000, alice.address);
    expect(await claim.feeBps()).to.equal(5000); // 50 %, effective in the same block
    expect(await claim.feeRecipient()).to.equal(alice.address);
    await bridge.connect(feeManager).setFee(10_000, treasury.address); // 100 %
    expect(await bridge.feeOf(1000n)).to.equal(1000n);
    await bridge.connect(feeManager).setFee(0, treasury.address);
    expect(await bridge.feeOf(10n ** 10n)).to.equal(0n);
  });

  it("only rejects above 100 % (would underflow) and a zero recipient", async () => {
    const { claim, feeManager, treasury } = await deploy();
    await expect(claim.connect(feeManager).setFee(10_001, treasury.address)).to.be.revertedWith("fee above 100%");
    await expect(claim.connect(feeManager).setFee(80, ethers.ZeroAddress)).to.be.revertedWith("zero addr");
  });

  it("a raised fee is applied to the next unwrap right away", async () => {
    const { wpep, claim, bridge, signer, alice, feeManager, treasury } = await deploy();
    const amount = 100n * PEP;
    const dl = (await time.latest()) + 3600;
    const sig = await voucher(claim, signer, alice.address, amount, VECTOR_TXID, VECTOR_VOUT, dl);
    await claim.connect(alice).claim(alice.address, amount, VECTOR_TXID, VECTOR_VOUT, dl, sig);
    await bridge.connect(feeManager).setFee(1000, treasury.address); // 10 %
    await wpep.connect(alice).approve(await bridge.getAddress(), 20n * PEP);
    await bridge.connect(alice).unwrap(20n * PEP, ADDR.p2pkh);
    expect(await wpep.balanceOf(treasury.address)).to.equal(80_000_000n + 2n * PEP); // wrap fee 0.8 + 10 % of 20
  });
});

describe("Timelock governance", () => {
  it("minter grant goes through a 48 h TimelockController owned by the multisig", async () => {
    const [multisig, pauser] = await ethers.getSigners();
    const delay = 48 * 3600;
    const tl = await (await ethers.getContractFactory("TimelockControllerHarness")).deploy(
      delay, [multisig.address], [multisig.address], ethers.ZeroAddress,
    );
    const wpep = await (await ethers.getContractFactory("WPEP")).deploy(await tl.getAddress(), pauser.address);
    const data = wpep.interface.encodeFunctionData("grantRole", [await wpep.MINTER_ROLE(), pauser.address]);
    const salt = ethers.id("grant-minter");
    await tl.connect(multisig).schedule(await wpep.getAddress(), 0, data, ethers.ZeroHash, salt, delay);
    await expect(tl.connect(multisig).execute(await wpep.getAddress(), 0, data, ethers.ZeroHash, salt)).to.be.reverted;
    await time.increase(delay);
    await tl.connect(multisig).execute(await wpep.getAddress(), 0, data, ethers.ZeroHash, salt);
    expect(await wpep.hasRole(await wpep.MINTER_ROLE(), pauser.address)).to.equal(true);
  });
});
