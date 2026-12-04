import { createHash } from "node:crypto";

/** Legacy base58check address versions (src/chainparams.cpp of pepecoinppc/pepecoin v1.1.0). */
export const PEP_VERSIONS = {
  main: { p2pkh: 56, p2sh: 22 }, // "P…" and "9…"/"A…"
  test: { p2pkh: 113, p2sh: 196 },
  regtest: { p2pkh: 111, p2sh: 196 }, // measured on a v1.1.0 -regtest node ("m…"/"n…")
} as const;

export type PepNetwork = keyof typeof PEP_VERSIONS;

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function sha256(b: Uint8Array): Buffer {
  return createHash("sha256").update(b).digest();
}

/** Decode a 25-byte base58check payload (version + hash160 + checksum); null if malformed. */
export function decodeBase58Check25(s: string): { version: number; hash160: Buffer } | null {
  if (s.length < 26 || s.length > 35) return null;
  if (s[0] === "1") return null; // leading zero byte would be dropped by the accumulator (same rule on-chain)
  let acc = 0n;
  for (const ch of s) {
    const d = ALPHABET.indexOf(ch);
    if (d < 0) return null;
    acc = acc * 58n + BigInt(d);
    if (acc >> 200n) return null;
  }
  const bytes = Buffer.from(acc.toString(16).padStart(50, "0"), "hex");
  const payload = bytes.subarray(0, 21);
  const check = sha256(sha256(payload)).subarray(0, 4);
  if (!check.equals(bytes.subarray(21, 25))) return null;
  return { version: bytes[0], hash160: Buffer.from(bytes.subarray(1, 21)) };
}

/** Same rule as PepBridge.isValidPepAddress on BSC (kept in sync by test/pep-address.test.ts). */
export function isValidPepAddress(s: string, network: PepNetwork = "main"): boolean {
  const d = decodeBase58Check25(s);
  if (!d) return false;
  const v = PEP_VERSIONS[network];
  return d.version === v.p2pkh || d.version === v.p2sh;
}
