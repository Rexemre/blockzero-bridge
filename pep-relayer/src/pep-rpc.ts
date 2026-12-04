/**
 * Minimal JSON-RPC client for Pepecoin Core v1.1.0 (Dogecoin 1.14 lineage).
 * Only uses calls that exist in that version: no createwallet/getaddressinfo/bech32 like the BLOZ adapter.
 */
export interface SinceBlockTx {
  address?: string;
  /** Dogecoin 1.14 reports the label as "account" (deprecated), newer cores as "label". */
  account?: string;
  label?: string;
  category: "send" | "receive" | "generate" | "immature" | "orphan";
  amount: number;
  vout: number;
  confirmations: number;
  blockhash?: string;
  txid: string;
}

export interface PepRpc {
  getBlockchainInfo(): Promise<{ chain: string; blocks: number; headers: number; initialblockdownload?: boolean; verificationprogress: number; bestblockhash: string }>;
  getBlockHash(height: number): Promise<string>;
  getNewAddress(label: string): Promise<string>;
  validateAddress(address: string): Promise<{ isvalid: boolean; ismine?: boolean; isscript?: boolean }>;
  listSinceBlock(blockhash: string | null, targetConfirmations: number): Promise<{ transactions: SinceBlockTx[]; lastblock: string }>;
  getConnectionCount(): Promise<number>;
}

export class HttpPepRpc implements PepRpc {
  private id = 0;
  constructor(private url: string, private user: string, private password: string) {}

  async call<T>(method: string, params: unknown[] = []): Promise<T> {
    const res = await fetch(this.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Basic " + Buffer.from(`${this.user}:${this.password}`).toString("base64"),
      },
      body: JSON.stringify({ jsonrpc: "1.0", id: ++this.id, method, params }),
    });
    const body = (await res.json().catch(() => null)) as { result: T; error: { message: string } | null } | null;
    if (!body) throw new Error(`pep rpc ${method}: HTTP ${res.status}`);
    if (body.error) throw new Error(`pep rpc ${method}: ${body.error.message}`);
    return body.result;
  }

  getBlockchainInfo() { return this.call<any>("getblockchaininfo"); }
  getBlockHash(height: number) { return this.call<string>("getblockhash", [height]); }
  /** Dogecoin 1.14: the first argument is the (deprecated) account, used here as label. */
  getNewAddress(label: string) { return this.call<string>("getnewaddress", [label]); }
  validateAddress(address: string) { return this.call<any>("validateaddress", [address]); }
  listSinceBlock(blockhash: string | null, targetConfirmations: number) {
    return this.call<any>("listsinceblock", [blockhash ?? "", targetConfirmations, false]);
  }
  getConnectionCount() { return this.call<number>("getconnectioncount"); }
}

/** PEP amounts arrive as JSON floats; convert to integer base units without float drift. */
export function pepToUnits(amount: number): bigint {
  if (!Number.isFinite(amount) || amount < 0) throw new Error(`invalid PEP amount ${amount}`);
  // above 2^53 base units (~90M PEP) a JSON number is no longer exact
  if (!Number.isSafeInteger(Math.round(amount * 1e8))) throw new Error(`PEP amount too large for exact parsing: ${amount}`);
  const [i, f = ""] = amount.toFixed(8).split(".");
  return BigInt(i) * 100_000_000n + BigInt(f.padEnd(8, "0"));
}
