// Cold reserve keys for the wPEP 2-of-3 P2SH multisig — generated offline, never on the VPS.
//
//   npx ts-node --transpile-only scripts/pep/cold-keys.ts --network main|regtest --out DIR
//
// Writes DIR/cold-key-{1,2,3}.wif (compressed WIF, Pepecoin prefix) and DIR/cold-pubkeys.json, prints only the
// public keys. The WIF files are plaintext: DIR must be a RAM disk / offline stick, and each key goes to its own
// place right away (see deploy/pep/cold-reserve.md): 1 = PC _privat (DPAPI), 2 = tresor/paper at Marlon, 3 = macair.
// Prefixes from src/chainparams.cpp (pepecoinppc/pepecoin v1.1.0): main SECRET_KEY 158, regtest 239.
import { SigningKey, randomBytes, sha256, getBytes, concat, hexlify } from "ethers";
import * as fs from "fs";
import * as path from "path";

const SECRET_PREFIX: Record<string, number> = { main: 158, test: 241, regtest: 239 };
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58check(payload: Uint8Array): string {
  const check = getBytes(sha256(sha256(payload))).slice(0, 4);
  const bytes = concat([payload, check]);
  let n = BigInt(hexlify(bytes));
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of getBytes(bytes)) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}

export function wifFor(priv: Uint8Array, network: string): string {
  const prefix = SECRET_PREFIX[network];
  if (prefix === undefined) throw new Error(`unknown network ${network}`);
  // compressed-key flag 0x01 (multisig uses compressed pubkeys)
  return base58check(concat([new Uint8Array([prefix]), priv, new Uint8Array([1])]));
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function main() {
  const network = arg("--network") ?? "";
  const out = arg("--out");
  if (!SECRET_PREFIX[network] || !out) {
    console.error("usage: cold-keys.ts --network main|regtest --out DIR");
    process.exit(2);
  }
  fs.mkdirSync(out, { recursive: true });
  const pubkeys: string[] = [];
  for (let i = 1; i <= 3; i++) {
    const file = path.join(out, `cold-key-${i}.wif`);
    if (fs.existsSync(file)) throw new Error(`${file} exists, refusing to overwrite a key`);
    const priv = randomBytes(32);
    const pub = new SigningKey(priv).compressedPublicKey.slice(2);
    fs.writeFileSync(file, wifFor(priv, network) + "\n", { mode: 0o600 });
    pubkeys.push(pub);
  }
  const meta = { network, created: new Date().toISOString(), required: 2, pubkeys };
  fs.writeFileSync(path.join(out, "cold-pubkeys.json"), JSON.stringify(meta, null, 2));
  console.log(JSON.stringify(meta, null, 2));
}

if (require.main === module) main();
