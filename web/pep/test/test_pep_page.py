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

# Fake wallet: BSC, one account, every eth_call answers 1234 wPEP (balanceOf/allowance) or true.
FAKE_WALLET = """
(() => {
  const acct = "%s";
  const bal = "0x" + (1234n * 100000000n).toString(16).padStart(64, "0");
  window.ethereum = {
    isMetaMask: true,
    on() {}, removeListener() {},
    async request({ method, params }) {
      switch (method) {
        case "eth_requestAccounts": case "eth_accounts": return [acct];
        case "eth_chainId": return "0x38";
        case "net_version": return "56";
        case "eth_blockNumber": return "0x100";
        case "eth_call": return bal;
        case "wallet_switchEthereumChain": return null;
        default: throw Object.assign(new Error("unsupported " + method), { code: 4200 });
      }
    },
  };
})();
""" % EVM


def serve():
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(WEB))
    handler.log_message = lambda *a, **k: None
    srv = socketserver.ThreadingTCPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def install_routes(page, status, reserve=RESERVE, account=ACCOUNT, api_down=False, calls=None):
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
    # external look-and-feel assets: hermetic stubs (the live page loads the real ones)
    page.route("https://bloz.org/**", lambda r: r.fulfill(body="", content_type="text/css" if r.request.url.endswith("css") or ".css?" in r.request.url else "application/javascript"))
    page.route("https://fonts.googleapis.com/**", lambda r: r.fulfill(body="", content_type="text/css"))
    page.route("https://fonts.gstatic.com/**", lambda r: r.fulfill(body=""))


FAILS = []


def check(cond, msg):
    print(("OK   " if cond else "FAIL ") + msg)
    if not cond:
        FAILS.append(msg)


def open_case(browser, base, name, status, width=1280, height=900, wallet=False, **kw):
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
        check(not page.is_visible("#banner-halted"), "preview: no halted banner")
        check("Not PEPE" in page.inner_text(".pep-notpepe"), "preview: not-PEPE notice")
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
            check(page.is_visible("#banner-halted"), f"halted {tag}: red banner")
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
