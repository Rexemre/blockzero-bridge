import { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";
import * as dotenv from "dotenv";

dotenv.config();

// wPEP (Wrapped Pepecoin) has its own Hardhat project so the live BLOZ contracts stay untouched.
// OZ 5.6 EIP712/ShortStrings need mcopy (Cancun); BSC runs Cancun since the 2024 Tycho fork.
// Usage: npx hardhat --config hardhat.pep.config.ts test
const deployerKey = process.env.PEP_BSC_DEPLOYER_PRIVATE_KEY ?? "";

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.28",
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "cancun" },
  },
  paths: {
    sources: "./contracts/pep",
    tests: "./test/pep",
    cache: "./cache-pep",
    artifacts: "./artifacts-pep",
  },
  typechain: { outDir: "typechain-types-pep" },
  networks: {
    bscTestnet: {
      url: process.env.BSC_TESTNET_RPC_URL ?? "https://data-seed-prebsc-1-s1.bnbchain.org:8545",
      chainId: 97,
      accounts: deployerKey ? [deployerKey] : [],
    },
    bsc: {
      url: process.env.BSC_RPC_URL ?? "https://bsc-dataseed.bnbchain.org",
      chainId: 56,
      accounts: deployerKey ? [deployerKey] : [],
    },
    hardhat: { chainId: 31337, hardfork: "cancun" },
  },
};

export default config;
