/* wPEP bridge page (bridge.bloz.org/pep). Talks to the wpep-relayer API (/api/pep/*) and the BSC contracts.
 * All API data is rendered with textContent (never innerHTML). Amounts are integer base units (1e-8 PEP) as BigInt. */
(function () {
  "use strict";

  var API = "/api/pep";
  var DECIMALS = 8;
  var BSC = {
    chainId: 56,
    hex: "0x38",
    params: {
      chainId: "0x38",
      chainName: "BNB Smart Chain",
      nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 },
      rpcUrls: ["https://bsc-dataseed.bnbchain.org"],
      blockExplorerUrls: ["https://bscscan.com"],
    },
  };
  /* Pinned contract addresses (BSC 56). They are the only addresses this page ever sends a transaction to or reads from.
   * /api/pep/status is only compared against them: any difference shows a visible error and switches every action off. */
  var PINNED = Object.freeze({
    wPEP: "0xFb9E713401B7b9Eb60901e6528Cb59c1149Ccf3F",
    pepWrapClaim: "0x04C2D088beb6A8f96E3B12f49D858Fd3313fAe29",
    pepBridge: "0x648183BdEC71E54326B80216d64417505a4aD089",
  });
  var WPEP_IMAGE = "https://bridge.bloz.org/pep/wpep-logo-200.png";
  /* Public BSC RPCs (CORS open) for read-only contract values: fee and optional limits. */
  var BSC_RPCS = ["https://bsc-dataseed.bnbchain.org", "https://bsc-dataseed1.defibit.io"];
  var SEL = {
    feeBps: "0x24a9d853",
    maxClaimAmount: "0xaeef6439",
    dailyMintCap: "0x2832bcb5",
    minUnwrapAmount: "0x878e0b3b",
  };
  /* A limit at or above this (1e9 PEP) counts as "no limit" and is not shown. */
  var NO_LIMIT_UNITS = 100000000000000000n;
  var PEP_EXPLORER_ADDR = "https://pepeblocks.com/address/";
  var PEP_EXPLORER_TX = "https://pepeblocks.com/tx/";

  var ERC20_ABI = [
    "function balanceOf(address) view returns (uint256)",
    "function allowance(address,address) view returns (uint256)",
    "function approve(address,uint256) returns (bool)",
  ];
  var CLAIM_ABI = [
    "function claim(address to,uint256 amount,bytes32 pepTxid,uint32 vout,uint256 deadline,bytes signature)",
    "function claimed(bytes32) view returns (bool)",
  ];
  var BRIDGE_ABI = [
    "function unwrap(uint256 amount,string pepAddress)",
    "function isValidPepAddress(string) view returns (bool)",
  ];

  var state = {
    status: null,
    reserve: null,
    apiOk: true,
    account: null,
    provider: null,
    signer: null,
    wpepBalance: null,
    accountData: null,
    busy: false,
    /* values read straight from the contracts (null = not read yet / RPC unreachable) */
    chain: { wrapFeeBps: null, unwrapFeeBps: null, maxClaimUnits: null, dailyMintCapUnits: null, minUnwrapUnits: null },
  };

  function $(id) { return document.getElementById(id); }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }

  function big(v) {
    try { return BigInt(v); } catch (e) { return 0n; }
  }

  /** 1234567800 -> "12.345678" (trailing zeros trimmed, thousands separators). */
  function fmt(units, maxDecimals) {
    var u = big(units);
    var neg = u < 0n;
    if (neg) u = -u;
    var whole = (u / 100000000n).toString();
    var frac = (u % 100000000n).toString().padStart(8, "0");
    if (maxDecimals !== undefined) frac = frac.slice(0, maxDecimals);
    frac = frac.replace(/0+$/, "");
    whole = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return (neg ? "-" : "") + whole + (frac ? "." + frac : "");
  }

  function parseUnits(text) {
    var t = String(text || "").trim().replace(/,/g, "");
    if (!/^\d+(\.\d{0,8})?$/.test(t)) return null;
    var parts = t.split(".");
    return BigInt(parts[0]) * 100000000n + BigInt((parts[1] || "").padEnd(8, "0"));
  }

  /** Fee in basis points: the contract value (PepWrapClaim for wrap, PepBridge for unwrap) first, then the API, then 80. */
  function feeBps(kind) {
    var c = kind === "unwrap" ? state.chain.unwrapFeeBps : state.chain.wrapFeeBps;
    if (c !== null) return c;
    var s = state.status;
    return s && s.feeBps !== null && s.feeBps !== undefined && Number.isFinite(Number(s.feeBps)) ? BigInt(s.feeBps) : 80n;
  }

  function feeOf(units, kind) {
    return (units * feeBps(kind)) / 10000n;
  }

  function pctText(kind) {
    return (Number(feeBps(kind)) / 100).toString() + "%";
  }

  function feeBothText() {
    var w = pctText("wrap"), u = pctText("unwrap");
    return w === u ? w : w + " (wrap) / " + u + " (unwrap)";
  }

  function short(s) {
    s = String(s || "");
    return s.length > 18 ? s.slice(0, 10) + "…" + s.slice(-6) : s;
  }

  /** Always the pinned addresses: the API is only compared against them, never trusted for where to send a tx. */
  function contracts() {
    return { wPEP: PINNED.wPEP, pepWrapClaim: PINNED.pepWrapClaim, pepBridge: PINNED.pepBridge };
  }

  /** List of differences between the API and the pinned values (empty = all good). The API value is never used. */
  function mismatches() {
    var b = (state.status && state.status.bsc) || {};
    var out = [];
    ["wPEP", "pepWrapClaim", "pepBridge"].forEach(function (k) {
      if (b[k] && String(b[k]).toLowerCase() !== PINNED[k].toLowerCase()) {
        out.push(k + ": service " + String(b[k]).slice(0, 42) + ", expected " + PINNED[k]);
      }
    });
    if (b.chainId !== undefined && b.chainId !== null && Number(b.chainId) !== BSC.chainId) {
      out.push("chain: service " + String(b.chainId).slice(0, 12) + ", expected " + BSC.chainId);
    }
    return out;
  }

  function addressMismatch() {
    return mismatches().length > 0;
  }

  function apiLimits() {
    return (state.status && state.status.limits) || {};
  }

  /** A real limit (positive and below NO_LIMIT_UNITS) or null. */
  function realLimit(v) {
    if (v === null || v === undefined || v === "") return null;
    var b = big(v);
    return b > 0n && b < NO_LIMIT_UNITS ? b : null;
  }

  /** Smallest real limit of the given candidates (contract value, API value), or null when none is set. */
  function minLimit() {
    var best = null;
    for (var i = 0; i < arguments.length; i++) {
      var v = realLimit(arguments[i]);
      if (v !== null && (best === null || v < best)) best = v;
    }
    return best;
  }

  /** Effective limits: minimums from contract/API; maximum and daily cap only when a real one is reported. */
  function limits() {
    var l = apiLimits();
    var c = state.chain;
    return {
      confirmations: l.confirmations || 60,
      minDepositUnits: realLimit(l.minDepositUnits),
      minUnwrapUnits: c.minUnwrapUnits !== null ? c.minUnwrapUnits : (l.minUnwrapUnits ? big(l.minUnwrapUnits) : null),
      maxClaimUnits: minLimit(c.maxClaimUnits, l.maxClaimUnits),
      dailyMintCapUnits: minLimit(c.dailyMintCapUnits, l.dailyMintCapUnits),
    };
  }

  function isHalted() {
    return !!(state.status && state.status.halted && state.status.halted.active);
  }

  function bscFlag(k) {
    return !!(state.status && state.status.bsc && state.status.bsc[k] === true);
  }

  function depositsOpen() {
    var s = state.status;
    return !!(s && s.mode === "live" && s.depositsEnabled && !isHalted() && state.apiOk && !addressMismatch());
  }

  function actionsAllowed() {
    return !!(state.status && state.apiOk && !isHalted() && !addressMismatch());
  }

  function claimAllowed() {
    return actionsAllowed() && !bscFlag("claimPaused");
  }

  function unwrapAllowed() {
    return actionsAllowed() && !bscFlag("bridgePaused");
  }

  /** Neutral pause text, or null when nothing is paused. Preview mode has its own banner. */
  function pauseText() {
    var s = state.status;
    if (!s || !state.apiOk || addressMismatch()) return null;
    if (isHalted()) return "Wrap, claim and unwrap are paused for a short check. Deposits and unwraps already made are recorded and processed afterwards.";
    if (s.mode !== "live") return null;
    var parts = [];
    if (!s.depositsEnabled) parts.push("New deposit addresses are paused for the moment; please do not send PEP until they reopen.");
    if (bscFlag("claimPaused")) parts.push("Claiming is paused; open vouchers are re-issued automatically after the pause.");
    if (bscFlag("bridgePaused")) parts.push("Unwrapping is paused.");
    else if (!s.payoutsEnabled) parts.push("Unwraps are recorded on BSC and paid out as soon as payouts resume.");
    return parts.length ? parts.join(" ") : null;
  }

  /* ---------------- contract reads (read-only, public RPC) ---------------- */

  async function rpcCall(to, data) {
    var last = null;
    for (var i = 0; i < BSC_RPCS.length; i++) {
      try {
        var res = await fetch(BSC_RPCS[i], {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: to, data: data }, "latest"] }),
          cache: "no-store",
        });
        var j = await res.json();
        if (j && typeof j.result === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(j.result)) return BigInt(j.result);
        last = new Error("bad rpc answer");
      } catch (e) {
        last = e;
      }
    }
    throw last || new Error("rpc unreachable");
  }

  async function loadChain() {
    var c = contracts();
    function read(to, sel) { return rpcCall(to, sel).catch(function () { return null; }); }
    var r = await Promise.all([
      read(c.pepWrapClaim, SEL.feeBps),
      read(c.pepBridge, SEL.feeBps),
      read(c.pepWrapClaim, SEL.maxClaimAmount),
      read(c.pepWrapClaim, SEL.dailyMintCap),
      read(c.pepBridge, SEL.minUnwrapAmount),
    ]);
    function bps(v) { return v !== null && v <= 10000n ? v : null; }
    state.chain = {
      wrapFeeBps: bps(r[0]),
      unwrapFeeBps: bps(r[1]),
      maxClaimUnits: r[2],
      dailyMintCapUnits: r[3],
      minUnwrapUnits: r[4],
    };
    renderStatus();
  }

  async function api(path, opts) {
    var res = await fetch(API + path, Object.assign({ headers: { "content-type": "application/json" }, cache: "no-store" }, opts || {}));
    var body = null;
    try { body = await res.json(); } catch (e) { body = null; }
    if (!res.ok) {
      var err = new Error((body && body.error) || ("HTTP " + res.status));
      err.status = res.status;
      err.body = body;
      throw err;
    }
    return body;
  }

  /* ---------------- status + reserve ---------------- */

  async function loadStatus() {
    try {
      state.status = await api("/status");
      state.apiOk = true;
    } catch (e) {
      state.apiOk = false;
    }
    renderStatus();
  }

  async function loadReserve() {
    try {
      state.reserve = await api("/reserve");
    } catch (e) {
      state.reserve = null;
    }
    renderReserve();
  }

  function renderStatus() {
    var s = state.status;
    var mm = mismatches();
    $("banner-api").hidden = state.apiOk;
    $("banner-mismatch").hidden = !mm.length;
    $("mismatch-detail").textContent = mm.join("; ");
    var pause = pauseText();
    $("banner-paused").hidden = !pause;
    if (pause) $("paused-detail").textContent = pause;
    $("banner-preview").hidden = !(s && state.apiOk && !isHalted() && !mm.length && s.mode === "preview");

    var l = limits();
    var conf = l.confirmations;
    $("badge-conf").textContent = conf;
    $("w-conf").textContent = conf;
    document.querySelectorAll(".conf-text").forEach(function (n) { n.textContent = conf; });
    $("badge-fee").textContent = feeBothText();
    document.querySelectorAll(".fee-bps-text").forEach(function (n) { n.textContent = feeBothText(); });
    document.querySelectorAll(".fee-wrap-text").forEach(function (n) { n.textContent = pctText("wrap"); });
    var fromChain = state.chain.wrapFeeBps !== null && state.chain.unwrapFeeBps !== null;
    $("fee-source").textContent = fromChain
      ? "Read live from the contracts: wrap " + pctText("wrap") + " (PepWrapClaim.feeBps = " + feeBps("wrap") + "), unwrap " +
        pctText("unwrap") + " (PepBridge.feeBps = " + feeBps("unwrap") + ")."
      : "";
    if (l.minDepositUnits) $("w-min").textContent = fmt(l.minDepositUnits);
    // #u-min only exists until validateUnwrap() rewrites the estimate line (which then shows the minimum itself)
    if (l.minUnwrapUnits !== null && $("u-min")) $("u-min").textContent = fmt(l.minUnwrapUnits);
    $("w-max-text").textContent = l.maxClaimUnits ? ", maximum " + fmt(l.maxClaimUnits) + " PEP per deposit" : "";
    $("deposit-max-text").textContent = l.maxClaimUnits ? " or above the maximum of " + fmt(l.maxClaimUnits) + " PEP" : "";
    var rails = [];
    if (l.maxClaimUnits) rails.push("at most " + fmt(l.maxClaimUnits) + " wPEP per deposit");
    if (l.dailyMintCapUnits) rails.push("at most " + fmt(l.dailyMintCapUnits) + " wPEP minted per day for all users together");
    $("rails-limits").textContent = rails.length ? ", " + rails.join(" and ") : "";
    if (s && state.apiOk) {
      var minDep = l.minDepositUnits ? fmt(l.minDepositUnits) : "10";
      var minUnw = l.minUnwrapUnits !== null ? fmt(l.minUnwrapUnits) : "10";
      $("faq-limits").textContent =
        "Minimum " + minDep + " PEP per deposit" +
        (l.maxClaimUnits ? " and maximum " + fmt(l.maxClaimUnits) + " PEP per deposit" : "") +
        (l.dailyMintCapUnits ? ", " + fmt(l.dailyMintCapUnits) + " wPEP minted per day for all users together" : "") +
        ", minimum unwrap " + minUnw + " wPEP." +
        (l.maxClaimUnits ? " Smaller or larger deposits are not lost but need a manual review."
          : " There is no maximum per deposit. Smaller deposits are not lost but need a manual review.");
    }
    renderCalc();
    renderContracts();
    if (!depositsOpen()) $("deposit-box").hidden = true;
    renderButtons();
  }

  function liabilities(r) {
    return r.liabilitiesUnits != null ? r.liabilitiesUnits : r.totalSupplyUnits;
  }

  function renderReserve() {
    var r = state.reserve;
    var line = $("reserves");
    var badge = $("badge-backed");
    var dl = $("reserve-dl");
    dl.textContent = "";
    if (!r) {
      line.textContent = "Reserve proof unavailable right now.";
      badge.textContent = "Reserve: unavailable";
      return;
    }
    line.textContent = "";
    var light = el("span", "pep-light " + (r.backed ? "pep-light--ok" : "pep-light--err"));
    line.appendChild(light);
    line.appendChild(document.createTextNode(
      "Reserve " + fmt(r.reserveUnits) + " PEP · owed to users " + fmt(liabilities(r)) + " · " + (r.backed ? "fully backed" : "NOT fully backed")));
    badge.textContent = r.backed ? "✓ Fully backed" : "⚠ Reserve below what is owed";
    badge.className = "hero-badge " + (r.backed ? "ok" : "");

    function row(label, value, href) {
      dl.appendChild(el("dt", null, label));
      var dd = el("dd");
      if (href) {
        var a = el("a", null, value);
        a.href = href; a.target = "_blank"; a.rel = "noopener";
        dd.appendChild(a);
      } else dd.textContent = value;
      dl.appendChild(dd);
    }
    row("Hot wallet", fmt(r.hotUnits) + " PEP");
    if (r.bufferUnits != null) row("of which operator buffer (Block Zero's own PEP, pays network fees)", fmt(r.bufferUnits) + " PEP");
    row("Cold reserve (2-of-3)", fmt(r.coldUnits) + " PEP");
    row("Total reserve", fmt(r.reserveUnits) + " PEP");
    row("wPEP totalSupply", fmt(r.totalSupplyUnits) + " wPEP", "https://bscscan.com/token/" + contracts().wPEP);
    row("Open unwraps (burned, PEP being paid)", fmt(r.openUnwrapUnits || "0") + " PEP");
    row("Deposits not yet minted", fmt(r.openVoucherUnits || "0") + " PEP");
    if (r.reviewDepositUnits && r.reviewDepositUnits !== "0") row("Deposits under manual review", fmt(r.reviewDepositUnits) + " PEP");
    row("Owed to users in total", fmt(liabilities(r)) + " PEP");
    row("Surplus", fmt(r.surplusUnits) + " PEP");
    row("Status", r.backed ? "Fully backed" : "Reserve below what is owed – bridge should pause");
    (r.coldAddresses || []).forEach(function (a) { row("Cold reserve address", a, PEP_EXPLORER_ADDR + encodeURIComponent(a)); });
    if (!(r.coldAddresses || []).length) row("Cold reserve address", "not set up yet");
    row("Measured", r.ts ? new Date(r.ts).toLocaleString() : "–");
    $("reserve-note").textContent = r.reserveNote || "";
  }

  function renderContracts() {
    var c = contracts();
    var dl = $("contract-info");
    dl.textContent = "";
    [["wPEP token", c.wPEP], ["PepWrapClaim", c.pepWrapClaim], ["PepBridge", c.pepBridge]].forEach(function (p) {
      dl.appendChild(el("dt", null, p[0]));
      var dd = el("dd");
      var a = el("a", null, p[1]);
      a.href = "https://bscscan.com/address/" + p[1];
      a.target = "_blank"; a.rel = "noopener";
      dd.appendChild(a);
      dl.appendChild(dd);
    });
    $("link-supply").href = "https://bscscan.com/token/" + c.wPEP;
  }

  function renderCalc() {
    var gross = BigInt($("calc-wrap").value) * 100000000n;
    var fee = feeOf(gross, "wrap");
    $("calc-wrap-out").textContent = fmt(gross - fee) + " wPEP";
    $("calc-wrap-note").textContent = "Bridge fee " + pctText("wrap") + " = " + fmt(fee) + " wPEP. Plus BNB gas for the claim.";
  }

  /* ---------------- wallet ---------------- */

  async function ensureBsc() {
    var cid = await window.ethereum.request({ method: "eth_chainId" });
    if (parseInt(cid, 16) === BSC.chainId) return;
    try {
      await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: BSC.hex }] });
    } catch (e) {
      if (e && (e.code === 4902 || (e.data && e.data.originalError && e.data.originalError.code === 4902))) {
        await window.ethereum.request({ method: "wallet_addEthereumChain", params: [BSC.params] });
      } else throw e;
    }
  }

  async function connect() {
    if (!window.ethereum) {
      showResult("unwrap-status", "No wallet found. Install MetaMask (or open this page in your wallet’s browser).", "err");
      $("wrap-hint").textContent = "No wallet found. Install MetaMask or open this page in your wallet’s browser.";
      return;
    }
    try {
      await window.ethereum.request({ method: "eth_requestAccounts" });
      await ensureBsc();
      state.provider = new ethers.BrowserProvider(window.ethereum);
      state.signer = await state.provider.getSigner();
      state.account = (await state.signer.getAddress()).toLowerCase();
      $("connect").textContent = "Connected";
      var wl = $("wallet-line");
      wl.hidden = false;
      wl.textContent = "Wallet " + state.account + " · BNB Smart Chain";
      await refreshAccount();
    } catch (e) {
      $("wrap-hint").textContent = "Wallet connection failed: " + errText(e);
    }
    renderButtons();
  }

  function errText(e) {
    if (!e) return "unknown error";
    if (e.code === 4001 || e.code === "ACTION_REJECTED") return "you rejected the request in your wallet.";
    return (e.shortMessage || e.reason || e.message || String(e)).slice(0, 200);
  }

  async function refreshAccount() {
    if (!state.account) return;
    try {
      state.accountData = await api("/account/" + state.account);
    } catch (e) {
      state.accountData = null;
    }
    try {
      var token = new ethers.Contract(contracts().wPEP, ERC20_ABI, state.provider);
      state.wpepBalance = await token.balanceOf(state.account);
    } catch (e) {
      state.wpepBalance = null;
    }
    renderAccount();
  }

  function renderButtons() {
    var connected = !!state.account;
    var gb = $("get-address");
    gb.disabled = !(connected && depositsOpen()) || state.busy;
    var hint = $("wrap-hint");
    var s = state.status;
    if (!state.apiOk) hint.textContent = "Bridge service unreachable – please try again later.";
    else if (!s) hint.textContent = "Loading the bridge status…";
    else if (addressMismatch()) hint.textContent = "All actions are switched off (contract mismatch, see the notice at the top).";
    else if (isHalted()) hint.textContent = "The bridge is temporarily paused. Deposits are closed until it resumes.";
    else if (s.mode !== "live") hint.textContent = "Deposits are not open yet. Please do not send PEP anywhere.";
    else if (!depositsOpen()) hint.textContent = "New deposits are temporarily paused. Please do not send PEP until they reopen.";
    else if (!connected) hint.textContent = "Connect your own wallet above first (not an exchange address).";
    else hint.textContent = "";
    $("unwrap-max").disabled = !(connected && state.wpepBalance && state.wpepBalance > 0n);
    validateUnwrap();
    document.querySelectorAll("[data-claim]").forEach(function (b) { b.disabled = !claimAllowed() || state.busy; });
  }

  /* ---------------- wrap ---------------- */

  async function getAddress() {
    if (!depositsOpen() || !state.account) return;
    state.busy = true; renderButtons();
    try {
      var r = await api("/deposit-address", { method: "POST", body: JSON.stringify({ evm: state.account }) });
      showDeposit(r.pepAddress);
    } catch (e) {
      $("wrap-hint").textContent = e.status === 403 ? "Deposits are not open yet." : "Could not get an address: " + errText(e);
    } finally {
      state.busy = false; renderButtons();
    }
  }

  function showDeposit(addr) {
    // Preview/paused: never show an address, so there is no way to send real PEP before launch.
    if (!addr || !depositsOpen()) { $("deposit-box").hidden = true; return; }
    $("deposit-box").hidden = false;
    $("deposit-address").textContent = addr;
  }

  var STATUS_TEXT = {
    seen: ["Waiting for confirmations", "pending"],
    confirmed: ["Confirmed – voucher being prepared", "pending"],
    voucher_signed: ["Ready to claim", "claimable"],
    claimed: ["Claimed", "minted"],
    reorged: ["Pepecoin reorg – under review", "expired"],
    orphan: ["Manual review", "expired"],
    over_cap: ["Above maximum – manual review", "expired"],
    below_min: ["Below minimum – manual review", "expired"],
  };

  function renderAccount() {
    var d = state.accountData;
    showDeposit(d && d.depositAddress);
    renderWrapHistory(d);
    renderUnwrapHistory(d);
    var bal = $("unwrap-balance");
    if (state.wpepBalance !== null && state.wpepBalance !== undefined) bal.textContent = "Your balance: " + fmt(state.wpepBalance) + " wPEP";
    renderButtons();
  }

  /** A17: a claim button only for a voucher the service reports as redeemable. An explicit `claimable` field
   * (on the voucher or the deposit) wins; without it only a signed, unclaimed, unexpired voucher of a deposit in
   * state voucher_signed counts. Review states (orphan, reorged, over_cap, below_min) never get a button. */
  function isClaimable(dep, v, now) {
    if (!v || v.claimed) return false;
    if (!v.signature || Number(v.deadline) < now) return false;
    if (v.to && state.account && String(v.to).toLowerCase() !== state.account) return false; // voucher for another wallet
    if (v.claimable === false || (dep && dep.claimable === false)) return false;
    if (v.claimable === true || (dep && dep.claimable === true)) return true;
    return !!dep && dep.status === "voucher_signed";
  }

  function card(kind) {
    return el("div", "wrap-card wrap-card--" + kind);
  }

  function rowTo(parent, label, value, href) {
    var r = el("div", "wrap-row");
    r.appendChild(el("span", "wrap-label", label));
    var v = el("span", "wrap-value");
    if (href) {
      var a = el("a", null, value);
      a.href = href; a.target = "_blank"; a.rel = "noopener";
      v.appendChild(a);
    } else v.textContent = value;
    r.appendChild(v);
    parent.appendChild(r);
  }

  function renderWrapHistory(d) {
    var box = $("wrap-history");
    box.textContent = "";
    if (!d) return;
    var vouchers = {};
    (d.vouchers || []).forEach(function (v) { vouchers[String(v.wrapId).toLowerCase()] = v; });
    var deposits = d.deposits || [];
    if (!deposits.length && !(d.vouchers || []).length) return;
    var head = el("div", "wrap-history-head");
    head.appendChild(el("div", "wrap-history-title", "Your deposits"));
    box.appendChild(head);
    var list = el("div", "wrap-list");
    box.appendChild(list);
    var now = Math.floor(Date.now() / 1000);

    deposits.forEach(function (dep) {
      var v = dep.wrapId ? vouchers[String(dep.wrapId).toLowerCase()] : null;
      var st = dep.status;
      if (v && v.claimed) st = "claimed";
      var minDep = state.status && state.status.limits ? state.status.limits.minDepositUnits : null;
      if (st === "confirmed" && minDep && BigInt(dep.amountUnits || "0") < BigInt(minDep)) st = "below_min";
      var expired = v && !v.claimed && Number(v.deadline) < now;
      var meta = STATUS_TEXT[st] || [st, "pending"];
      var c = card(expired ? "expired" : meta[1]);
      var h = el("div", "wrap-card-head");
      h.appendChild(el("strong", null, fmt(dep.amountUnits) + " PEP"));
      h.appendChild(el("span", "wrap-badge wrap-badge--" + (expired ? "expired" : meta[1]), expired ? "Voucher expired" : meta[0]));
      c.appendChild(h);
      var det = el("div", "wrap-details");
      if (st === "seen" || st === "confirmed") {
        rowTo(det, "Confirmations", Math.max(0, dep.confirmations) + " / " + (dep.required || limits().confirmations || 60));
      }
      rowTo(det, "Pepecoin tx", short(dep.txid) + ":" + dep.vout, PEP_EXPLORER_TX + encodeURIComponent(dep.txid));
      if (v) {
        rowTo(det, "You receive", fmt(v.netUnits) + " wPEP (fee " + fmt(v.feeUnits) + ")");
        if (!v.claimed) rowTo(det, "Claim before", new Date(Number(v.deadline) * 1000).toLocaleString());
      }
      c.appendChild(det);
      if (expired) {
        c.appendChild(el("p", "wrap-hint wrap-hint--warn", "This voucher expired. A fresh voucher is issued automatically within a few minutes; the deposit can still be minted exactly once."));
      }
      if (isClaimable(dep, v, now)) {
        var act = el("div", "wrap-actions");
        var b = el("button", "btn btn-primary", "Claim " + fmt(v.netUnits) + " wPEP");
        b.setAttribute("data-claim", v.wrapId);
        b.disabled = !claimAllowed();
        b.addEventListener("click", function () { claim(v, b, c); });
        act.appendChild(b);
        c.appendChild(act);
        c.appendChild(el("p", "unwrap-note", "Claim with this wallet only. The voucher is bound to " + short(state.account) + " and cannot be redeemed by an exchange address."));
      }
      if (st === "claimed") {
        var act2 = el("div", "wrap-actions");
        var add = el("button", "btn btn-small", "Add wPEP to MetaMask");
        add.addEventListener("click", watchAsset);
        act2.appendChild(add);
        c.appendChild(act2);
      }
      list.appendChild(c);
    });
  }

  async function claim(v, btn, cardEl) {
    if (!claimAllowed() || !state.signer) return;
    var note = cardEl.querySelector(".pep-claim-note") || cardEl.appendChild(el("p", "unwrap-note pep-claim-note"));
    state.busy = true; renderButtons();
    try {
      await ensureBsc();
      var c = new ethers.Contract(contracts().pepWrapClaim, CLAIM_ABI, state.signer);
      note.textContent = "Step 1/2: confirm the claim in your wallet…";
      var tx = await c.claim(v.to, v.amountUnits, v.pepTxid, v.vout, v.deadline, v.signature);
      note.textContent = "Step 2/2: waiting for BSC confirmation…";
      await tx.wait();
      note.textContent = "Claimed. " + fmt(v.netUnits) + " wPEP are in your wallet.";
      note.className = "unwrap-note pep-claim-note pep-ok";
      await refreshAccount();
    } catch (e) {
      note.textContent = "Claim failed: " + errText(e);
      note.className = "unwrap-note pep-claim-note pep-err";
    } finally {
      state.busy = false; renderButtons();
    }
  }

  /** Manual «Add wPEP» button. The automatic offer on connect comes from the shared header (bloz-header.js, data-watch-token-*
   * on its script tag, once per wallet); this button reuses the same helper so the remembered state stays in one place. */
  async function watchAsset() {
    try {
      var t = typeof window.bzPageToken === "function" ? window.bzPageToken() : null;
      if (t && String(t.address).toLowerCase() === PINNED.wPEP.toLowerCase() && typeof window.bzAddPageToken === "function") {
        await window.bzAddPageToken();
        return;
      }
      await window.ethereum.request({
        method: "wallet_watchAsset",
        params: { type: "ERC20", options: { address: contracts().wPEP, symbol: "wPEP", decimals: DECIMALS, image: WPEP_IMAGE } },
      });
    } catch (e) { /* user closed the dialog */ }
  }

  /* ---------------- unwrap ---------------- */

  function unwrapInput() {
    var amount = parseUnits($("unwrap-amount").value);
    var addr = $("unwrap-addr").value.trim();
    var check = window.PepAddress.checkPepAddress(addr, (state.status && state.status.network === "test") ? "test" : "main");
    return { amount: amount, addr: addr, check: check };
  }

  function validateUnwrap() {
    var u = unwrapInput();
    var est = $("unwrap-estimate");
    var mu = limits().minUnwrapUnits;
    var min = mu !== null ? mu : 1000000000n;
    var amountOk = false;
    if ($("unwrap-amount").value.trim() === "") {
      est.textContent = "Minimum " + fmt(min) + " wPEP.";
      est.className = "unwrap-note";
    } else if (u.amount === null) {
      est.textContent = "Enter a number with at most 8 decimals.";
      est.className = "unwrap-note pep-err";
    } else if (u.amount < min) {
      est.textContent = "Minimum is " + fmt(min) + " wPEP.";
      est.className = "unwrap-note pep-err";
    } else if (state.wpepBalance !== null && state.wpepBalance !== undefined && state.account && u.amount > state.wpepBalance) {
      est.textContent = "More than your balance (" + fmt(state.wpepBalance) + " wPEP).";
      est.className = "unwrap-note pep-err";
    } else {
      var fee = feeOf(u.amount, "unwrap");
      est.textContent = "Bridge fee " + pctText("unwrap") + " = " + fmt(fee) + " wPEP → you receive " + fmt(u.amount - fee) +
        " PEP minus the Pepecoin network fee (usually well below 1 PEP).";
      est.className = "unwrap-note";
      amountOk = true;
    }
    var hint = $("unwrap-addr-hint");
    if (!u.addr) { hint.textContent = ""; hint.className = "unwrap-note"; }
    else if (u.check.valid) { hint.textContent = "✓ Valid Pepecoin address"; hint.className = "unwrap-note pep-ok"; }
    else { hint.textContent = u.check.reason; hint.className = "unwrap-note pep-err"; }
    $("do-unwrap").disabled = !(state.account && amountOk && u.check.valid && unwrapAllowed()) || state.busy;
    return amountOk && u.check.valid;
  }

  function showResult(id, text, kind) {
    var r = $(id);
    r.hidden = false;
    r.textContent = text;
    r.className = "result" + (kind ? " pep-" + kind : "");
  }

  async function doUnwrap() {
    if (!validateUnwrap() || !unwrapAllowed() || !state.signer) return;
    var u = unwrapInput();
    state.busy = true; renderButtons();
    try {
      await ensureBsc();
      var c = contracts();
      var bridge = new ethers.Contract(c.pepBridge, BRIDGE_ABI, state.signer);
      showResult("unwrap-status", "Checking the address on-chain…");
      var okOnChain = await bridge.isValidPepAddress(u.addr);
      if (!okOnChain) throw new Error("the bridge contract rejects this address. Please check it.");
      var token = new ethers.Contract(c.wPEP, ERC20_ABI, state.signer);
      var allowance = await token.allowance(state.account, c.pepBridge);
      if (allowance < u.amount) {
        showResult("unwrap-status", "Step 1/2: approve " + fmt(u.amount) + " wPEP in your wallet…");
        var atx = await token.approve(c.pepBridge, u.amount);
        await atx.wait();
      }
      showResult("unwrap-status", "Step 2/2: confirm the unwrap in your wallet…");
      var tx = await bridge.unwrap(u.amount, u.addr);
      showResult("unwrap-status", "Waiting for BSC confirmation…");
      await tx.wait();
      showResult("unwrap-status", "Unwrap sent. PEP will be paid to " + u.addr + " after processing (usually minutes).", "ok");
      $("unwrap-amount").value = "";
      await refreshAccount();
    } catch (e) {
      showResult("unwrap-status", "Unwrap failed: " + errText(e), "err");
    } finally {
      state.busy = false; renderButtons();
    }
  }

  var UNWRAP_TEXT = {
    queued: ["Queued for payout", "pending"],
    paying: ["Paying out", "pending"],
    paid: ["Paid", "minted"],
    held: ["Manual review", "expired"],
    needs_review: ["Manual review", "expired"],
    failed: ["Manual review", "expired"],
    invalid: ["Invalid address – manual review", "expired"],
  };

  function renderUnwrapHistory(d) {
    var box = $("unwrap-history");
    box.textContent = "";
    if (!d || !(d.unwraps || []).length) return;
    var head = el("div", "wrap-history-head");
    head.appendChild(el("div", "wrap-history-title", "Your unwraps"));
    box.appendChild(head);
    var list = el("div", "wrap-list");
    box.appendChild(list);
    d.unwraps.forEach(function (u) {
      var meta = UNWRAP_TEXT[u.status] || [u.status, "pending"];
      var c = card(meta[1]);
      var h = el("div", "wrap-card-head");
      h.appendChild(el("strong", null, fmt(u.amountUnits) + " PEP"));
      h.appendChild(el("span", "wrap-badge wrap-badge--" + meta[1], meta[0]));
      c.appendChild(h);
      var det = el("div", "wrap-details");
      rowTo(det, "To", u.pepAddress, PEP_EXPLORER_ADDR + encodeURIComponent(u.pepAddress));
      rowTo(det, "Bridge fee", fmt(u.feeUnits) + " wPEP");
      if (u.evmTx) rowTo(det, "BSC tx", short(u.evmTx), "https://bscscan.com/tx/" + u.evmTx);
      if (u.pepTxid) rowTo(det, "Pepecoin payout", short(u.pepTxid), PEP_EXPLORER_TX + encodeURIComponent(u.pepTxid));
      c.appendChild(det);
      list.appendChild(c);
    });
  }

  /* ---------------- wiring ---------------- */

  function initTabs() {
    document.querySelectorAll(".tab").forEach(function (t) {
      t.addEventListener("click", function () {
        document.querySelectorAll(".tab").forEach(function (x) { x.classList.toggle("active", x === t); });
        $("panel-wrap").hidden = t.dataset.tab !== "wrap";
        $("panel-unwrap").hidden = t.dataset.tab !== "unwrap";
      });
    });
  }

  function init() {
    initTabs();
    $("connect").addEventListener("click", connect);
    $("get-address").addEventListener("click", getAddress);
    $("copy-address").addEventListener("click", function () {
      var t = $("deposit-address").textContent;
      if (navigator.clipboard) navigator.clipboard.writeText(t).then(function () {
        $("copy-address").textContent = "Copied";
        setTimeout(function () { $("copy-address").textContent = "Copy"; }, 1500);
      });
    });
    $("calc-wrap").addEventListener("change", renderCalc);
    $("unwrap-amount").addEventListener("input", validateUnwrap);
    $("unwrap-addr").addEventListener("input", validateUnwrap);
    $("unwrap-max").addEventListener("click", function () {
      if (state.wpepBalance) { $("unwrap-amount").value = fmt(state.wpepBalance).replace(/,/g, ""); validateUnwrap(); }
    });
    $("do-unwrap").addEventListener("click", doUnwrap);
    if (window.ethereum && window.ethereum.on) {
      window.ethereum.on("accountsChanged", function () { location.reload(); });
      window.ethereum.on("chainChanged", function () { location.reload(); });
    }
    renderContracts();
    renderCalc();
    loadStatus();
    loadReserve();
    loadChain();
    setInterval(loadStatus, 30000);
    setInterval(loadChain, 300000);
    setInterval(loadReserve, 60000);
    setInterval(refreshAccount, 20000);
  }

  window.PepPage = { fmt: fmt, parseUnits: parseUnits, _state: state };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
