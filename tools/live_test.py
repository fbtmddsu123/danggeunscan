import asyncio, os
from playwright.async_api import async_playwright

OUT = "/workspace/downloads/2026-12-21-danggeunscan"
SAMPLE = "/workspace/tool-results/danggeunscan-listing-sample.jpg"
BASE = "https://danggeunscan.vercel.app/"


async def main():
    os.makedirs(OUT, exist_ok=True)
    results = {}
    bad_net = []
    async with async_playwright() as p:
        browser = await p.chromium.launch(args=["--no-sandbox"])
        ctx = await browser.new_context(
            viewport={"width": 390, "height": 844},
            device_scale_factor=3,
            is_mobile=True,
            has_touch=True,
            locale="ko-KR",
            permissions=["clipboard-read", "clipboard-write"],
            user_agent=("Mozilla/5.0 (Linux; Android 14; SM-S911N) AppleWebKit/537.36 "
                        "(KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36"),
        )
        page = await ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        console_errors = []
        page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)

        def on_resp(r):
            if r.status >= 400:
                bad_net.append((r.status, r.request.method, r.url[:140]))
        page.on("response", on_resp)

        # 1) 일반 방문자 홈
        await page.goto(BASE + "?t=live1", wait_until="networkidle", timeout=60000)
        await page.wait_for_timeout(1200)
        results["customer_mode"] = await page.evaluate("document.documentElement.getAttribute('data-mode')")
        results["customer_admin_hidden"] = await page.locator("#adminPanel").is_hidden()
        results["version"] = await page.evaluate("document.documentElement.getAttribute('data-version')")
        results["sw_controller"] = await page.evaluate("!!navigator.serviceWorker.controller")
        results["title"] = await page.title()
        await page.screenshot(path=f"{OUT}/01-home-390x844.png")

        # 2) 샘플 4종 계산
        for label, key in [("에어팟 프로 2", "airpods"), ("다이슨 에어랩", "airwrap"), ("닌텐도 스위치 OLED", "switch"), ("아이패드 10세대", "ipad")]:
            await page.get_by_role("button", name=label).click()
            await page.wait_for_timeout(450)
            results[f"sample_{key}"] = {
                "fast": await page.locator("#priceFast").inner_text(),
                "fair": await page.locator("#priceFair").inner_text(),
                "high": await page.locator("#priceHigh").inner_text(),
                "dep": await page.locator("#depreciationBadge").inner_text(),
                "title": await page.locator("#listingTitle").inner_text(),
            }

        # 에어팟 프로 2 다시 선택 → 카드 스크린샷
        await page.get_by_role("button", name="에어팟 프로 2").click()
        await page.wait_for_timeout(2700)
        await page.locator("#priceCard").scroll_into_view_if_needed()
        await page.wait_for_timeout(400)
        await page.screenshot(path=f"{OUT}/02-price-390x844.png")

        results["airpods_links"] = {
            "coupang": await page.get_attribute("#linkCoupang", "href"),
            "naver": await page.get_attribute("#linkNaver", "href"),
            "pack_bubble": await page.get_attribute("#linkPackBubble", "href"),
            "pack_box": await page.get_attribute("#linkPackBox", "href"),
        }

        # 3) 판매글 말투 3종·거래방식·복사
        body_formal = await page.locator("#listingBody").inner_text()
        results["formal_ok"] = ("안녕하세요" in body_formal) and ("박스, 충전기·케이블, 케이스/파우치" in body_formal) and ("182,000원" in body_formal)
        await page.locator('[data-tone="cool"]').click()
        await page.wait_for_timeout(200)
        body_cool = await page.locator("#listingBody").inner_text()
        title_cool = await page.locator("#listingTitle").inner_text()
        results["cool_ok"] = ("팔아요" in body_cool) and ("182,000원" in body_cool) and title_cool.startswith("에어팟 프로 2")
        await page.locator('[data-tone="spec"]').click()
        await page.wait_for_timeout(200)
        body_spec = await page.locator("#listingBody").inner_text()
        results["spec_ok"] = ("▶ 상태:" in body_spec) and ("▶ 거래 방식:" in body_spec)
        await page.locator('[data-trade="shipping"]').click()
        await page.wait_for_timeout(200)
        results["shipping_ok"] = "택배" in (await page.locator("#listingBody").inner_text())
        await page.locator("#btnCopyAll").click()
        await page.wait_for_timeout(400)
        results["copy_toast"] = await page.locator("#toast").inner_text()
        clip = await page.evaluate("navigator.clipboard.readText()")
        results["clipboard_has_title_body_tags"] = ("[A급]" in clip) and ("에어팟 프로 2 (USB-C) 판매합니다" in clip) and ("#당근마켓" in clip) and ("박스" in clip)
        await page.wait_for_timeout(2300)
        await page.locator("#listingCard").scroll_into_view_if_needed()
        await page.wait_for_timeout(350)
        await page.screenshot(path=f"{OUT}/03-listing-390x844.png")

        # 말투 원복 + 신품 역전 경고
        await page.locator('[data-tone="formal"]').click()
        await page.locator('[data-grade="S"]').click()
        await page.select_option("#usageSelect", "new")
        await page.wait_for_timeout(300)
        results["inversion_visible"] = await page.locator("#inversionWarn").is_visible()
        results["inversion_title"] = await page.locator(".inv-title").inner_text()
        results["inversion_fair"] = await page.locator("#priceFair").inner_text()

        # 4) AI 사진 스캔 (실제 /api/analyze 호출)
        await page.goto(BASE + "?t=live2", wait_until="networkidle", timeout=60000)
        await page.wait_for_timeout(700)
        await page.set_input_files("#fileAlbum", SAMPLE)
        st = ""
        for _ in range(70):
            st = await page.locator("#scanStatus").inner_text() if await page.locator("#scanStatus").is_visible() else ""
            if "읽었어요" in st or "못했" in st or "실패" in st or "오류" in st or "특정하지" in st:
                break
            await page.wait_for_timeout(700)
        results["scan_status"] = st
        results["scan_brand"] = await page.input_value("#brandInput")
        results["scan_model"] = await page.input_value("#modelInput")
        results["scan_category"] = await page.input_value("#categorySelect")
        results["scan_retail"] = await page.input_value("#retailInput")
        results["scan_grade"] = await page.locator("#gradePill").inner_text()
        results["scan_flaw"] = await page.input_value("#flawInput")
        results["scan_ai_note"] = await page.locator("#aiNote").inner_text()
        results["scan_fair"] = await page.locator("#priceFair").inner_text()
        results["scan_fast"] = await page.locator("#priceFast").inner_text()
        results["scan_dep"] = await page.locator("#depreciationBadge").inner_text()
        results["scan_title"] = await page.locator("#listingTitle").inner_text()
        results["scan_body_head"] = (await page.locator("#listingBody").inner_text())[:120].replace("\n", " / ")
        await page.wait_for_timeout(500)
        await page.locator("#infoPanel").scroll_into_view_if_needed()
        await page.wait_for_timeout(400)
        await page.evaluate("window.scrollBy(0, -80)")
        await page.wait_for_timeout(250)
        await page.screenshot(path=f"{OUT}/04-ai-scan-result-390x844.png")

        # 5) 관리자 모드
        await page.goto(BASE + "?admin=1&t=live3", wait_until="networkidle", timeout=60000)
        await page.wait_for_timeout(800)
        results["admin_mode"] = await page.evaluate("document.documentElement.getAttribute('data-mode')")
        results["admin_visible"] = await page.locator("#adminPanel").is_visible()
        results["admin_ls"] = await page.evaluate("localStorage.getItem('danggeunscan.admin')")
        await page.get_by_role("button", name="연결 확인").click()
        await page.wait_for_timeout(2500)
        results["ai_state"] = await page.locator("#aiState").inner_text()
        await page.fill("#adminName", "에어팟 프로 2 (USB-C)")
        await page.fill("#adminPrice", "182000")
        await page.fill("#adminRetail", "359000")
        await page.select_option("#adminGrade", "A")
        await page.fill("#adminLink", "https://link.coupang.com/a/danggeunscan-test")
        await page.fill("#adminNote", "시세 참고용 · 상태 좋은 매물")
        await page.get_by_role("button", name="공유 링크 만들기").click()
        await page.wait_for_timeout(300)
        share = await page.locator("#shareOut").inner_text()
        results["share_url"] = share
        results["share_ok"] = share.startswith(BASE + "?p=")
        await page.wait_for_timeout(2300)
        await page.locator("#adminPanel").scroll_into_view_if_needed()
        await page.wait_for_timeout(400)
        await page.screenshot(path=f"{OUT}/05-admin-mode-390x844.png")

        # 6) 공유 링크 방문자 화면 (새 컨텍스트)
        visitor = await browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=3,
                                            is_mobile=True, has_touch=True, locale="ko-KR")
        vpage = await visitor.new_page()
        verr = []
        vbad = []
        vpage.on("pageerror", lambda e: verr.append(str(e)))
        vpage.on("response", lambda r: vbad.append((r.status, r.url[:120])) if r.status >= 400 else None)
        await vpage.goto(share, wait_until="networkidle", timeout=60000)
        await vpage.wait_for_timeout(700)
        results["promo_visible"] = await vpage.locator("#promoCard").is_visible()
        results["promo_name"] = await vpage.locator("#promoName").inner_text()
        results["promo_price"] = await vpage.locator("#promoPrice").inner_text()
        results["promo_meta"] = await vpage.locator("#promoMeta").inner_text()
        results["promo_buy"] = await vpage.get_attribute("#promoBuy", "href")
        results["promo_admin_hidden"] = await vpage.locator("#adminPanel").is_hidden()
        results["visitor_mode"] = await vpage.evaluate("document.documentElement.getAttribute('data-mode')")
        results["visitor_retail"] = await vpage.input_value("#retailInput")
        results["visitor_fair"] = await vpage.locator("#priceFair").inner_text()
        results["visitor_errors"] = verr
        results["visitor_bad_net"] = vbad
        await vpage.screenshot(path=f"{OUT}/06-share-card-390x844.png")
        await visitor.close()

        results["bad_network"] = bad_net
        results["page_errors"] = errors
        results["console_errors"] = console_errors
        await browser.close()

    for k, v in results.items():
        print(f"{k}: {v}")


asyncio.run(main())
