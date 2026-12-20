import asyncio, json, os, subprocess, sys, time, urllib.request
from playwright.async_api import async_playwright

ROOT = "/workspace/projects/danggeunscan"
OUT = "/workspace/downloads/2026-12-21-danggeunscan-local"
PORT = 8765
BASE = f"http://127.0.0.1:{PORT}/"


def wait_server():
    for _ in range(40):
        try:
            urllib.request.urlopen(BASE, timeout=1)
            return True
        except Exception:
            time.sleep(0.25)
    return False


async def main():
    os.makedirs(OUT, exist_ok=True)
    srv = subprocess.Popen([sys.executable, "-m", "http.server", str(PORT), "--bind", "127.0.0.1"],
                           cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        assert wait_server(), "local server did not start"
        results = {}
        async with async_playwright() as p:
            browser = await p.chromium.launch(args=["--no-sandbox"])
            ctx = await browser.new_context(
                viewport={"width": 390, "height": 844},
                device_scale_factor=3,
                is_mobile=True,
                has_touch=True,
                locale="ko-KR",
                permissions=["clipboard-read", "clipboard-write"],
            )
            page = await ctx.new_page()
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            console_errors = []
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)

            # 1) 손님 화면
            await page.goto(BASE + "?t=1", wait_until="networkidle")
            await page.wait_for_timeout(600)
            results["customer_mode"] = await page.evaluate("document.documentElement.getAttribute('data-mode')")
            results["admin_hidden"] = await page.locator("#adminPanel").is_hidden()
            results["version"] = await page.evaluate("document.documentElement.getAttribute('data-version')")
            await page.screenshot(path=f"{OUT}/01-home.png")

            # 2) 샘플: 에어팟 프로 2
            await page.get_by_role("button", name="에어팟 프로 2").click()
            await page.wait_for_timeout(600)
            results["airpods_fast"] = await page.locator("#priceFast").inner_text()
            results["airpods_fair"] = await page.locator("#priceFair").inner_text()
            results["airpods_high"] = await page.locator("#priceHigh").inner_text()
            results["airpods_dep"] = await page.locator("#depreciationBadge").inner_text()
            results["airpods_warn_hidden"] = await page.locator("#inversionWarn").is_hidden()
            results["airpods_title"] = await page.locator("#listingTitle").inner_text()
            results["airpods_tags"] = await page.locator("#listingTags").inner_text()
            body_formal = await page.locator("#listingBody").inner_text()
            results["formal_ok"] = ("안녕하세요" in body_formal) and ("박스, 충전기·케이블, 케이스/파우치" in body_formal) and ("182,000원" in body_formal)
            results["count"] = await page.locator("#titleCount").inner_text()
            await page.locator("#priceCard").scroll_into_view_if_needed()
            await page.wait_for_timeout(250)
            await page.screenshot(path=f"{OUT}/02-price.png")

            # 3) 말투 3종
            await page.locator('[data-tone="cool"]').click()
            await page.wait_for_timeout(200)
            body_cool = await page.locator("#listingBody").inner_text()
            title_cool = await page.locator("#listingTitle").inner_text()
            await page.locator('[data-tone="spec"]').click()
            await page.wait_for_timeout(200)
            body_spec = await page.locator("#listingBody").inner_text()
            results["cool_ok"] = ("팔아요" in body_cool) and ("182,000원" in body_cool) and (title_cool.startswith("에어팟 프로 2"))
            results["spec_ok"] = ("▶ 상태:" in body_spec) and ("▶ 거래 방식:" in body_spec)

            # 4) 거래 방식
            await page.locator('[data-trade="shipping"]').click()
            await page.wait_for_timeout(200)
            body_ship = await page.locator("#listingBody").inner_text()
            results["shipping_ok"] = "택배" in body_ship

            # 5) 복사 버튼
            await page.locator("#btnCopyAll").click()
            await page.wait_for_timeout(350)
            results["toast_after_copy"] = await page.locator("#toast").inner_text()
            clip = await page.evaluate("navigator.clipboard.readText()")
            results["clipboard_has_all"] = ("[A급]" in clip) and ("에어팟 프로 2 (USB-C) 판매합니다" in clip) and ("#당근마켓" in clip)
            await page.locator("#listingCard").scroll_into_view_if_needed()
            await page.wait_for_timeout(250)
            await page.screenshot(path=f"{OUT}/03-listing.png")

            # 6) 신품 역전 경고: S급 + 0~6개월
            await page.locator('[data-grade="S"]').click()
            await page.locator("#usageSelect").select_option("new")
            await page.wait_for_timeout(300)
            results["inv_warn_visible"] = await page.locator("#inversionWarn").is_visible()
            results["inv_title"] = await page.locator(".inv-title").inner_text()
            results["s_fair"] = await page.locator("#priceFair").inner_text()
            await page.locator("#priceCard").scroll_into_view_if_needed()
            await page.wait_for_timeout(250)
            await page.screenshot(path=f"{OUT}/04-inversion-warning.png")

            # 7) 직접 입력
            await page.fill("#modelInput", "테스트 물건")
            await page.fill("#brandInput", "")
            await page.fill("#retailInput", "50000")
            await page.select_option("#usageSelect", "y1")
            await page.locator('[data-grade="B"]').click()
            await page.wait_for_timeout(300)
            results["direct_fair"] = await page.locator("#priceFair").inner_text()
            results["direct_title"] = await page.locator("#listingTitle").inner_text()

            # 8) 관리자 모드
            await page.goto(BASE + "?admin=1&t=2", wait_until="networkidle")
            await page.wait_for_timeout(600)
            results["admin_mode"] = await page.evaluate("document.documentElement.getAttribute('data-mode')")
            results["admin_visible"] = await page.locator("#adminPanel").is_visible()
            results["admin_ls"] = await page.evaluate("localStorage.getItem('danggeunscan.admin')")
            await page.fill("#adminName", "에어팟 프로 2 (USB-C)")
            await page.fill("#adminPrice", "182000")
            await page.fill("#adminRetail", "359000")
            await page.select_option("#adminGrade", "A")
            await page.fill("#adminLink", "https://link.coupang.com/a/dg-test")
            await page.fill("#adminNote", "시세 참고용 · 상태 좋은 매물")
            await page.locator("#btnMakeShare").click()
            await page.wait_for_timeout(300)
            share = await page.locator("#shareOut").inner_text()
            results["share_url_ok"] = ("?p=" in share) and share.startswith(BASE)
            await page.locator("#adminPanel").scroll_into_view_if_needed()
            await page.wait_for_timeout(250)
            await page.screenshot(path=f"{OUT}/05-admin.png")

            # 9) 공유 링크 방문자 화면
            visitor = await browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=3,
                                                is_mobile=True, has_touch=True, locale="ko-KR")
            vpage = await visitor.new_page()
            verr = []
            vpage.on("pageerror", lambda e: verr.append(str(e)))
            await vpage.goto(share, wait_until="networkidle")
            await vpage.wait_for_timeout(600)
            results["promo_visible"] = await vpage.locator("#promoCard").is_visible()
            results["promo_name"] = await vpage.locator("#promoName").inner_text()
            results["promo_price"] = await vpage.locator("#promoPrice").inner_text()
            results["promo_meta"] = await vpage.locator("#promoMeta").inner_text()
            results["promo_buy"] = await vpage.get_attribute("#promoBuy", "href")
            results["promo_admin_hidden"] = await vpage.locator("#adminPanel").is_hidden()
            results["visitor_mode"] = await vpage.evaluate("document.documentElement.getAttribute('data-mode')")
            results["visitor_filled_retail"] = await vpage.input_value("#retailInput")
            results["visitor_fair"] = await vpage.locator("#priceFair").inner_text()
            results["visitor_page_errors"] = verr
            await vpage.screenshot(path=f"{OUT}/06-share.png")
            await visitor.close()

            results["page_errors"] = errors
            results["console_errors"] = console_errors
            await browser.close()

        for k, v in results.items():
            print(f"{k}: {v}")
    finally:
        srv.terminate()


asyncio.run(main())
