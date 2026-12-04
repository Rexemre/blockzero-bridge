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

/**
 * "No limit" (Marlon 04.12.2026: no per-deposit / per-day limits). Same value as the on-chain setLimits(maxClaim,
 * dailyCap) of the live switch: 2^128 - 1 base units; mintedInWindow + amount stays far below 2^256 (no overflow).
 */
export const UNLIMITED = (1n << 128n) - 1n;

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
    /** Depth by amount (audit A8), PEP amounts: below 100k 60, below 1M 120, below 10M 360, above 720. */
    confirmationTiers: process.env.PEP_CONFIRMATION_TIERS ?? "100000:60,1000000:120,10000000:360,*:720",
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
    /** PAUSER_ROLE key: pauses on every halt. Mandatory in live mode (audit A6), with at least `pauserMinWei` BNB. */
    pauserKey: (process.env.PEP_PAUSER_KEY ?? "") as `0x${string}` | "",
    pauserMinWei: BigInt(Math.round(Number(process.env.PEP_PAUSER_MIN_BNB ?? "0.001") * 1e9)) * 1_000_000_000n,
    /** Local ceiling on top of the contract's maxClaimAmount (read every cycle); default: none. */
    maxClaimUnits: big("PEP_MAX_CLAIM_UNITS", UNLIMITED),
    /**
     * Governance watch (audit A1/A7): anything else on-chain halts + pauses. Admins = accounts allowed to receive
     * DEFAULT_ADMIN / FEE_MANAGER (add the timelock/safe here before the handover).
     */
    expected: {
      feeBps: num("PEP_EXPECTED_FEE_BPS", 80),
      feeRecipient: (process.env.PEP_EXPECTED_FEE_RECIPIENT ?? "0x05099631D705210ab9B62fd696111A27446e1117").toLowerCase(),
      admins: list("PEP_EXPECTED_ADMINS", ["0x05099631D705210ab9B62fd696111A27446e1117"]).map((a) => a.toLowerCase()),
      /** Optional: halt if the on-chain maxClaimAmount / dailyMintCap rises above these (unset = not checked). */
      maxClaimUnits: process.env.PEP_EXPECTED_MAX_CLAIM_UNITS ? BigInt(process.env.PEP_EXPECTED_MAX_CLAIM_UNITS) : null,
      dailyCapUnits: process.env.PEP_EXPECTED_DAILY_CAP_UNITS ? BigInt(process.env.PEP_EXPECTED_DAILY_CAP_UNITS) : null,
    },
    voucherValiditySeconds: num("PEP_VOUCHER_VALIDITY_SECONDS", 72 * 3600),
  },
  minDepositUnits: big("PEP_MIN_DEPOSIT_UNITS", 10n * PEP),
  payout: {
    /** Unwraps above this are held for manual review (default: no limit, Marlon 04.12.2026). */
    maxUnits: big("PEP_PAYOUT_MAX_UNITS", UNLIMITED),
    /** Rolling 24 h payout ceiling; beyond it unwraps are held (default: no limit). */
    dailyUnits: big("PEP_PAYOUT_DAILY_UNITS", UNLIMITED),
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
  /** Reserve shortfall duration before the automatic halt + pause (audit B2: own sweeps in flight dip briefly). */
  undercoverHaltMinutes: num("PEP_UNDERCOVER_HALT_MIN", 15),
  /** Restore guard: start with the halt switch on (no vouchers, no payouts) until an operator checked the DB. */
  startHalted: flag("PEP_START_HALTED", false),
  /** A20: allow `serve` to create a fresh DB although the wallet already has transactions (after a deliberate reset). */
  initDb: flag("PEP_INIT_DB", false),
  dbPath: process.env.PEP_BRIDGE_DB_PATH ?? "data/wpep-bridge.db",
};

export type Config = typeof config;
