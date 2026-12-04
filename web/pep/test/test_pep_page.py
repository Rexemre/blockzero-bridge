"""Headless Playwright test of web/pep with a mocked /api/pep and a fake EIP-1193 wallet.

Run: C:\\Users\\Marlon\\projekte\\jarvis\\.venv\\Scripts\\python.exe web/pep/test/test_pep_page.py
Screenshots go to SHOT_DIR (default C:\\Users\\Marlon\\projekte\\jarvis\\state\\tmp\\wpep-web). Audio muted.
"""
import functools
import http.server
import json
import os
import pathlib
import socketserver
import sys
import threading

from playwright.sync_api import sync_playwright

WEB = pathlib.Path(__file__).resolve().parents[2]
REPO = WEB.parent
ETHERS = REPO / "node_modules" / "ethers" / "dist" / "ethers.umd.min.js"
SHOT_DIR = pathlib.Path(os.environ.get("SHOT_DIR", r"C:\Users\Marlon\projekte\jarvis\state\tmp\wpep-web"))
SHOT_DIR.mkdir(parents=True, exist_ok=True)

EVM = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"
P = 100_000_000

STATUS_BASE = {
    "mode": "preview", "network": "main", "depositsEnabled": False, "payoutsEnabled": False,
    "halted": {"active": False, "reason": None, "since": None},
    "pep": {"blocks": 1320958, "headers": 1320958, "peers": 8, "synced": True},
    "bsc": {"chainId": 56, "wPEP": "0xFb9E713401B7b9Eb60901e6528Cb59c1149Ccf3F",
            "pepWrapClaim": "0x04C2D088beb6A8f96E3B12f49D858Fd3313fAe29",
            "pepBridge": "0x648183BdEC71E54326B80216d64417505a4aD089", "cursor": "137436000", "tip": "137436525"},
    "feeBps": 80,
    "limits": {"confirmations": 60, "minDepositUnits": str(10 * P), "maxClaimUnits": str(10_000 * P),
               "dailyMintCapUnits": str(50_000 * P), "minUnwrapUnits": str(10 * P)},
    "counts": {}, "ts": "2026-12-04T20:00:00Z",
}
RESERVE = {"ts": "2026-12-04T20:00:00Z", "hotUnits": str(120 * P), "coldUnits": str(900 * P),
           "reserveUnits": str(1020 * P), "totalSupplyUnits": str(1000 * P), "openUnwrapUnits": str(5 * P),
           "openVoucherUnits": str(10 * P), "liabilitiesUnits": str(1015 * P), "backed": True,
           "reviewDepositUnits": str(3 * P), "bufferUnits": str(100 * P),
           "surplusUnits": str(5 * P), "coldAddresses": ["9vyUZPmoRMWFCUXmm5qgw7NPX5b4aiRABc"],
           "reserveNote": "Hot wallet includes 20 PEP confirmed but not yet claimed."}
TX1, TX2, TX3 = "ab" * 32, "cd" * 32, "ef" * 32
ACCOUNT = {
    "depositAddress": "PcTz35ubZVG31DGibMAXRNd8vEM8mu9Cii",
    "deposits": [
        {"txid": TX1, "vout": 0, "amountUnits": str(100 * P), "confirmations": 12, "required": 60, "status": "seen", "wrapId": "0x" + "01" * 32},
        {"txid": TX2, "vout": 1, "amountUnits": str(250 * P), "confirmations": 75, "required": 60, "status": "voucher_signed", "wrapId": "0x" + "02" * 32},
        {"txid": TX3, "vout": 0, "amountUnits": str(50 * P), "confirmations": 400, "required": 60, "status": "claimed", "wrapId": "0x" + "03" * 32},
    ],
    "vouchers": [
        {"wrapId": "0x" + "02" * 32, "to": EVM, "amountUnits": str(250 * P), "feeUnits": str(2 * P), "netUnits": str(248 * P),
         "pepTxid": "0x" + TX2, "vout": 1, "deadline": 4_000_000_000, "signature": "0x" + "11" * 65, "claimed": False},
        {"wrapId": "0x" + "03" * 32, "to": EVM, "amountUnits": str(50 * P), "feeUnits": str(40_000_000), "netUnits": str(4_960_000_000),
         "pepTxid": "0x" + TX3, "vout": 0, "deadline": 1_700_000_000, "signature": "0x" + "22" * 65, "claimed": True},
    ],
    "unwraps": [
        {"id": 0, "amountUnits": str(1984 * P // 100), "feeUnits": str(16 * P // 100), "pepAddress": "PcTz35ubZVG31DGibMAXRNd8vEM8mu9Cii",
         "status": "paid", "pepTxid": "99" * 32, "evmTx": "0x" + "aa" * 32},
        {"id": 1, "amountUnits": str(992 * P // 100), "feeUnits": str(8 * P // 100), "pepAddress": "9vyUZPmoRMWFCUXmm5qgw7NPX5b4aiRABc",
         "status": "queued", "pepTxid": None, "evmTx": "0x" + "bb" * 32},
    ],
}

# Fake wallet: BSC, one account, decimals() answers 8, every other eth_call answers 1234 wPEP (balanceOf/allowance) or true.
# wallet_watchAsset calls are recorded in window.__watch.
FAKE_WALLET = """
(() => {
  const acct = "%s";
  const bal = "0x" + (1234n * 100000000n).toString(16).padStart(64, "0");
  window.__watch = [];
  window.ethereum = {
    isMetaMask: true,
    on() {}, removeListener() {},
    async request({ method, params }) {
      switch (method) {
        case "eth_requestAccounts": case "eth_accounts": return [acct];
        case "eth_chainId": return "0x38";
        case "net_version": return "56";
        case "eth_blockNumber": return "0x100";
        case "eth_call":
          if (params && params[0] && params[0].data === "0x313ce567") return "0x" + "8".padStart(64, "0");
          return bal;
        case "wallet_switchEthereumChain": return null;
        case "wallet_watchAsset": window.__watch.push(JSON.parse(JSON.stringify(params.options))); return true;
        default: throw Object.assign(new Error("unsupported " + method), { code: 4200 });
      }
    },
  };
})();
""" % EVM

# Shared header from the blockzero-website checkout (served instead of https://bloz.org/assets/bloz-header.js when present).
HEADER_JS = pathlib.Path(os.environ.get("BLOZ_HEADER_JS", str(REPO.parents[1] / "blockzero" / "blockzero-website" / "assets" / "bloz-header.js")))

MAX_UINT = 2**256 - 1
WPEP, CLAIM, BRIDGE = (STATUS_BASE["bsc"]["wPEP"], STATUS_BASE["bsc"]["pepWrapClaim"], STATUS_BASE["bsc"]["pepBridge"])
SEL = {"feeBps": "0x24a9d853", "maxClaimAmount": "0xaeef6439", "dailyMintCap": "0x2832bcb5", "minUnwrapAmount": "0x878e0b3b"}
# Values the public BSC RPC returns for the pinned contracts (today's mainnet state).
CHAIN_BASE = {(CLAIM, "feeBps"): 80, (BRIDGE, "feeBps"): 80, (CLAIM, "maxClaimAmount"): 10_000 * P,
              (CLAIM, "dailyMintCap"): 50_000 * P, (BRIDGE, "minUnwrapAmount"): 10 * P}
CHAIN_NOLIMIT = dict(CHAIN_BASE)
CHAIN_NOLIMIT.update({(CLAIM, "maxClaimAmount"): MAX_UINT, (CLAIM, "dailyMintCap"): MAX_UINT})


def serve():
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *a):
            pass
    handler = functools.partial(Quiet, directory=str(WEB))
    srv = socketserver.ThreadingTCPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def install_rpc(page, chain):
    """Public BSC RPC (read-only eth_call) for fee and limits; chain=None -> RPC unreachable."""
    names = {v: k for k, v in SEL.items()}

    def rpc(route):
        if chain is None:
            return route.fulfill(status=503, body="down", headers={"access-control-allow-origin": "*"})
        req = json.loads(route.request.post_data or "{}")
        to, data = req["params"][0]["to"], req["params"][0]["data"]
        key = next(((a, names.get(data)) for a in (CLAIM, BRIDGE, WPEP) if a.lower() == to.lower()), None)
        val = chain.get(key)
        body = {"jsonrpc": "2.0", "id": req.get("id", 1)}
        if val is None:
            body["error"] = {"code": -32000, "message": "execution reverted"}
        else:
            body["result"] = "0x" + format(val, "064x")
        route.fulfill(json=body, headers={"access-control-allow-origin": "*"})

    page.route(lambda url: "bsc-dataseed" in url, rpc)


def install_routes(page, status, reserve=RESERVE, account=ACCOUNT, api_down=False, calls=None, chain=CHAIN_BASE):
    def api(route):
        req = route.request
        path = req.url.split("/api/pep", 1)[1].split("?")[0]
        if calls is not None:
            calls.append((req.method, path))
        if api_down:
            return route.fulfill(status=502, body="bad gateway")
        if path == "/status":
            return route.fulfill(json=status)
        if path == "/reserve":
            return route.fulfill(json=reserve)
        if path.startswith("/account/"):
            return route.fulfill(json=account)
        if path == "/deposit-address" and req.method == "POST":
            if not (status["mode"] == "live" and status["depositsEnabled"]):
                return route.fulfill(status=403, json={"error": "deposits_disabled"})
            return route.fulfill(json={"pepAddress": "PcTz35ubZVG31DGibMAXRNd8vEM8mu9Cii", "evm": EVM, "confirmations": 60,
                                       "minDepositUnits": str(10 * P), "maxClaimUnits": str(10_000 * P)})
        return route.fulfill(status=404, json={"error": "not_found"})

    page.route("**/api/pep/**", api)
    page.route("https://cdn.jsdelivr.net/**", lambda r: r.fulfill(path=str(ETHERS), content_type="application/javascript"))
    install_rpc(page, chain)

    # external look-and-feel assets: hermetic stubs; the shared header is the real file from the website checkout
    def bloz(r):
        url = r.request.url
        origin = page.url.split("/pep", 1)[0] if page.url.startswith("http") else "*"
        cors = {"access-control-allow-origin": origin, "access-control-allow-credentials": "true"}
        if "/assets/bloz-header.js" in url and HEADER_JS.exists():
            return r.fulfill(path=str(HEADER_JS), content_type="application/javascript", headers=cors)
        if ".css" in url:
            return r.fulfill(body="", content_type="text/css", headers=cors)
        if url.split("?")[0].endswith(".js"):
            return r.fulfill(body="", content_type="application/javascript", headers=cors)
        return r.fulfill(body="{}", content_type="application/json", headers=cors)  # brief, price, height APIs
    page.route("https://bloz.org/**", bloz)
    page.route(lambda url: "geckoterminal.com" in url or "dexscreener.com" in url,
               lambda r: r.fulfill(json={}, headers={"access-control-allow-origin": "*"}))
    page.route("https://fonts.googleapis.com/**", lambda r: r.fulfill(body="", content_type="text/css"))
    page.route("https://fonts.gstatic.com/**", lambda r: r.fulfill(body=""))


FAILS = []


def check(cond, msg):
    print(("OK   " if cond else "FAIL ") + msg)
    if not cond:
        FAILS.append(msg)


def open_case(browser, base, name, status, width=1280, height=900, wallet=False, status_override=None, **kw):
    if status_override:
        status = dict(json.loads(json.dumps(status)), **status_override)
    ctx = browser.new_context(viewport={"width": width, "height": height})
    if wallet:
        ctx.add_init_script(FAKE_WALLET)
    page = ctx.new_page()
    errors = []
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append(str(e)))
    install_routes(page, status, **kw)
    page.goto(base + "/pep/")
    page.wait_for_function("document.getElementById('reserves').textContent.indexOf('Loading') < 0")
    page.wait_for_timeout(300)
    return ctx, page, errors


def no_hscroll(page, label):
    sw = page.evaluate("document.documentElement.scrollWidth")
    cw = page.evaluate("document.documentElement.clientWidth")
    check(sw <= cw, f"{label}: no horizontal scroll ({sw} <= {cw})")


def main():
    srv = serve()
    base = f"http://127.0.0.1:{srv.server_address[1]}"
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, args=["--mute-audio"])

        # 1) preview
        ctx, page, errors = open_case(browser, base, "preview", STATUS_BASE, wallet=True)
        check(page.is_visible("#banner-preview"), "preview: banner visible")
        check(not page.is_visible("#banner-paused"), "preview: no pause banner")
        check(page.locator(".pep-notpepe").count() == 0, "preview: no not-PEPE banner in the hero")
        faq_pepe = " ".join(page.text_content("#faq").split())
        check("ERC-20 PEPE" in faq_pepe and "0xFb9E713401B7b9Eb60901e6528Cb59c1149Ccf3F" in faq_pepe and "Who pays the gas?" in faq_pepe,
              "preview: FAQ explains wPEP vs PEPE with the contract and who pays gas")
        body = page.inner_text("body").lower()
        check("trustless" not in body.replace("not trustless", ""), "preview: never claims trustless")
        check("decentralized bridge" not in body, "preview: no 'decentralized bridge'")
        check("custodial" in body, "preview: custodial wording")
        check(page.inner_text("#calc-wrap-out") == "99.2 wPEP", "preview: 100 PEP -> 99.2 wPEP")
        check("fully backed" in page.inner_text("#reserves"), "preview: reserve line backed")
        page.click("#connect")
        page.wait_for_timeout(500)
        check(page.is_disabled("#get-address"), "preview: deposit button disabled even when connected")
        check("not open yet" in page.inner_text("#wrap-hint"), "preview: hint explains preview")
        check(not page.is_visible("#deposit-box"), "preview: no deposit address shown even if the API returns one")
        # forced click must not reach the API
        calls = []
        page.unroute("**/api/pep/**")
        install_routes(page, STATUS_BASE, calls=calls)
        page.evaluate("document.getElementById('get-address').disabled=false; document.getElementById('get-address').click()")
        page.wait_for_timeout(300)
        check(("POST", "/deposit-address") not in calls, "preview: no deposit-address request even if button forced")
        page.screenshot(path=str(SHOT_DIR / "preview-desktop.png"), full_page=True)
        check(not errors, f"preview: no console errors {errors}")
        ctx.close()

        ctx, page, errors = open_case(browser, base, "preview-m", STATUS_BASE, width=390, height=844)
        no_hscroll(page, "preview mobile")
        page.screenshot(path=str(SHOT_DIR / "preview-mobile.png"), full_page=True)
        check(not errors, f"preview mobile: no console errors {errors}")
        ctx.close()

        # 2) live with deposits, voucher, unwraps
        live = json.loads(json.dumps(STATUS_BASE))
        live.update(mode="live", depositsEnabled=True, payoutsEnabled=True)
        for width, tag in ((1280, "desktop"), (390, "mobile")):
            ctx, page, errors = open_case(browser, base, "live", live, width=width, height=900, wallet=True)
            check(not page.is_visible("#banner-preview"), f"live {tag}: no preview banner")
            page.click("#connect")
            page.wait_for_selector("#wrap-history .wrap-card")
            check(page.is_enabled("#get-address"), f"live {tag}: deposit button enabled")
            page.click("#get-address")
            page.wait_for_selector("#deposit-box:not([hidden])")
            check(page.inner_text("#deposit-address") == "PcTz35ubZVG31DGibMAXRNd8vEM8mu9Cii", f"live {tag}: deposit address shown")
            hist = page.inner_text("#wrap-history")
            check("12 / 60" in hist, f"live {tag}: confirmations 12 / 60")
            check(page.locator("[data-claim]").count() == 1, f"live {tag}: exactly one claim button")
            check("248 wPEP" in hist, f"live {tag}: voucher net amount")
            check("Add wPEP to MetaMask" in hist, f"live {tag}: watchAsset button after claim")
            check("1,234 wPEP" in page.inner_text("#unwrap-balance") or "1,234" in page.inner_text("#unwrap-balance"), f"live {tag}: balance shown")
            if tag == "desktop":
                page.screenshot(path=str(SHOT_DIR / "live-wrap-desktop.png"), full_page=True)
            else:
                no_hscroll(page, "live mobile wrap")
                page.screenshot(path=str(SHOT_DIR / "live-wrap-mobile.png"), full_page=True)
            page.click(".tab[data-tab=unwrap]")
            page.fill("#unwrap-amount", "100")
            est = page.inner_text("#unwrap-estimate")
            check("0.8 wPEP" in est and "99.2 PEP" in est, f"live {tag}: unwrap estimate {est!r}")
            cases = {
                "PcTz35ubZVG31DGibMAXRNd8vEM8mu9Cii": True,
                "9vyUZPmoRMWFCUXmm5qgw7NPX5b4aiRABc": True,
                "15YCu1DToPJyCwTsDrWgGMP5fyvJw9N3VF": False,
                "D9gJSGA76oDFjweTxSWEp7YgZ7ecJZhGeU": False,
                "PcTz35ubZVG31DGibMAXRNd8vEM8mu9Cij": False,
                "PlTz35ubZVG31DGibMAXRNd8vEM8mu9Cii": False,
                "1PcTz35ubZVG31DGibMAXRNd8vEM8mu9Cii": False,
                "0x70997970c51812dc3a010c7d01b50e0d17dc79c8": False,
            }
            for addr, valid in cases.items():
                page.fill("#unwrap-addr", addr)
                hint = page.inner_text("#unwrap-addr-hint")
                enabled = page.is_enabled("#do-unwrap")
                check((("Valid" in hint) == valid) and (enabled == valid), f"live {tag}: address {addr[:12]}… valid={valid} (hint {hint!r})")
            page.fill("#unwrap-addr", "PcTz35ubZVG31DGibMAXRNd8vEM8mu9Cii")
            page.fill("#unwrap-amount", "5")
            check(page.is_disabled("#do-unwrap") and "Minimum" in page.inner_text("#unwrap-estimate"), f"live {tag}: below minimum blocked")
            page.fill("#unwrap-amount", "5000")
            check(page.is_disabled("#do-unwrap") and "balance" in page.inner_text("#unwrap-estimate"), f"live {tag}: above balance blocked")
            page.fill("#unwrap-amount", "100")
            check(page.is_enabled("#do-unwrap"), f"live {tag}: valid unwrap enabled")
            uh = page.inner_text("#unwrap-history").lower()
            check("paid" in uh and "queued for payout" in uh, f"live {tag}: unwrap list states")
            if tag == "mobile":
                no_hscroll(page, "live mobile unwrap")
            page.screenshot(path=str(SHOT_DIR / f"live-unwrap-{tag}.png"), full_page=True)
            check(not errors, f"live {tag}: no console errors {errors}")
            ctx.close()

        # 3) halted
        halted = json.loads(json.dumps(live))
        halted["halted"] = {"active": True, "reason": "PEP deposit lost confirmations after voucher", "since": "2026-12-04T19:00:00Z"}
        bad_res = dict(RESERVE, backed=False, reserveUnits=str(900 * P), surplusUnits=str(-100 * P))
        for width, tag in ((1280, "desktop"), (390, "mobile")):
            ctx, page, errors = open_case(browser, base, "halted", halted, width=width, wallet=True, reserve=bad_res)
            check(page.is_visible("#banner-paused") and "temporarily paused" in page.inner_text("#banner-paused"), f"halted {tag}: neutral pause banner")
            check("lost confirmations" not in page.inner_text("body"), f"halted {tag}: internal halt reason not shown")
            check(not page.is_visible("#banner-preview"), f"halted {tag}: no preview banner on top")
            page.click("#connect")
            page.wait_for_selector("#wrap-history .wrap-card")
            check(page.is_disabled("#get-address"), f"halted {tag}: deposit disabled")
            check(not page.is_visible("#deposit-box"), f"halted {tag}: deposit address hidden")
            check(all(page.locator("[data-claim]").nth(i).is_disabled() for i in range(page.locator("[data-claim]").count())), f"halted {tag}: claim disabled")
            page.click(".tab[data-tab=unwrap]")
            page.fill("#unwrap-amount", "100")
            page.fill("#unwrap-addr", "PcTz35ubZVG31DGibMAXRNd8vEM8mu9Cii")
            check(page.is_disabled("#do-unwrap"), f"halted {tag}: unwrap disabled")
            check("NOT fully backed" in page.inner_text("#reserves"), f"halted {tag}: reserve deficit shown")
            if tag == "mobile":
                no_hscroll(page, "halted mobile")
            page.click(".tab[data-tab=wrap]")
            page.evaluate("window.scrollTo(0,0)")
            page.wait_for_timeout(300)
            page.screenshot(path=str(SHOT_DIR / f"halted-{tag}.png"), full_page=False)
            check(not errors, f"halted {tag}: no console errors {errors}")
            ctx.close()

        # 3b) reserve proof counts what is owed (supply + open unwraps + unminted deposits)
        ctx, page, errors = open_case(browser, base, "liab", STATUS_BASE)
        dl = page.inner_text("#reserve-dl")
        check("Owed to users in total" in dl and "1,015" in dl, f"reserve: liabilities row {dl[:200]!r}")
        check("owed to users 1,015" in page.inner_text("#reserves"), "reserve: hero line compares with liabilities")
        check("manual review" in dl and "operator buffer" in dl, "reserve: review deposits and operator buffer rows")
        check("open unwraps" in page.inner_text("#custody").lower(), "reserve: formula mentions open unwraps")
        faq = " ".join(page.text_content("#faq").split())
        check("issued automatically" in faq and "contact us with the Pepecoin" not in faq, "faq: expired voucher text matches the relayer")
        check("pauses itself" not in faq, "faq: no claim that the contracts pause themselves")
        ctx.close()
        under = dict(RESERVE, backed=False, liabilitiesUnits=str(1100 * P), surplusUnits=str(-80 * P))
        ctx, page, errors = open_case(browser, base, "under", STATUS_BASE, reserve=under)
        check("NOT fully backed" in page.inner_text("#reserves"), "reserve: deficit against liabilities shown")
        ctx.close()

        # 3c) API reports other contract addresses than the pinned ones -> everything off
        evil = json.loads(json.dumps(live))
        evil["bsc"]["pepBridge"] = "0x000000000000000000000000000000000000dEaD"
        ctx, page, errors = open_case(browser, base, "mismatch", evil, wallet=True)
        check(page.is_visible("#banner-mismatch"), "mismatch: red banner")
        check(page.is_disabled("#get-address"), "mismatch: deposit disabled")
        check(page.is_disabled("#do-unwrap"), "mismatch: unwrap disabled")
        check(all(page.locator("[data-claim]").nth(i).is_disabled() for i in range(page.locator("[data-claim]").count())), "mismatch: claim disabled")
        md = page.inner_text("#banner-mismatch")
        check("0x000000000000000000000000000000000000dEaD" in md and BRIDGE in md, f"mismatch: shows service vs pinned address {md!r}")
        check(BRIDGE in page.inner_text("#contract-info") and "dEaD" not in page.inner_text("#contract-info"), "mismatch: page keeps the pinned address")
        ctx.close()
        wrong_chain = json.loads(json.dumps(live))
        wrong_chain["bsc"]["chainId"] = 97
        ctx, page, errors = open_case(browser, base, "mismatch-chain", wrong_chain)
        check(page.is_visible("#banner-mismatch") and "chain" in page.inner_text("#banner-mismatch"), "mismatch: wrong chainId is an error too")
        check(page.is_disabled("#get-address"), "mismatch chain: deposit disabled")
        ctx.close()

        # 6) launch wording: title/texts without preview, no fixed 10,000/50,000 limits, banners only when the API asks for them
        ctx, page, errors = open_case(browser, base, "live-nolimit", live, wallet=True, chain=CHAIN_NOLIMIT,
                                      status_override={"limits": dict(live["limits"], maxClaimUnits=str(MAX_UINT), dailyMintCapUnits=str(MAX_UINT))})
        page.wait_for_function("document.getElementById('fee-source').textContent.length > 0")
        title = page.title()
        check("preview" not in title.lower() and "vorschau" not in title.lower(), f"launch: title without preview {title!r}")
        visible = page.inner_text("body").lower()
        check("preview" not in visible and "vorschau" not in visible, "launch: no visible 'preview' text in live mode")
        check(not page.is_visible("#banner-preview") and not page.is_visible("#banner-paused"), "launch: no banner when live and open")
        check("10,000 pep per deposit" not in visible and "50,000" not in visible and "maximum" not in page.inner_text("#panel-wrap").lower(),
              "launch: no deposit maximum / daily cap text without a reported limit")
        check("no maximum per deposit" in page.text_content("#faq-limits"), "launch: FAQ says there is no maximum")
        check(page.inner_text("#badge-fee") == "0.8%", "fee: 0.8% badge")
        fs = page.inner_text("#fee-source")
        check("PepWrapClaim.feeBps = 80" in fs and "PepBridge.feeBps = 80" in fs, f"fee: read from the contracts {fs!r}")
        own = page.inner_text(".pep-own-wallet").lower()
        check("own wallet" in own and "exchange" in own, "A25: own-wallet / no exchange note on the wrap panel")
        check("exchange" in page.text_content("#faq").lower(), "A25: FAQ entry about exchanges")
        # header integration: connecting offers wPEP (not wBLOZ) with the wPEP logo, decimals read from the contract
        if HEADER_JS.exists():
            page.click("#connect")
            page.wait_for_timeout(1200)
            watch = page.evaluate("window.__watch")
            check(len(watch) == 1 and watch[0]["address"] == WPEP and watch[0]["symbol"] == "wPEP" and watch[0]["decimals"] == 8
                  and watch[0]["image"] == "https://bridge.bloz.org/pep/wpep-logo-200.png", f"header: wPEP offered on connect {watch}")
            page.reload()
            page.wait_for_function("document.getElementById('reserves').textContent.indexOf('Loading') < 0")
            page.click("#connect")
            page.wait_for_selector("#wrap-history .wrap-card")
            page.wait_for_timeout(1200)
            check(page.evaluate("window.__watch.length") == 0, "header: not offered twice for the same wallet")
            page.click("text=Add wPEP to MetaMask")
            page.wait_for_timeout(400)
            watch = page.evaluate("window.__watch")
            check(len(watch) == 1 and watch[0]["address"] == WPEP and watch[0]["image"].endswith("/pep/wpep-logo-200.png"),
                  f"header: manual Add wPEP button uses the shared helper {watch}")
        else:
            print(f"SKIP header integration ({HEADER_JS} missing)")
        check(not errors, f"launch: no console errors {errors}")
        ctx.close()

        # 6b) fee and limits follow the contracts: other fee, a real limit reported on-chain
        chain = dict(CHAIN_NOLIMIT)
        chain.update({(CLAIM, "feeBps"): 100, (BRIDGE, "feeBps"): 50, (CLAIM, "maxClaimAmount"): 25_000 * P})
        ctx, page, errors = open_case(browser, base, "chain-fee", live, chain=chain,
                                      status_override={"limits": dict(live["limits"], maxClaimUnits=str(MAX_UINT), dailyMintCapUnits=None)})
        page.wait_for_function("document.getElementById('fee-source').textContent.length > 0")
        check(page.inner_text("#calc-wrap-out") == "99 wPEP", f"fee: 1% wrap fee from PepWrapClaim -> {page.inner_text('#calc-wrap-out')!r}")
        check("1% (wrap) / 0.5% (unwrap)" in page.inner_text("#badge-fee"), f"fee: different fees shown {page.inner_text('#badge-fee')!r}")
        check("maximum 25,000 PEP per deposit" in page.inner_text("#panel-wrap"), "limits: on-chain maximum shown dynamically")
        check("25,000 wPEP per deposit" in page.inner_text("#custody") and "per day" not in page.inner_text("#custody"), "limits: rails text shows only the reported limit")
        page.click(".tab[data-tab=unwrap]")
        page.fill("#unwrap-amount", "100")
        check("0.5 wPEP" in page.inner_text("#unwrap-estimate"), "fee: unwrap uses PepBridge fee")
        ctx.close()

        # 6c) RPC down: fee falls back to the API value, no errors
        ctx, page, errors = open_case(browser, base, "rpc-down", dict(live, feeBps=80), chain=None)
        page.wait_for_timeout(500)
        check(page.inner_text("#badge-fee") == "0.8%" and page.inner_text("#fee-source") == "", "fee: API value when the RPC is down")
        check("maximum 10,000 PEP per deposit" in page.inner_text("#panel-wrap"), "limits: API-reported maximum shown when the RPC is down")
        ctx.close()

        # 6d) neutral pause banner: deposits or payouts off in live mode, contract paused
        for name, over, expect in (
            ("deposits-off", {"depositsEnabled": False}, "deposit addresses are paused"),
            ("payouts-off", {"payoutsEnabled": False}, "paid out as soon as payouts resume"),
            ("claim-paused", {"bsc": dict(live["bsc"], claimPaused=True)}, "Claiming is paused"),
            ("bridge-paused", {"bsc": dict(live["bsc"], bridgePaused=True)}, "Unwrapping is paused"),
        ):
            st = json.loads(json.dumps(live))
            st.update(over)
            ctx, page, errors = open_case(browser, base, name, st, wallet=True)
            check(page.is_visible("#banner-paused") and expect in page.inner_text("#banner-paused"), f"{name}: neutral banner {page.inner_text('#banner-paused')!r}")
            check(not page.is_visible("#banner-preview") and "preview" not in page.inner_text("body").lower(), f"{name}: no preview wording")
            page.click("#connect")
            page.wait_for_selector("#wrap-history .wrap-card")
            if name == "deposits-off":
                check(page.is_disabled("#get-address"), f"{name}: deposit button off")
                check(page.locator("[data-claim]").count() == 1 and page.is_enabled("[data-claim]"), f"{name}: claims still possible")
            if name == "claim-paused":
                check(page.is_disabled("[data-claim]"), f"{name}: claim button disabled")
            if name == "bridge-paused":
                page.click(".tab[data-tab=unwrap]")
                page.fill("#unwrap-amount", "100")
                page.fill("#unwrap-addr", "PcTz35ubZVG31DGibMAXRNd8vEM8mu9Cii")
                check(page.is_disabled("#do-unwrap"), f"{name}: unwrap disabled")
            check(not errors, f"{name}: no console errors {errors}")
            ctx.close()

        # 7) A17: claim button only for vouchers the API reports as redeemable
        acc = json.loads(json.dumps(ACCOUNT))
        acc["vouchers"][0]["claimable"] = False
        ctx, page, errors = open_case(browser, base, "claimable-false", live, wallet=True, account=acc)
        page.click("#connect")
        page.wait_for_selector("#wrap-history .wrap-card")
        check(page.locator("[data-claim]").count() == 0, "A17: claimable=false -> no claim button")
        ctx.close()
        acc = json.loads(json.dumps(ACCOUNT))
        acc["deposits"][1]["status"] = "orphan"
        ctx, page, errors = open_case(browser, base, "claimable-review", live, wallet=True, account=acc)
        page.click("#connect")
        page.wait_for_selector("#wrap-history .wrap-card")
        check(page.locator("[data-claim]").count() == 0, "A17: deposit under review (field missing) -> no claim button")
        ctx.close()
        acc = json.loads(json.dumps(ACCOUNT))
        acc["deposits"][1]["status"] = "confirmed"
        acc["vouchers"][0]["claimable"] = True
        ctx, page, errors = open_case(browser, base, "claimable-true", live, wallet=True, account=acc)
        page.click("#connect")
        page.wait_for_selector("#wrap-history .wrap-card")
        check(page.locator("[data-claim]").count() == 1, "A17: claimable=true -> claim button")
        check("cannot be redeemed by an exchange" in page.inner_text("#wrap-history"), "A25: note next to the claim button")
        ctx.close()
        acc = json.loads(json.dumps(ACCOUNT))
        acc["vouchers"][0]["to"] = "0x000000000000000000000000000000000000beef"
        ctx, page, errors = open_case(browser, base, "claimable-other", live, wallet=True, account=acc)
        page.click("#connect")
        page.wait_for_selector("#wrap-history .wrap-card")
        check(page.locator("[data-claim]").count() == 0, "A17: voucher for another wallet -> no claim button")
        ctx.close()

        # 3d) ethers is self-hosted: no request to a CDN at all
        reqs = []
        ctx, page, errors = open_case(browser, base, "nocdn", STATUS_BASE)
        page.on("request", lambda r: reqs.append(r.url))
        page.reload()
        page.wait_for_timeout(800)
        check(not any("jsdelivr" in u for u in reqs), "ethers: no CDN request")
        check(page.evaluate("typeof ethers !== 'undefined' && ethers.version") == "6.13.5", "ethers: vendored 6.13.5 loaded")
        ctx.close()

        # 4) API down
        ctx = browser.new_context(viewport={"width": 1280, "height": 900})
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        install_routes(page, STATUS_BASE, api_down=True)
        page.goto(base + "/pep/")
        page.wait_for_function("document.getElementById('reserves').textContent.indexOf('Loading') < 0")
        page.wait_for_timeout(300)
        check(page.is_visible("#banner-api"), "api down: banner visible")
        check(page.is_disabled("#get-address"), "api down: deposit disabled")
        check(not errors, f"api down: no page errors {errors}")
        page.screenshot(path=str(SHOT_DIR / "apidown-desktop.png"))
        ctx.close()

        # 5) /pep without trailing slash redirects
        ctx = browser.new_context()
        page = ctx.new_page()
        install_routes(page, STATUS_BASE)
        page.goto(base + "/pep")
        page.wait_for_load_state("networkidle")
        check(page.url.endswith("/pep/"), f"no-slash redirect -> {page.url}")
        ctx.close()
        browser.close()
    srv.shutdown()
    print(f"\n{'ALL PASSED' if not FAILS else str(len(FAILS)) + ' FAILED'}; screenshots in {SHOT_DIR}")
    sys.exit(1 if FAILS else 0)


if __name__ == "__main__":
    main()
