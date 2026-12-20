/* =========================================================
   당근시세스캔 (Danggeun Scan) — app.js
   - 물건 사진·매물 캡처(카메라/앨범)를 /api/analyze(Gemini)로 읽어
     브랜드·모델명·카테고리·상태 등급·특이사항·신품가 자동 입력
   - 신품가 × 상태 등급 × 사용 기간 → 빠른 판매가 / 제값가 / 네고 방어 상한가
   - 신품 역전 체크, 감가율 표시
   - 당근·번개장터 판매글(제목·본문·해시태그) 3종 말투 자동 생성 + 원클릭 복사
   - 쿠팡 파트너스(AF1719979)·네이버쇼핑 검색 연결, 공유 링크(?p=...)
   - 관리자 모드(?admin=1)에서만 관리자 도구 노출
   ========================================================= */
(function () {
  'use strict';

  var VERSION = 'v1.0.0';
  var PARTNER_ID = 'AF1719979';
  var LS_ADMIN = 'danggeunscan.admin';
  var LS_PARTNER = 'danggeunscan.partner';
  var INVERSION_THRESHOLD = 0.75; // 제값가가 신품가의 75% 이상이면 신품 역전 주의

  var root = document.documentElement;

  /* ---------- 작은 도우미 ---------- */
  function $(id) { return document.getElementById(id); }
  function fmtWon(n) {
    if (!isFinite(n)) return '—';
    return Math.round(n).toLocaleString('ko-KR') + '원';
  }
  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  var toastTimer = 0;
  function toast(msg) {
    var el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.classList.remove('show');
      setTimeout(function () { el.hidden = true; }, 220);
    }, 2200);
  }
  function status(msg, kind) {
    var el = $('scanStatus');
    if (!el) return;
    if (!msg) { el.hidden = true; el.className = 'scan-status'; return; }
    el.hidden = false;
    el.textContent = msg;
    el.className = 'scan-status' + (kind === 'busy' ? ' is-busy' : kind === 'error' ? ' is-error' : '');
  }

  /* ---------- 관리자 모드 ---------- */
  function isAdmin() {
    try { return localStorage.getItem(LS_ADMIN) === '1'; } catch (e) { return root.getAttribute('data-mode') === 'admin'; }
  }
  function applyAdminUI() {
    var admin = isAdmin();
    root.setAttribute('data-mode', admin ? 'admin' : 'customer');
    var panel = $('adminPanel');
    var chip = $('adminChip');
    var btn = $('btnAdmin');
    if (panel) panel.hidden = !admin;
    if (chip) chip.hidden = !admin;
    if (btn) btn.hidden = true; // 관리자 도구는 ?admin=1 주소로만 연다
    if (admin) {
      var p = $('adminPartner');
      if (p) {
        var saved = '';
        try { saved = localStorage.getItem(LS_PARTNER) || ''; } catch (e) { saved = ''; }
        p.value = saved || PARTNER_ID;
      }
    }
  }
  function setAdmin(on) {
    try {
      if (on) localStorage.setItem(LS_ADMIN, '1');
      else localStorage.removeItem(LS_ADMIN);
    } catch (e) { /* 저장 불가 환경 */ }
    var url = location.pathname + (on ? '?admin=1' : '');
    if (location.hash) url += location.hash;
    location.replace(url);
  }

  /* ---------- 시세 계산 데이터 ---------- */
  var GRADE_INFO = {
    S: { label: 'S급', name: '미개봉급', coef: 0.78, desc: '개봉했어도 흔적이 거의 없는 새것 같은 상태' },
    A: { label: 'A급', name: '깨끗함', coef: 0.62, desc: '사용감이 적고 스크래치가 거의 없는 상태' },
    B: { label: 'B급', name: '사용감', coef: 0.48, desc: '스크래치·변색 등 사용감이 눈에 보이는 상태' },
    C: { label: 'C급', name: '하자·많이 사용', coef: 0.32, desc: '하자·고장 이력이 있거나 오래 쓴 상태' }
  };
  var USAGE_MAP = {
    new: { label: '0~6개월', coef: 1.0 },
    m6: { label: '6~12개월', coef: 0.92 },
    y1: { label: '1~2년', coef: 0.82 },
    y2: { label: '2~3년', coef: 0.72 },
    old: { label: '3년 이상', coef: 0.6 }
  };
  var CATEGORY_INFO = {
    digital: { label: '디지털·가전', tags: ['#가전', '#디지털'] },
    fashion: { label: '패션·잡화', tags: ['#패션', '#잡화'] },
    living: { label: '생활용품', tags: ['#생활용품', '#리빙'] },
    furniture: { label: '가구', tags: ['#가구', '#인테리어'] },
    sports: { label: '스포츠·레저', tags: ['#스포츠', '#레저'] },
    kids: { label: '유아·아동', tags: ['#육아', '#유아용품'] },
    other: { label: '기타', tags: ['#중고물품'] }
  };
  var PART_LABELS = {
    box: '박스',
    charger: '충전기·케이블',
    case: '케이스/파우치',
    manual: '설명서·보증서',
    receipt: '정품 영수증'
  };

  var state = {
    grade: 'A',
    trade: 'both',
    tone: 'formal',
    ai: null // { summary, listedPrice }
  };
  var listingCurrent = { title: '', body: '', tags: '' };

  function roundPrice(n) {
    if (!(n > 0)) return 0;
    var unit = n >= 300000 ? 5000 : n >= 100000 ? 2000 : n >= 30000 ? 1000 : n >= 5000 ? 500 : 100;
    return Math.max(unit, Math.round(n / unit) * unit);
  }

  function calcPrices() {
    var retailEl = $('retailInput');
    var retail = parseFloat(retailEl && retailEl.value);
    if (!(retail > 0)) return null;
    var g = GRADE_INFO[state.grade] || GRADE_INFO.A;
    var u = USAGE_MAP[($('usageSelect') && $('usageSelect').value) || 'y1'] || USAGE_MAP.y1;
    var raw = retail * g.coef * u.coef;
    var fair = roundPrice(raw);
    var fast = roundPrice(raw * 0.86);
    var high = roundPrice(raw * 1.1);
    if (fast >= fair) fast = Math.max(100, roundPrice(fair * 0.9));
    if (high <= fair) high = roundPrice(fair * 1.08);
    var ratio = fair / retail;
    var depRate = Math.round((1 - fair / retail) * 100);
    return {
      retail: retail,
      raw: raw,
      fair: fair,
      fast: fast,
      high: high,
      ratio: ratio,
      depRate: depRate,
      gradeKey: state.grade,
      gradeCoef: g.coef,
      usageCoef: u.coef,
      usageLabel: u.label
    };
  }

  /* ---------- 검색 링크 ---------- */
  function partnerId() {
    var saved = '';
    try { saved = localStorage.getItem(LS_PARTNER) || ''; } catch (e) { saved = ''; }
    var p = ($('adminPartner') && $('adminPartner').value.trim()) || '';
    var id = (p || saved || PARTNER_ID).replace(/[^A-Za-z0-9]/g, '');
    return id || PARTNER_ID;
  }
  function coupangSearchUrl(query, subId) {
    return 'https://www.coupang.com/np/search?q=' + encodeURIComponent(query) +
      '&lptag=' + encodeURIComponent(partnerId()) + '&subId=' + encodeURIComponent(subId || 'danggeunscan');
  }
  function naverSearchUrl(query) {
    return 'https://search.shopping.naver.com/search/all?query=' + encodeURIComponent(query);
  }
  function searchQuery() {
    var brand = ($('brandInput') && $('brandInput').value.trim()) || '';
    var model = ($('modelInput') && $('modelInput').value.trim()) || '';
    if (!model) return brand;
    if (brand && model.toLowerCase().indexOf(brand.toLowerCase()) === -1) return brand + ' ' + model;
    return model;
  }
  function updateQuickLinks() {
    var q = searchQuery();
    var cEl = $('linkCoupang');
    var nEl = $('linkNaver');
    if (cEl) {
      if (q) { cEl.href = coupangSearchUrl(q, 'danggeunscan'); cEl.classList.remove('is-off'); cEl.removeAttribute('aria-disabled'); }
      else { cEl.href = '#'; cEl.classList.add('is-off'); cEl.setAttribute('aria-disabled', 'true'); }
    }
    if (nEl) {
      if (q) { nEl.href = naverSearchUrl(q); nEl.classList.remove('is-off'); nEl.removeAttribute('aria-disabled'); }
      else { nEl.href = '#'; nEl.classList.add('is-off'); nEl.setAttribute('aria-disabled', 'true'); }
    }
  }
  function initPackLinks() {
    var map = {
      linkPackBubble: ['에어캡 뽁뽁이', 'danggeunscan_pack_bubble'],
      linkPackBox: ['택배박스', 'danggeunscan_pack_box'],
      linkPackTape: ['포장 테이프', 'danggeunscan_pack_tape']
    };
    Object.keys(map).forEach(function (id) {
      var el = $(id);
      if (el) el.href = coupangSearchUrl(map[id][0], map[id][1]);
    });
  }

  /* ---------- 등급·태그 표시 ---------- */
  function syncGradeUI() {
    var g = GRADE_INFO[state.grade] || GRADE_INFO.A;
    var group = $('gradeGroup');
    if (group) {
      var btns = group.querySelectorAll('[data-grade]');
      for (var i = 0; i < btns.length; i += 1) {
        btns[i].setAttribute('aria-pressed', btns[i].getAttribute('data-grade') === state.grade ? 'true' : 'false');
      }
    }
    var pill = $('gradePill');
    if (pill) pill.textContent = g.label;
    var desc = $('gradeDesc');
    if (desc) desc.textContent = g.desc;
  }
  function setGrade(grade) {
    if (!GRADE_INFO[grade]) return;
    state.grade = grade;
    syncGradeUI();
  }
  function syncSegGroup(groupId, attr, value) {
    var group = $(groupId);
    if (!group) return;
    var btns = group.querySelectorAll('[' + attr + ']');
    for (var i = 0; i < btns.length; i += 1) {
      btns[i].setAttribute('aria-pressed', btns[i].getAttribute(attr) === value ? 'true' : 'false');
    }
  }
  function currentCategory() {
    var sel = $('categorySelect');
    var key = (sel && sel.value) || 'other';
    return CATEGORY_INFO[key] ? key : 'other';
  }
  function updateCategoryTagRead() {
    var cat = CATEGORY_INFO[currentCategory()];
    var el = $('categoryTagRead');
    if (el) el.value = cat.tags.join(' ');
  }

  /* ---------- 시세 결과 렌더 ---------- */
  function renderPrice() {
    var calc = calcPrices();
    var grid = $('priceGrid');
    var empty = $('priceEmpty');
    var dep = $('depreciationBadge');
    var breakdown = $('priceBreakdown');
    var warn = $('inversionWarn');
    var warnText = $('inversionText');

    var fastEl = $('priceFast'), fairEl = $('priceFair'), highEl = $('priceHigh');

    if (!calc) {
      if (fastEl) fastEl.textContent = '—';
      if (fairEl) fairEl.textContent = '—';
      if (highEl) highEl.textContent = '—';
      if (grid) grid.classList.add('is-empty');
      if (empty) empty.hidden = false;
      if (dep) dep.hidden = true;
      if (breakdown) breakdown.hidden = true;
      if (warn) warn.hidden = true;
      renderAiNote();
      return;
    }

    if (fastEl) fastEl.textContent = fmtWon(calc.fast);
    if (fairEl) fairEl.textContent = fmtWon(calc.fair);
    if (highEl) highEl.textContent = fmtWon(calc.high);
    if (grid) grid.classList.remove('is-empty');
    if (empty) empty.hidden = true;
    if (dep) {
      dep.hidden = false;
      dep.textContent = '감가율 ' + calc.depRate + '%';
    }
    if (breakdown) {
      breakdown.hidden = false;
      breakdown.innerHTML = '신품가 ' + fmtWon(calc.retail) + ' × ' + calc.gradeKey + '급 ' +
        Math.round(calc.gradeCoef * 100) + '% × ' + escHtml(calc.usageLabel) + ' ' + calc.usageCoef.toFixed(2) +
        ' = ' + fmtWon(calc.raw) + ' → <b>' + fmtWon(calc.fair) + '</b>으로 반올림';
    }

    var showWarn = calc.ratio >= INVERSION_THRESHOLD;
    if (warn) warn.hidden = !showWarn;
    if (showWarn && warnText) {
      var pct = Math.round(calc.ratio * 100);
      if (calc.ratio >= 1) {
        warnText.innerHTML = '<b>중고 제값가(' + fmtWon(calc.fair) + ')가 신품가(' + fmtWon(calc.retail) +
          ')보다 높아요.</b> 신품 최저가를 다시 확인하거나 판매가를 낮춰 잡으세요.';
      } else {
        warnText.innerHTML = '<b>제값가가 신품가의 ' + pct + '%</b>예요. 쿠팡 새 제품 최저가가 더 낮을 수 있으니 ' +
          '새 제품 가격을 먼저 확인하고 판매가를 정하세요. 지금 비율이면 중고 메리트가 적어 늦게 팔릴 수 있어요.';
      }
    }
    renderAiNote();
  }

  function renderAiNote() {
    var el = $('aiNote');
    if (!el) return;
    if (!state.ai || !state.ai.summary) { el.hidden = true; el.innerHTML = ''; return; }
    var html = state.ai.summary;
    if (state.ai.listedPrice) {
      var calc = calcPrices();
      var listed = fmtWon(state.ai.listedPrice);
      if (calc) {
        var diff = state.ai.listedPrice - calc.fair;
        if (diff > 0) html += ' 매물 희망가 ' + listed + '은 적정가보다 <b>' + fmtWon(diff) + '</b> 높아요.';
        else if (diff < 0) html += ' 매물 희망가 ' + listed + '은 적정가보다 <b>' + fmtWon(-diff) + '</b> 낮아요 — 빠르게 팔릴 가격이에요.';
        else html += ' 매물 희망가 ' + listed + '은 적정가와 같아요.';
      } else {
        html += ' 매물에 적힌 가격은 ' + listed + '이에요.';
      }
    }
    el.innerHTML = html;
    el.hidden = false;
  }

  /* ---------- 판매글 생성 ---------- */
  function getParts() {
    var out = [];
    var group = $('partsGroup');
    if (!group) return out;
    var inputs = group.querySelectorAll('input[type="checkbox"]');
    for (var i = 0; i < inputs.length; i += 1) {
      if (inputs[i].checked && PART_LABELS[inputs[i].value]) out.push(PART_LABELS[inputs[i].value]);
    }
    return out;
  }
  function setParts(list) {
    var group = $('partsGroup');
    if (!group) return;
    var inputs = group.querySelectorAll('input[type="checkbox"]');
    for (var i = 0; i < inputs.length; i += 1) {
      inputs[i].checked = list.indexOf(inputs[i].value) !== -1;
    }
  }

  function listingPrice(calc) {
    var sel = $('listingPriceSelect');
    var basis = (sel && sel.value) || 'fair';
    if (basis === 'custom') {
      var custom = parseFloat($('listingPriceCustom') && $('listingPriceCustom').value);
      return custom > 0 ? roundPrice(custom) : (calc ? calc.fair : null);
    }
    if (!calc) return null;
    if (basis === 'fast') return calc.fast;
    if (basis === 'high') return calc.high;
    return calc.fair;
  }

  function mapCategoryFromAi(value) {
    var v = String(value || '').trim().toLowerCase();
    if (CATEGORY_INFO[v]) return v;
    if (/digital|전자|가전|디지털|it|device|electronics/.test(v)) return 'digital';
    if (/fashion|패션|잡화|의류|신발|가방|명품/.test(v)) return 'fashion';
    if (/living|생활|주방|욕실|생필품/.test(v)) return 'living';
    if (/furniture|가구|침대|의자|책상/.test(v)) return 'furniture';
    if (/sport|스포츠|레저|자전거|캠핑|운동/.test(v)) return 'sports';
    if (/kids|유아|아동|유모차|장난감/.test(v)) return 'kids';
    return 'other';
  }

  function clipTitle(t) {
    t = String(t || '').replace(/\s+/g, ' ').trim();
    if (t.length <= 40) return t;
    return t.slice(0, 39).replace(/\s+$/, '') + '…';
  }

  function buildListing() {
    var model = ($('modelInput') && $('modelInput').value.trim()) || '';
    var brand = ($('brandInput') && $('brandInput').value.trim()) || '';
    var calc = calcPrices();
    var g = GRADE_INFO[state.grade] || GRADE_INFO.A;
    var usage = USAGE_MAP[($('usageSelect') && $('usageSelect').value) || 'y1'] || USAGE_MAP.y1;
    var flaw = ($('flawInput') && $('flawInput').value.trim()) || '';
    var parts = getParts();
    var partsLine = parts.join(', ');
    var price = listingPrice(calc);
    var priceText = price ? fmtWon(price) : '가격 협의';
    var fullName = brand && model.toLowerCase().indexOf(brand.toLowerCase()) === -1 ? brand + ' ' + model : model;
    var trade = state.trade;
    var tone = state.tone;

    if (!model) {
      return {
        title: '모델명을 넣으면 판매글 제목이 여기에 나와요.',
        body: '물건 정보를 채우면 당근·번개장터에 바로 붙일 수 있는 본문이 만들어져요.',
        tags: '#당근마켓 #번개장터 #중고거래',
        empty: true
      };
    }

    var title;
    if (tone === 'formal') title = '[' + g.label + '] ' + model + ' 판매합니다';
    else if (tone === 'cool') title = model + ' ' + g.label + (price ? ' ' + fmtWon(price) + '에 팔아요' : ' 팔아요');
    else title = '[' + g.label + '] ' + fullName + (parts.length ? ' · ' + parts[0] + ' 포함' : '') + ' 판매';
    title = clipTitle(title);

    var body;
    if (tone === 'formal') {
      var tradeFormal = trade === 'direct'
        ? '직거래만 가능해요. 가까운 역이나 편한 장소에서 시간 맞춰 뵙겠습니다.'
        : trade === 'shipping'
          ? '택배 거래도 가능해요. 에어캡으로 꼼꼼하게 포장해서 보내 드리고, 택배비는 선불로 부담해 주세요.'
          : '직거래·택배 모두 가능해요. 편한 방법으로 선택해 주세요. (택배는 선불)';
      body = [
        '안녕하세요! 사용하던 ' + model + ' 정리해서 판매합니다.',
        '',
        '■ 상품 정보',
        '· 모델명: ' + fullName,
        '· 상태: ' + g.label + ' — ' + g.desc,
        '· 사용 기간: ' + usage.label,
        '· 구성품: ' + (partsLine || '본체만'),
        '',
        '■ 참고사항',
        flaw || '눈에 띄는 하자는 없고 사진과 같은 상태예요.',
        '',
        '■ 거래 안내',
        '· 가격: ' + priceText,
        '· ' + tradeFormal,
        '',
        '사진에 잘 안 보이는 부분은 추가로 보내 드릴게요.',
        '궁금하신 점은 편하게 채팅 주세요. 서로 기분 좋게 거래해요 :)'
      ].join('\n');
    } else if (tone === 'cool') {
      var tradeCool = trade === 'direct'
        ? '직거래만 해요. 편한 시간에 맞추면 보여드리고 바로 가져가시면 돼요.'
        : trade === 'shipping'
          ? '택배 가능. 뽁뽁이로 꼼꼼하게 포장해서 보내요. 택배비 선불.'
          : '직거래든 택배든 편한 쪽으로 해요. 택배비 선불.';
      body = [
        model + ' ' + g.label + ' 팔아요.',
        '· 상태: ' + g.desc,
        '· 사용: ' + usage.label,
        '· 구성: ' + (partsLine || '본체만'),
        flaw ? '· 참고: ' + flaw : '· 하자 없이 깔끔해요',
        '· 가격: ' + priceText,
        '',
        tradeCool,
        '네고는 정중히 사양할게요. 상태 확인하고 편하게 가져가세요.'
      ].join('\n');
    } else {
      var tradeSpec = trade === 'direct'
        ? '직거래 (가까운 역 주변 가능)'
        : trade === 'shipping'
          ? '택배 (꼼꼼 포장 발송, 택배비 선불)'
          : '직거래 · 택배 모두 가능 (택배비 선불)';
      body = [
        '[' + g.label + '] ' + fullName + ' 판매합니다.',
        '',
        '▶ 상태: ' + g.desc,
        '▶ 사용 기간: ' + usage.label,
        '▶ 구성품: ' + (partsLine || '본체만'),
        '▶ 특이사항: ' + (flaw || '없음'),
        '▶ 거래 방식: ' + tradeSpec,
        '▶ 가격: ' + priceText,
        '',
        '정확한 모델명과 상태를 확인하고 판매합니다. 문의하실 때 원하는 거래 방식을 함께 알려 주세요.'
      ].join('\n');
    }

    var cat = CATEGORY_INFO[currentCategory()];
    var coreWords = model.replace(/[()\[\]·,\/]/g, ' ').replace(/\+/g, ' ').trim().split(/\s+/).filter(Boolean).slice(0, 3);
    var tags = ['#당근마켓', '#번개장터', '#중고거래'];
    if (coreWords.length) tags.push('#' + coreWords.join(''));
    if (brand && brand.replace(/\s+/g, '')) tags.push('#' + brand.replace(/[^\w가-힣]/g, ''));
    tags = tags.concat(cat.tags);
    tags.push('#' + g.label);
    if (trade === 'direct') tags.push('#직거래');
    else if (trade === 'shipping') tags.push('#택배거래');
    else { tags.push('#직거래'); tags.push('#택배거래'); }
    // 중복 제거 + 최대 10개
    var seen = {};
    var uniq = [];
    for (var i = 0; i < tags.length; i += 1) {
      var t = tags[i];
      if (!t || t === '#' || seen[t]) continue;
      seen[t] = true;
      uniq.push(t);
      if (uniq.length >= 10) break;
    }

    return { title: title, body: body, tags: uniq.join(' '), empty: false };
  }

  function renderListing() {
    var out = buildListing();
    listingCurrent = out;
    var titleEl = $('listingTitle');
    var bodyEl = $('listingBody');
    var tagsEl = $('listingTags');
    var countEl = $('titleCount');
    if (titleEl) titleEl.textContent = out.title;
    if (bodyEl) bodyEl.textContent = out.body;
    if (tagsEl) tagsEl.textContent = out.tags;
    if (countEl) countEl.textContent = (out.empty ? 0 : out.title.length) + '/40';
  }

  function updateAll() {
    syncGradeUI();
    updateCategoryTagRead();
    updateQuickLinks();
    renderPrice();
    renderListing();
  }

  /* ---------- 샘플 4종 ---------- */
  var SAMPLES = {
    airpods: {
      brand: 'Apple', model: '에어팟 프로 2 (USB-C)', category: 'digital',
      grade: 'A', usage: 'y1', retail: 359000,
      flaw: '왼쪽 유닛에 미세 스크래치, 박스·케이스·케이블 포함',
      parts: ['box', 'charger', 'case']
    },
    airwrap: {
      brand: 'Dyson', model: '다이슨 에어랩 멀티 스타일러 컴플리트 (HS05)', category: 'digital',
      grade: 'A', usage: 'y1', retail: 599000,
      flaw: '노즐 전부 있음, 본체 사용감 적음', parts: ['box', 'case', 'manual']
    },
    switch: {
      brand: 'Nintendo', model: '닌텐도 스위치 OLED (화이트)', category: 'digital',
      grade: 'B', usage: 'y1', retail: 439000,
      flaw: '본체·독에 잔기스 있음, 조이콘·액정 정상', parts: ['box', 'charger']
    },
    ipad: {
      brand: 'Apple', model: '아이패드 10세대 64GB (Wi-Fi)', category: 'digital',
      grade: 'A', usage: 'm6', retail: 599000,
      flaw: '액정 깨끗함, 충전기·케이블 포함', parts: ['box', 'charger']
    }
  };

  function applySample(key) {
    var s = SAMPLES[key];
    if (!s) return;
    var brandEl = $('brandInput'), modelEl = $('modelInput'), catEl = $('categorySelect'), retailEl = $('retailInput');
    if (brandEl) brandEl.value = s.brand;
    if (modelEl) modelEl.value = s.model;
    if (catEl) catEl.value = s.category;
    if (retailEl) retailEl.value = s.retail;
    var flawEl = $('flawInput');
    if (flawEl) flawEl.value = s.flaw;
    var usageEl = $('usageSelect');
    if (usageEl) usageEl.value = s.usage;
    setParts(s.parts);
    state.ai = null;
    if (state.grade !== s.grade) setGrade(s.grade); else syncGradeUI();
    updateAll();
    toast('샘플을 채웠어요 — 시세와 판매글을 확인해 보세요');
    var target = $('resultSection');
    if (target) {
      try { target.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { target.scrollIntoView(); }
    }
  }

  /* ---------- 카메라 ---------- */
  var camStream = null;
  var camFacing = 'environment';

  function stopCamera() {
    if (camStream) {
      camStream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* 무시 */ } });
      camStream = null;
    }
    var video = $('camVideo');
    if (video) { try { video.srcObject = null; } catch (e) { /* 무시 */ } }
    var overlay = $('cameraOverlay');
    if (overlay) overlay.hidden = true;
  }

  async function startCamera(facing) {
    var overlay = $('cameraOverlay');
    var video = $('camVideo');
    if (!overlay || !video) return;
    stopCamera();
    overlay.hidden = false;
    var constraintsList = [
      { video: { facingMode: { ideal: facing }, width: { ideal: 1920 }, height: { ideal: 1440 } }, audio: false },
      { video: { facingMode: facing, width: { ideal: 1280 } }, audio: false },
      { video: true, audio: false }
    ];
    var lastErr = null;
    for (var i = 0; i < constraintsList.length; i += 1) {
      try {
        camStream = await navigator.mediaDevices.getUserMedia(constraintsList[i]);
        break;
      } catch (err) {
        lastErr = err;
        camStream = null;
      }
    }
    if (!camStream) {
      overlay.hidden = true;
      var msg = '카메라를 열 수 없어요.';
      if (lastErr && lastErr.name === 'NotAllowedError') msg += ' 브라우저에서 카메라 권한을 허용해 주세요.';
      else if (lastErr && lastErr.name === 'NotFoundError') msg += ' 카메라가 없는 기기예요. 사진 선택을 이용해 주세요.';
      status(msg + ' 대신 사진·캡처 선택으로도 스캔할 수 있어요.', 'error');
      return;
    }
    video.srcObject = camStream;
    video.setAttribute('playsinline', '');
    try { await video.play(); } catch (e) { /* 자동 재생 실패는 무시 */ }
  }

  async function switchCamera() {
    camFacing = camFacing === 'environment' ? 'user' : 'environment';
    await startCamera(camFacing);
    toast(camFacing === 'environment' ? '후면 카메라' : '전면 카메라');
  }

  function captureFrame() {
    var video = $('camVideo');
    if (!video || !video.videoWidth) { status('카메라 화면이 아직 준비되지 않았어요. 잠시 후 다시 눌러 주세요.', 'error'); return; }
    var maxSide = 1400;
    var w = video.videoWidth;
    var h = video.videoHeight;
    var scale = Math.min(1, maxSide / Math.max(w, h));
    var canvas = document.createElement('canvas');
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    var ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    var dataUrl = canvas.toDataURL('image/jpeg', 0.82);
    stopCamera();
    analyzeImage(dataUrl, '카메라');
  }

  /* ---------- 이미지 축소 ---------- */
  function resizeDataUrl(sourceUrl, maxSide, quality) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () {
        var scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        var canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        var ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        try { resolve(canvas.toDataURL('image/jpeg', quality || 0.82)); } catch (e) { reject(e); }
      };
      img.onerror = function () { reject(new Error('이미지를 읽을 수 없어요')); };
      img.src = sourceUrl;
    });
  }

  function fileToDataUrl(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || '')); };
      reader.onerror = function () { reject(new Error('파일을 읽지 못했어요')); };
      reader.readAsDataURL(file);
    });
  }

  async function analyzeFile(file, sourceLabel) {
    if (!file) return;
    if (!/^image\//.test(file.type || '')) { status('사진 파일만 올릴 수 있어요.', 'error'); return; }
    if (file.size > 12 * 1024 * 1024) { status('사진이 너무 커요(12MB 이하). 조금 줄여서 다시 올려 주세요.', 'error'); return; }
    status((sourceLabel || '사진') + ' 준비 중…', 'busy');
    try {
      var raw = await fileToDataUrl(file);
      var small = await resizeDataUrl(raw, 1400, 0.82);
      await analyzeImage(small, sourceLabel);
    } catch (err) {
      status('사진을 처리하지 못했어요: ' + (err && err.message ? err.message : '알 수 없는 오류'), 'error');
    }
  }

  function simpleHash(str) {
    var h = 5381;
    for (var i = 0; i < str.length; i += 97) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36) + '_' + str.length;
  }

  /* ---------- AI 분석 ---------- */
  var analyzing = false;
  async function analyzeImage(dataUrl, sourceLabel) {
    if (analyzing) { status('이전 사진을 읽는 중이에요. 잠시만요.', 'busy'); return; }
    analyzing = true;
    status((sourceLabel || '사진') + '에서 물건을 읽는 중이에요…', 'busy');

    var cacheKey = 'danggeunscan.scan.' + simpleHash(dataUrl);
    try {
      var cachedRaw = localStorage.getItem(cacheKey);
      if (cachedRaw) {
        var cached = JSON.parse(cachedRaw);
        if (cached && cached.ts && Date.now() - cached.ts < 12 * 60 * 60 * 1000 && cached.result) {
          applyAnalysis(cached.result);
          status('같은 사진의 이전 분석 결과를 썼어요.', '');
          analyzing = false;
          return;
        }
      }
    } catch (e) { /* 캐시 없음 */ }

    try {
      var res = await fetch('./api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: dataUrl })
      });
      var data = null;
      try { data = await res.json(); } catch (e) { data = null; }

      if (!res.ok || !data || data.ok !== true) {
        var reason = (data && data.message) ? data.message : ('분석 서버가 응답하지 않았어요 (HTTP ' + res.status + ')');
        status(reason + ' 직접 입력으로도 바로 계산할 수 있어요.', 'error');
        analyzing = false;
        return;
      }
      if (!data.result) {
        status((data.message || '사진에서 물건을 특정하지 못했어요.') + ' 모델명이 잘 보이게 다시 찍거나 직접 입력해 주세요.', 'error');
        analyzing = false;
        return;
      }
      applyAnalysis(data.result);
      try { localStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), result: data.result })); } catch (e) { /* 무시 */ }
      status('사진에서 "' + (data.result.model || '물건') + '" 정보를 읽었어요. 값이 맞는지 확인해 주세요.', '');
      setTimeout(function () { status('', ''); }, 5000);
    } catch (err) {
      status('네트워크 오류로 사진을 보내지 못했어요. 연결을 확인하고 다시 시도해 주세요.', 'error');
    } finally {
      analyzing = false;
    }
  }

  function applyAnalysis(result) {
    if (!result) return;
    var brandEl = $('brandInput'), modelEl = $('modelInput'), catEl = $('categorySelect'),
      retailEl = $('retailInput'), flawEl = $('flawInput');
    if (brandEl) brandEl.value = result.brand || '';
    if (modelEl) modelEl.value = result.model || '';
    if (catEl) catEl.value = mapCategoryFromAi(result.category);
    if (retailEl) retailEl.value = result.retailPrice != null ? result.retailPrice : '';
    if (flawEl) flawEl.value = result.conditionNote || '';
    if (result.conditionGrade && GRADE_INFO[result.conditionGrade]) setGrade(result.conditionGrade);
    else setGrade('B');

    var name = (result.brand ? result.brand + ' ' : '') + (result.model || '물건');
    var bits = '사진에서 <b>' + escHtml(name) + '</b> ' + escHtml(state.grade) + '급';
    if (result.retailPrice) bits += ' · 예상 신품가 <b>' + fmtWon(result.retailPrice) + '</b>';
    if (typeof result.confidence === 'number' && isFinite(result.confidence)) {
      bits += ' (신뢰도 ' + Math.round(result.confidence * 100) + '%)';
    }
    bits += '으로 읽었어요.';
    state.ai = { summary: bits, listedPrice: (result.listedPrice && result.listedPrice > 0) ? result.listedPrice : null };

    updateAll();
    var target = $('resultSection');
    if (target) {
      try { target.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { target.scrollIntoView(); }
    }
  }

  /* ---------- 복사 ---------- */
  async function copyText(text, okMsg) {
    if (!text) { toast('복사할 내용이 없어요'); return; }
    var ok = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch (e) { ok = false; }
    if (!ok) {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '0';
        ta.style.left = '0';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch (e2) { ok = false; }
    }
    toast(ok ? (okMsg || '복사했어요') : '길게 눌러 직접 복사해 주세요');
  }

  /* ---------- 공유 링크(?p=) ---------- */
  function b64urlEncode(str) {
    var bytes = new TextEncoder().encode(str);
    var bin = '';
    for (var i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function b64urlDecode(str) {
    var s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    var bin = atob(s);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function buildShareLink() {
    var name = ($('adminName') && $('adminName').value.trim()) || '';
    var price = parseFloat($('adminPrice') && $('adminPrice').value);
    var retail = parseFloat($('adminRetail') && $('adminRetail').value);
    var grade = ($('adminGrade') && $('adminGrade').value) || '';
    var link = ($('adminLink') && $('adminLink').value.trim()) || '';
    var note = ($('adminNote') && $('adminNote').value.trim()) || '';
    var partner = ($('adminPartner') && $('adminPartner').value.trim()) || PARTNER_ID;
    var warn = $('shareWarn');
    var out = $('shareOut');

    if (!name) { if (out) { out.hidden = false; out.textContent = '모델명을 먼저 넣어 주세요.'; } return; }
    if (link) {
      var okLink = false;
      try {
        var u = new URL(link);
        okLink = u.protocol === 'https:' && /(^|\.)link\.coupang\.com$/.test(u.hostname);
      } catch (e) { okLink = false; }
      if (!okLink) {
        if (warn) warn.hidden = false;
        if (out) out.hidden = true;
        return;
      }
    }
    if (warn) warn.hidden = true;

    var payload = { v: 1, n: name.slice(0, 60) };
    if (isFinite(price) && price > 0) payload.p = Math.round(price);
    if (isFinite(retail) && retail > 0) payload.r = Math.round(retail);
    if (GRADE_INFO[grade]) payload.g = grade;
    if (note) payload.note = note.slice(0, 70);
    if (link) payload.l = link;
    if (partner) payload.pid = String(partner).replace(/[^A-Za-z0-9]/g, '').slice(0, 20);

    var url = location.origin + location.pathname + '?p=' + b64urlEncode(JSON.stringify(payload));
    if (out) {
      out.hidden = false;
      out.textContent = url;
      out.dataset.url = url;
    }
    var copyBtn = $('btnCopyShare');
    if (copyBtn) copyBtn.hidden = false;
    try { localStorage.setItem(LS_PARTNER, payload.pid || PARTNER_ID); } catch (e) { /* 무시 */ }
    updateQuickLinks();
    toast('공유 링크를 만들었어요');
  }

  function copyShareLink() {
    var out = $('shareOut');
    var url = (out && (out.dataset.url || out.textContent)) || '';
    copyText(url, '공유 링크를 복사했어요');
  }

  function showPromoFromUrl() {
    var raw = '';
    try { raw = new URLSearchParams(location.search).get('p') || ''; } catch (e) { raw = ''; }
    if (!raw) return;
    var data = null;
    try { data = JSON.parse(b64urlDecode(raw)); } catch (e) { data = null; }
    if (!data || !data.n) return;

    var card = $('promoCard');
    var nameEl = $('promoName');
    var priceEl = $('promoPrice');
    var metaEl = $('promoMeta');
    var noteEl = $('promoNote');
    var buy = $('promoBuy');
    if (!card) return;

    if (nameEl) nameEl.textContent = data.n;
    if (priceEl) {
      if (data.p) { priceEl.hidden = false; priceEl.textContent = '적정 중고가 ' + fmtWon(data.p); }
      else priceEl.hidden = true;
    }
    if (metaEl) {
      var metas = [];
      if (data.r) metas.push('신품가 ' + fmtWon(data.r));
      if (data.g && GRADE_INFO[data.g]) metas.push(data.g + '급');
      if (metas.length) { metaEl.hidden = false; metaEl.textContent = metas.join(' · '); }
      else metaEl.hidden = true;
    }
    if (noteEl) {
      if (data.note) { noteEl.hidden = false; noteEl.textContent = data.note; }
      else noteEl.hidden = true;
    }
    if (buy) {
      var href = '';
      if (data.l) {
        try {
          var u = new URL(data.l);
          if (u.protocol === 'https:' && /(^|\.)link\.coupang\.com$/.test(u.hostname)) href = data.l;
        } catch (e) { href = ''; }
      }
      if (!href && data.n) href = coupangSearchUrl(data.n, 'danggeunscan_share');
      buy.href = href || '#';
    }
    card.hidden = false;

    // 이름·신품가·등급 입력칸도 채워 두면 시세를 이어서 계산할 수 있다
    if ($('modelInput') && !$('modelInput').value) $('modelInput').value = data.n;
    if (data.r && $('retailInput') && !$('retailInput').value) $('retailInput').value = data.r;
    if (data.g && GRADE_INFO[data.g]) setGrade(data.g);
    updateAll();
  }

  /* ---------- 관리자: AI 연결 확인 ---------- */
  async function checkAi() {
    var stateEl = $('aiState');
    if (stateEl) stateEl.textContent = '확인 중…';
    try {
      var res = await fetch('./api/analyze', { method: 'GET' });
      var data = await res.json().catch(function () { return null; });
      if (res.ok && data && data.ok) {
        var parts = [];
        parts.push(data.configured ? 'AI 연결됨' : 'API 키 미설정');
        if (data.model) parts.push(data.model);
        if (data.remaining != null) parts.push('오늘 남은 횟수 ' + data.remaining);
        if (stateEl) { stateEl.textContent = parts.join(' · '); stateEl.className = 'ai-state ok'; }
      } else {
        if (stateEl) { stateEl.textContent = '응답 이상 (HTTP ' + res.status + ')'; stateEl.className = 'ai-state bad'; }
      }
    } catch (e) {
      if (stateEl) { stateEl.textContent = '네트워크 오류'; stateEl.className = 'ai-state bad'; }
    }
  }

  /* ---------- 이벤트 묶기 ---------- */
  function bind() {
    var btnCamera = $('btnCamera');
    var btnAlbum = $('btnAlbum');
    var fileCamera = $('fileCamera');
    var fileAlbum = $('fileAlbum');

    if (btnCamera) {
      btnCamera.addEventListener('click', function () {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          if (fileCamera) fileCamera.click();
          return;
        }
        startCamera(camFacing);
      });
    }
    if (btnAlbum) btnAlbum.addEventListener('click', function () { if (fileAlbum) fileAlbum.click(); });
    if (fileCamera) {
      fileCamera.addEventListener('change', function () {
        var f = fileCamera.files && fileCamera.files[0];
        fileCamera.value = '';
        if (f) analyzeFile(f, '카메라 사진');
      });
    }
    if (fileAlbum) {
      fileAlbum.addEventListener('change', function () {
        var f = fileAlbum.files && fileAlbum.files[0];
        fileAlbum.value = '';
        if (f) analyzeFile(f, '앨범 사진');
      });
    }

    var camClose = $('btnCamClose');
    if (camClose) camClose.addEventListener('click', stopCamera);
    var camSwitch = $('btnCamSwitch');
    if (camSwitch) camSwitch.addEventListener('click', switchCamera);
    var shutter = $('btnShutter');
    if (shutter) shutter.addEventListener('click', captureFrame);
    var overlay = $('cameraOverlay');
    if (overlay) {
      overlay.addEventListener('click', function (e) {
        if (e.target === overlay) stopCamera();
      });
    }
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) stopCamera();
    });
    window.addEventListener('pagehide', stopCamera);

    // 직접 입력으로 이동
    var btnDirect = $('btnDirect');
    if (btnDirect) {
      btnDirect.addEventListener('click', function () {
        var target = $('infoPanel');
        if (target) {
          try { target.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { target.scrollIntoView(); }
        }
        var m = $('modelInput');
        if (m) setTimeout(function () { try { m.focus(); } catch (e) { /* 무시 */ } }, 250);
      });
    }

    // 샘플
    var chips = $('sampleChips');
    if (chips) {
      chips.addEventListener('click', function (e) {
        var btn = e.target.closest ? e.target.closest('[data-sample]') : null;
        if (btn) applySample(btn.getAttribute('data-sample'));
      });
    }

    // 등급 선택
    var gradeGroup = $('gradeGroup');
    if (gradeGroup) {
      gradeGroup.addEventListener('click', function (e) {
        var btn = e.target.closest ? e.target.closest('[data-grade]') : null;
        if (!btn) return;
        setGrade(btn.getAttribute('data-grade'));
        renderPrice();
        renderListing();
      });
    }
    // 거래 방식
    var tradeGroup = $('tradeGroup');
    if (tradeGroup) {
      tradeGroup.addEventListener('click', function (e) {
        var btn = e.target.closest ? e.target.closest('[data-trade]') : null;
        if (!btn) return;
        state.trade = btn.getAttribute('data-trade');
        syncSegGroup('tradeGroup', 'data-trade', state.trade);
        renderListing();
      });
    }
    // 말투
    var toneGroup = $('toneGroup');
    if (toneGroup) {
      toneGroup.addEventListener('click', function (e) {
        var btn = e.target.closest ? e.target.closest('[data-tone]') : null;
        if (!btn) return;
        state.tone = btn.getAttribute('data-tone');
        syncSegGroup('toneGroup', 'data-tone', state.tone);
        renderListing();
      });
    }

    // 입력값 변화 → 즉시 계산·판매글 갱신
    ['brandInput', 'modelInput', 'retailInput', 'flawInput'].forEach(function (id) {
      var el = $(id);
      if (el) el.addEventListener('input', updateAll);
    });
    ['categorySelect', 'usageSelect'].forEach(function (id) {
      var el = $(id);
      if (el) el.addEventListener('change', updateAll);
    });
    var partsGroup = $('partsGroup');
    if (partsGroup) partsGroup.addEventListener('change', renderListing);
    var priceSel = $('listingPriceSelect');
    if (priceSel) {
      priceSel.addEventListener('change', function () {
        var wrap = $('listingCustomWrap');
        if (wrap) wrap.hidden = priceSel.value !== 'custom';
        renderListing();
      });
    }
    var priceCustom = $('listingPriceCustom');
    if (priceCustom) priceCustom.addEventListener('input', renderListing);

    // 최저가 링크 비어 있으면 이동 막기
    ['linkCoupang', 'linkNaver'].forEach(function (id) {
      var el = $(id);
      if (!el) return;
      el.addEventListener('click', function (e) {
        if (!searchQuery()) {
          e.preventDefault();
          toast('모델명을 먼저 넣으면 최저가로 바로 열려요');
        }
      });
    });

    // 판매글 복사·재생성
    var btnCopyTitle = $('btnCopyTitle');
    if (btnCopyTitle) btnCopyTitle.addEventListener('click', function () {
      if (listingCurrent.empty) { toast('모델명을 먼저 넣어 주세요'); return; }
      copyText(listingCurrent.title, '제목을 복사했어요');
    });
    var btnCopyBody = $('btnCopyBody');
    if (btnCopyBody) btnCopyBody.addEventListener('click', function () {
      if (listingCurrent.empty) { toast('모델명을 먼저 넣어 주세요'); return; }
      copyText(listingCurrent.body, '본문을 복사했어요');
    });
    var btnCopyTags = $('btnCopyTags');
    if (btnCopyTags) btnCopyTags.addEventListener('click', function () {
      if (listingCurrent.empty) { toast('모델명을 먼저 넣어 주세요'); return; }
      copyText(listingCurrent.tags, '해시태그를 복사했어요');
    });
    var btnCopyAll = $('btnCopyAll');
    if (btnCopyAll) btnCopyAll.addEventListener('click', function () {
      if (listingCurrent.empty) { toast('모델명을 먼저 넣어 주세요'); return; }
      var all = listingCurrent.title + '\n\n' + listingCurrent.body + '\n\n' + listingCurrent.tags;
      copyText(all, '제목+본문+해시태그를 복사했어요');
    });
    var btnGen = $('btnGenerateListing');
    if (btnGen) btnGen.addEventListener('click', function () {
      renderListing();
      toast('판매글을 새로 만들었어요');
    });

    // 공유 카드 닫기
    var promoClose = $('btnPromoClose');
    if (promoClose) {
      promoClose.addEventListener('click', function () {
        var card = $('promoCard');
        if (card) card.hidden = true;
      });
    }

    // 관리자
    var btnAdmin = $('btnAdmin');
    if (btnAdmin) btnAdmin.addEventListener('click', function () { setAdmin(true); });
    var btnExit = $('btnAdminExit');
    if (btnExit) btnExit.addEventListener('click', function () { setAdmin(false); });
    var btnMake = $('btnMakeShare');
    if (btnMake) btnMake.addEventListener('click', buildShareLink);
    var btnCopy = $('btnCopyShare');
    if (btnCopy) btnCopy.addEventListener('click', copyShareLink);
    var btnAi = $('btnAiCheck');
    if (btnAi) btnAi.addEventListener('click', checkAi);
    var partnerEl = $('adminPartner');
    if (partnerEl) {
      partnerEl.addEventListener('change', function () {
        try { localStorage.setItem(LS_PARTNER, partnerEl.value.trim() || PARTNER_ID); } catch (e) { /* 무시 */ }
        updateQuickLinks();
      });
    }
  }

  /* ---------- 서비스 워커 ---------- */
  function registerSW() {
    if (!('serviceWorker' in navigator)) return;
    // 새 서비스워커가 페이지를 넘겨받으면 한 번만 새로고침 (폰에 옛 버전이 남지 않게)
    var hadController = !!navigator.serviceWorker.controller;
    var reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (!hadController || reloaded) return;
      reloaded = true;
      location.reload();
    });
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('./sw.js').then(function (reg) {
        if (reg && reg.update) reg.update().catch(function () { /* 무시 */ });
      }).catch(function () { /* 등록 실패는 조용히 무시 */ });
    });
  }

  /* ---------- 시작 ---------- */
  function init() {
    applyAdminUI();
    initPackLinks();
    bind();
    syncGradeUI();
    syncSegGroup('tradeGroup', 'data-trade', state.trade);
    syncSegGroup('toneGroup', 'data-tone', state.tone);
    updateAll();
    showPromoFromUrl();
    registerSW();
    root.setAttribute('data-version', VERSION);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
