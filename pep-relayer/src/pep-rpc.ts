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

export interface WalletTx {
  txid: string;
  amount: number;
  fee?: number;
  confirmations: number;
  comment?: string;
  /** conflicting txids (double spend); present on 1.14 wallets */
  walletconflicts?: string[];
  details?: { address?: string; category: string; amount: number; vout: number; fee?: number }[];
}

export interface ListTx {
  txid?: string;
  category: string;
  amount: number;
  address?: string;
  comment?: string;
  confirmations?: number;
  /** wallet receive time (unix seconds) */
  time?: number;
  fee?: number;
}

export interface PepRpc {
  getBlockchainInfo(): Promise<{ chain: string; blocks: number; headers: number; initialblockdownload?: boolean; verificationprogress: number; bestblockhash: string }>;
  getBlockHash(height: number): Promise<string>;
  getNewAddress(label: string): Promise<string>;
  validateAddress(address: string): Promise<{ isvalid: boolean; ismine?: boolean; isscript?: boolean; iswatchonly?: boolean }>;
  listSinceBlock(blockhash: string | null, targetConfirmations: number): Promise<{ transactions: SinceBlockTx[]; lastblock: string }>;
  getConnectionCount(): Promise<number>;
  /** null if the wallet does not know the tx (evicted from the mempool and never mined, or wallet restored). */
  getTransaction(txid: string): Promise<WalletTx | null>;
  /** Pays `amount` PEP (8-decimal string) with the network fee subtracted from the amount; returns the txid. */
  sendToAddress(address: string, amount: string, comment: string): Promise<string>;
  listTransactions(count: number, skip: number): Promise<ListTx[]>;
  /** Spendable balance of the hot wallet with `minconf` confirmations (watch-only excluded). */
  getBalance(minconf: number): Promise<number>;
  getWalletInfo(): Promise<{ balance: number; unconfirmed_balance?: number; keypoolsize?: number; unlocked_until?: number }>;
  walletPassphrase(passphrase: string, seconds: number): Promise<void>;
  walletLock(): Promise<void>;
  keypoolRefill(size: number): Promise<void>;
  importAddress(address: string, label: string, rescan: boolean): Promise<void>;
  /** Watch-only UTXOs of the cold reserve addresses (listunspent with include watch-only). */
  listUnspent(minconf: number, addresses: string[]): Promise<{ address: string; amount: number; spendable: boolean; confirmations: number }[]>;
  /** All wallet UTXOs incl. the 1.14 "account" (label) field; used for the operator buffer (label reserve-buffer*). */
  listUnspentAll(minconf: number): Promise<{ address?: string; account?: string; amount: number; confirmations: number }[]>;
}

export class RpcError extends Error {
  constructor(readonly method: string, readonly code: number | null, message: string) {
    super(`pep rpc ${method}: ${message}`);
    this.name = "RpcError";
  }
}

export class HttpPepRpc implements PepRpc {
  private id = 0;
  constructor(private url: string, private user: string, private password: string, private timeoutMs = 30_000) {}

  async call<T>(method: string, params: unknown[] = []): Promise<T> {
    const res = await fetch(this.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Basic " + Buffer.from(`${this.user}:${this.password}`).toString("base64"),
      },
      body: JSON.stringify({ jsonrpc: "1.0", id: ++this.id, method, params }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const body = (await res.json().catch(() => null)) as { result: T; error: { code: number; message: string } | null } | null;
    if (!body) throw new RpcError(method, null, `HTTP ${res.status}`);
    if (body.error) throw new RpcError(method, body.error.code, body.error.message);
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

  async getTransaction(txid: string): Promise<WalletTx | null> {
    try {
      return await this.call<WalletTx>("gettransaction", [txid, false]);
    } catch (e) {
      // -5 = RPC_INVALID_ADDRESS_OR_KEY: "Invalid or non-wallet transaction id"
      if (e instanceof RpcError && e.code === -5) return null;
      throw e;
    }
  }
  sendToAddress(address: string, amount: string, comment: string) {
    // sendtoaddress "address" amount "comment" "comment_to" subtractfeefromamount; amount as JSON number with 8 decimals
    return this.call<string>("sendtoaddress", [address, Number(amount), comment, "", true]);
  }
  listTransactions(count: number, skip: number) {
    // 1.14: listtransactions "account" count skip include_watchonly; "*" = all accounts
    return this.call<ListTx[]>("listtransactions", ["*", count, skip, false]);
  }
  getBalance(minconf: number) { return this.call<number>("getbalance", ["*", minconf, false]); }
  getWalletInfo() { return this.call<any>("getwalletinfo"); }
  async walletPassphrase(passphrase: string, seconds: number) { await this.call("walletpassphrase", [passphrase, seconds]); }
  async walletLock() { await this.call("walletlock"); }
  async keypoolRefill(size: number) { await this.call("keypoolrefill", [size]); }
  async importAddress(address: string, label: string, rescan: boolean) { await this.call("importaddress", [address, label, rescan]); }
  listUnspent(minconf: number, addresses: string[]) {
    return this.call<any[]>("listunspent", [minconf, 9_999_999, addresses]);
  }
  listUnspentAll(minconf: number) {
    return this.call<any[]>("listunspent", [minconf, 9_999_999]);
  }
}

/** PEP amounts arrive as JSON floats; convert to integer base units without float drift. */
export function pepToUnits(amount: number): bigint {
  if (!Number.isFinite(amount) || amount < 0) throw new Error(`invalid PEP amount ${amount}`);
  // above 2^53 base units (~90M PEP) a JSON number is no longer exact
  if (!Number.isSafeInteger(Math.round(amount * 1e8))) throw new Error(`PEP amount too large for exact parsing: ${amount}`);
  const [i, f = ""] = amount.toFixed(8).split(".");
  return BigInt(i) * 100_000_000n + BigInt(f.padEnd(8, "0"));
}

/** Base units -> 8-decimal PEP string for RPC calls ("12.34500000"). */
export function unitsToPep(units: bigint): string {
  if (units < 0n) throw new Error("negative amount");
  const s = units.toString().padStart(9, "0");
  return `${s.slice(0, -8)}.${s.slice(-8)}`;
}
