/**
 * PEP amount as returned by the node: a decimal string when parsed losslessly (HttpPepRpc), a number in older fakes.
 * Always convert with pepToUnits / absUnits, never with Number().
 */
export type Amount = number | string;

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
  amount: Amount;
  vout: number;
  confirmations: number;
  blockhash?: string;
  txid: string;
}

export interface WalletTx {
  txid: string;
  amount: Amount;
  fee?: Amount;
  confirmations: number;
  comment?: string;
  /** conflicting txids (double spend); present on 1.14 wallets */
  walletconflicts?: string[];
  details?: { address?: string; category: string; amount: Amount; vout: number; fee?: Amount }[];
}

export interface ListTx {
  txid?: string;
  category: string;
  amount: Amount;
  address?: string;
  comment?: string;
  confirmations?: number;
  /** wallet receive time (unix seconds) */
  time?: number;
  fee?: Amount;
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
  getBalance(minconf: number): Promise<Amount>;
  getWalletInfo(): Promise<{ balance: Amount; unconfirmed_balance?: Amount; keypoolsize?: number; unlocked_until?: number }>;
  walletPassphrase(passphrase: string, seconds: number): Promise<void>;
  walletLock(): Promise<void>;
  keypoolRefill(size: number): Promise<void>;
  importAddress(address: string, label: string, rescan: boolean): Promise<void>;
  /** Watch-only UTXOs of the cold reserve addresses (listunspent with include watch-only). */
  listUnspent(minconf: number, addresses: string[]): Promise<{ address: string; amount: Amount; spendable: boolean; confirmations: number }[]>;
  /** All wallet UTXOs incl. the 1.14 "account" (label) field; used for the operator buffer (label reserve-buffer*). */
  listUnspentAll(minconf: number): Promise<{ txid?: string; vout?: number; address?: string; account?: string; amount: Amount; confirmations: number; spendable?: boolean }[]>;
  /** lockunspent: keep unconfirmed deposit outputs out of payout coin selection (A14). Optional in fakes. */
  lockUnspent?(unlock: boolean, outputs: { txid: string; vout: number }[]): Promise<boolean>;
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
      body: rpcBody(++this.id, method, params),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    // Lossless: amounts above 2^53 base units (~90M PEP) would be rounded by JSON.parse (audit A5)
    const text = await res.text().catch(() => "");
    type Reply = { result: T; error: { code: number; message: string } | null };
    let body: Reply | null;
    try {
      body = text ? (parseJsonLossless(text) as Reply) : null;
    } catch {
      body = null;
    }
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
  async sendToAddress(address: string, amount: string, comment: string): Promise<string> {
    // sendtoaddress "address" amount "comment" "comment_to" subtractfeefromamount; amount as an exact JSON number
    // literal with 8 decimals (never via Number(): above ~90M PEP a double is no longer exact)
    if (!/^\d+\.\d{8}$/.test(amount)) throw new Error(`sendtoaddress: amount must be an 8-decimal string, got ${amount}`);
    return this.call<string>("sendtoaddress", [address, new RawNumber(amount), comment, "", true]);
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
  lockUnspent(unlock: boolean, outputs: { txid: string; vout: number }[]) {
    return this.call<boolean>("lockunspent", [unlock, outputs]);
  }
}

/** A JSON number written verbatim into the request (exact decimal amount). */
export class RawNumber {
  constructor(readonly literal: string) {
    if (!/^-?\d+(\.\d+)?$/.test(literal)) throw new Error(`not a decimal literal: ${literal}`);
  }
}

/** JSON-RPC request body; RawNumber params become bare number literals. */
export function rpcBody(id: number, method: string, params: unknown[]): string {
  const raws: string[] = [];
  const json = JSON.stringify({ jsonrpc: "1.0", id, method, params }, (_k, v) => {
    if (v instanceof RawNumber) {
      raws.push(v.literal);
      return `@@RAWNUM${raws.length - 1}@@`;
    }
    return v;
  });
  return json.replace(/"@@RAWNUM(\d+)@@"/g, (_m, i) => raws[Number(i)]);
}

/**
 * JSON.parse that keeps every non-integer number (and every integer beyond 2^53) as its exact source text.
 * Safe integers (confirmations, heights, vout, codes) stay numbers. Number tokens inside strings are untouched.
 */
export function parseJsonLossless(text: string): unknown {
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      // copy a string token verbatim, honouring escapes
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "-" || (c >= "0" && c <= "9")) {
      const m = /^-?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i, i + 64));
      if (!m) throw new SyntaxError(`bad number at ${i}`);
      const tok = m[0];
      const isInt = !m[1] && !m[2];
      out += isInt && Number.isSafeInteger(Number(tok)) ? tok : JSON.stringify(tok);
      i += tok.length;
    } else {
      out += c;
      i++;
    }
  }
  return JSON.parse(out);
}

/** Exact decimal PEP string ("12.345", "-0.5", "1e-8" not allowed) -> signed base units. */
export function decimalToUnits(s: string): bigint {
  const m = /^(-)?(\d+)(?:\.(\d{1,8}))?$/.exec(s.trim());
  if (!m) throw new Error(`invalid PEP amount ${s}`);
  const v = BigInt(m[2]) * 100_000_000n + BigInt((m[3] ?? "").padEnd(8, "0"));
  return m[1] ? -v : v;
}

/** |amount| in base units (wallet sends and fees are negative). */
export function absUnits(amount: Amount): bigint {
  if (typeof amount === "string") {
    const v = decimalToUnits(amount);
    return v < 0n ? -v : v;
  }
  return pepToUnits(Math.abs(amount));
}

/** PEP amount (lossless string or, from fakes, a float) -> integer base units without float drift. */
export function pepToUnits(amount: Amount): bigint {
  if (typeof amount === "string") {
    const v = decimalToUnits(amount);
    if (v < 0n) throw new Error(`invalid PEP amount ${amount}`);
    return v;
  }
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
