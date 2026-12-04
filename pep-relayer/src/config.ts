import "dotenv/config";

function num(name: string, fallback: number): number {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : Number(v);
}

export const config = {
  pep: {
    rpcUrl: process.env.PEP_RPC_URL ?? "http://127.0.0.1:33873",
    rpcUser: process.env.PEP_RPC_USER ?? "",
    rpcPassword: process.env.PEP_RPC_PASSWORD ?? "",
    network: (process.env.PEP_NETWORK ?? "main") as "main" | "test",
    confirmations: num("PEP_CONFIRMATIONS", 60),
  },
  bsc: {
    chainId: num("BSC_CHAIN_ID", 97),
    claimContract: (process.env.PEP_WRAP_CLAIM_ADDRESS ?? "") as `0x${string}` | "",
    /** EIP-712 voucher signer; never the admin/multisig key. */
    signerKey: (process.env.PEP_CLAIM_SIGNER_KEY ?? "") as `0x${string}` | "",
    maxClaimUnits: BigInt(process.env.PEP_MAX_CLAIM_UNITS ?? String(100_000n * 100_000_000n)),
    voucherValiditySeconds: num("PEP_VOUCHER_VALIDITY_SECONDS", 30 * 86400),
  },
  minDepositUnits: BigInt(process.env.PEP_MIN_DEPOSIT_UNITS ?? String(10n * 100_000_000n)),
  dbPath: process.env.PEP_BRIDGE_DB_PATH ?? "data/wpep-bridge.db",
};
