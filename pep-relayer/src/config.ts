import "dotenv/config";

function num(name: string, fallback: number): number {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : Number(v);
}

function big(name: string, fallback: bigint): bigint {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : BigInt(v);
}

function flag(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  return /^(1|true|yes|on)$/i.test(v);
}

function list(name: string, fallback: string[]): string[] {
  const v = process.env[name];
  return (v === undefined ? fallback : v.split(",")).map((s) => s.trim()).filter(Boolean);
}

const PEP = 100_000_000n;

/** BSC mainnet deployment of 04.12.2026 (deployments.pep.json); deploy blocks found via eth_getLogs on the constructor events. */
export const MAINNET = {
  wPEP: "0xFb9E713401B7b9Eb60901e6528Cb59c1149Ccf3F",
  pepWrapClaim: "0x04C2D088beb6A8f96E3B12f49D858Fd3313fAe29",
  pepBridge: "0x648183BdEC71E54326B80216d64417505a4aD089",
  startBlock: 137389371n,
} as const;

export type Mode = "preview" | "live";

/**
 * preview: read-only (node + BSC scan + API), no deposit addresses, no vouchers, no payouts.
 * live: each of deposits / payouts must additionally be switched on explicitly.
 */
const mode: Mode = process.env.PEP_MODE === "live" ? "live" : "preview";

export const config = {
  mode,
  depositsEnabled: mode === "live" && flag("PEP_DEPOSITS_ENABLED", false),
  payoutsEnabled: mode === "live" && flag("PEP_PAYOUTS_ENABLED", false),
  pep: {
    rpcUrl: process.env.PEP_RPC_URL ?? "http://127.0.0.1:33873",
    rpcUser: process.env.PEP_RPC_USER ?? "",
    rpcPassword: process.env.PEP_RPC_PASSWORD ?? "",
    network: (process.env.PEP_NETWORK ?? "main") as "main" | "test" | "regtest",
    confirmations: num("PEP_CONFIRMATIONS", 60),
    /** Optional: the hot wallet is encrypted; unlocked only for a payout / keypool refill. */
    walletPassphrase: process.env.PEP_WALLET_PASSPHRASE ?? "",
    unlockSeconds: num("PEP_WALLET_UNLOCK_SECONDS", 10),
    /** Watch-only addresses of the 2-of-3 cold reserve (importaddress), counted in the reserve proof. */
    coldAddresses: list("PEP_COLD_ADDRESSES", []),
  },
  bsc: {
    chainId: num("BSC_CHAIN_ID", 56),
    rpcUrls: list("BSC_RPC_URLS", [
      "https://bsc-rpc.publicnode.com",
      "https://bsc-dataseed.bnbchain.org",
      "https://bsc-dataseed1.binance.org",
      "https://bsc-dataseed1.defibit.io",
    ]),
    rpcTimeoutMs: num("BSC_RPC_TIMEOUT_MS", 8_000),
    wPEP: (process.env.PEP_WPEP_ADDRESS ?? MAINNET.wPEP) as `0x${string}`,
    claimContract: (process.env.PEP_WRAP_CLAIM_ADDRESS ?? MAINNET.pepWrapClaim) as `0x${string}`,
    bridgeContract: (process.env.PEP_BRIDGE_ADDRESS ?? MAINNET.pepBridge) as `0x${string}`,
    startBlock: big("PEP_BSC_START_BLOCK", MAINNET.startBlock),
    /** Scans stop this many blocks behind the tip (BSC ~0.45 s blocks, load-balanced RPCs lag). */
    scanLagBlocks: big("BSC_SCAN_LAG_BLOCKS", 15n),
    /** Max blocks per eth_getLogs call / per poll. */
    logChunkBlocks: big("BSC_LOG_CHUNK_BLOCKS", 2_000n),
    /** EIP-712 voucher signer; never the admin/multisig key. Only used in live mode. */
    signerKey: (process.env.PEP_CLAIM_SIGNER_KEY ?? "") as `0x${string}` | "",
    /** Optional PAUSER_ROLE key: PepWrapClaim.pause() on reorg_after_voucher. Needs a little BNB. */
    pauserKey: (process.env.PEP_PAUSER_KEY ?? "") as `0x${string}` | "",
    maxClaimUnits: big("PEP_MAX_CLAIM_UNITS", 10_000n * PEP),
    voucherValiditySeconds: num("PEP_VOUCHER_VALIDITY_SECONDS", 72 * 3600),
  },
  minDepositUnits: big("PEP_MIN_DEPOSIT_UNITS", 10n * PEP),
  payout: {
    /** Unwraps above this are held for manual review. */
    maxUnits: big("PEP_PAYOUT_MAX_UNITS", 10_000n * PEP),
    /** Rolling 24 h payout ceiling; beyond it unwraps are held. */
    dailyUnits: big("PEP_PAYOUT_DAILY_UNITS", 50_000n * PEP),
    /** Highest PEP network fee one payout can carry: tolerance of the address+amount payment match. */
    maxNetworkFeeUnits: big("PEP_PAYOUT_MAX_FEE_UNITS", 1n * PEP),
    /** Wallet sends up to this many hours before an unwrap row was created still count as its payment. */
    matchWindowSeconds: num("PEP_PAYOUT_MATCH_WINDOW_H", 168) * 3600,
  },
  api: {
    host: process.env.PEP_API_HOST ?? "127.0.0.1",
    port: num("PEP_API_PORT", 3020),
    /** New deposit addresses per rolling hour (all users together); protects the keypool. */
    newAddressesPerHour: num("PEP_NEW_ADDRESSES_PER_HOUR", 60),
    newAddressesPerIpHour: num("PEP_NEW_ADDRESSES_PER_IP_HOUR", 5),
    allowedOrigins: list("PEP_ALLOWED_ORIGINS", ["https://bridge.bloz.org"]),
  },
  pollMs: num("PEP_POLL_MS", 15_000),
  /** Restore guard: start with the halt switch on (no vouchers, no payouts) until an operator checked the DB. */
  startHalted: flag("PEP_START_HALTED", false),
  dbPath: process.env.PEP_BRIDGE_DB_PATH ?? "data/wpep-bridge.db",
};

export type Config = typeof config;
