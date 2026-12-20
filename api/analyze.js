/* =========================================================
   당근시세스캔 (Danggeun Scan) — 물건 사진·매물 캡처 판독 /api/analyze
   - POST  /api/analyze  { image: 'data:image/jpeg;base64,...' }
       → 사진(실물 사진·당근/번개장터 매물 캡처·박스 라벨)에서
         브랜드·모델명·카테고리·상태 등급(S/A/B/C)·특이사항·예상 신품가·매물 희망가를
         JSON으로 돌려준다
   - GET   /api/analyze  → { ok, configured, model, remaining } 상태 확인
   - 무료 Gemini 한도 보호
       · IP당 분당 6회 · 시간당 40회 제한
       · 서버 인메모리 캐시(같은 사진 200건 · 24시간)
       · 일일 글로벌 하드캡(기본 400회, DANGGEUN_CAN_DAILY_CAP / GEMINI_DAILY_CAP 환경변수로 조정)
   - GEMINI_API_KEY 는 서버 환경변수로만 읽는다(클라이언트에 노출 금지)
   ========================================================= */

const GEMINI_MODEL = 'gemini-flash-lite-latest';
// 1차 모델이 과부하(503)·한도(429)일 때만 순서대로 넘어가는 대체 모델
const GEMINI_FALLBACK_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

const RATE_WINDOW_MS = 60 * 1000;
const RATE_MIN_MAX = 6;        // IP당 분당 사진 분석 횟수
const RATE_HOUR_MAX = 40;      // IP당 시간당 사진 분석 횟수
const MINUTE_WINDOWS = new Map();  // ip -> [timestamps]
const HOUR_WINDOWS = new Map();    // ip -> [timestamps]

const MAX_IMAGE_B64 = 3200000; // base64 약 3.2MB(원본 약 2.4MB)까지 허용
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX = 200;
const VISION_TIMEOUT_MS = 16000;
const VISION_DEADLINE_MS = 42000;

/* ---------- 일일 글로벌 하드캡 (한국 시간 자정 리셋) ---------- */
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
function capFromEnv(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}
const DAILY_CAP = capFromEnv('DANGGEUN_CAN_DAILY_CAP', capFromEnv('GEMINI_DAILY_CAP', 400));
const dailyUsage = { day: '', count: 0 };

function todayKst() {
  return new Date(Date.now() + KST_OFFSET_MS).toISOString().slice(0, 10);
}
function dailyResetIfNeeded() {
  const today = todayKst();
  if (dailyUsage.day !== today) {
    dailyUsage.day = today;
    dailyUsage.count = 0;
  }
}
function dailyRemaining() {
  dailyResetIfNeeded();
  return Math.max(0, DAILY_CAP - dailyUsage.count);
}
function dailyCount(n = 1) {
  dailyResetIfNeeded();
  dailyUsage.count += n;
}

const visionCache = new Map();

/* ---------- 도우미 ---------- */
function hashString(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36) + ':' + s.length;
}

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  if (Array.isArray(fwd) && fwd.length) return String(fwd[0]).split(',')[0].trim();
  return req.headers['x-real-ip'] || (req.socket && req.socket.remoteAddress) || 'unknown';
}

function hitRate(map, ip, windowMs, max) {
  const now = Date.now();
  const arr = (map.get(ip) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) {
    map.set(ip, arr);
    return { ok: false, retryAfter: Math.ceil((windowMs - (now - arr[0])) / 1000) };
  }
  arr.push(now);
  map.set(ip, arr);
  // 메모리 정리(오래된 IP 키 제거)
  if (map.size > 5000) {
    for (const [key, list] of map) {
      if (!list.length || now - list[list.length - 1] > windowMs) map.delete(key);
    }
  }
  return { ok: true };
}

function cacheGet(key) {
  const hit = visionCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > CACHE_TTL_MS) {
    visionCache.delete(key);
    return null;
  }
  return hit.value;
}
function cacheSet(key, value) {
  if (visionCache.size >= CACHE_MAX) {
    const first = visionCache.keys().next();
    if (!first.done) visionCache.delete(first.value);
  }
  visionCache.set(key, { ts: Date.now(), value });
}

function parseAiJson(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  const cleaned = rawText.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch (_) {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try { return JSON.parse(match[0]); } catch (__) { return null; }
  }
}

/* ---------- 이미지 검증 ---------- */
function readImage(body) {
  const raw = body && (body.image || body.photo || body.data);
  if (typeof raw !== 'string' || !raw) {
    return { error: '사진 데이터가 없어요. 사진을 다시 찍거나 선택해 주세요.' };
  }
  const match = raw.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) {
    return { error: '지원하지 않는 사진 형식이에요(JPG·PNG·WEBP만 가능).' };
  }
  const mime = match[1] === 'image/jpg' ? 'image/jpeg' : match[1];
  const data = match[2].replace(/\s+/g, '');
  if (data.length > MAX_IMAGE_B64) {
    return { error: '사진이 너무 커요. 조금 줄여서 다시 시도해 주세요.' };
  }
  if (data.length < 800) {
    return { error: '사진이 너무 작아요. 물건이 크게 보이게 다시 찍어 주세요.' };
  }
  return { mime, data };
}

/* ---------- 프롬프트 ---------- */
const VISION_PROMPT = [
  '당신은 한국 중고거래(당근마켓·번개장터) 시세를 돕는 물건 판독 도우미입니다. 사진 한 장에서 중고 시세 계산과 판매글 작성에 필요한 정보를 뽑아 JSON으로 답하세요.',
  '',
  '사진은 다음 중 하나입니다.',
  '- 안 쓰는 물건의 실물 사진(여러 각도가 아니라 한 장)',
  '- 당근마켓·번개장터 매물 캡처(상품 사진 + 제목·설명·가격 텍스트)',
  '- 상품 박스·라벨·영수증이 보이는 사진',
  '',
  '규칙:',
  '1. 사진에서 실제로 읽히는 것만 채우세요. 확실하지 않은 값은 null 또는 ""로 두고 지어내지 마세요.',
  '2. brand: 브랜드명만 (예: Apple, Dyson, Nintendo, Samsung, Sony). 한글 브랜드도 사진에 있으면 그대로. 모르면 "".',
  '3. model: 모델명을 한국어로 최대한 정확히. 세부 모델·용량·색상이 보이면 함께 적으세요. 예: "에어팟 프로 2 (USB-C)", "다이슨 에어랩 멀티 스타일러 HS05", "닌텐도 스위치 OLED (화이트)", "아이패드 10세대 64GB". 브랜드명은 model 앞에 반복하지 마세요.',
  '4. category: 다음 중 하나만 — "digital"(디지털·가전), "fashion"(패션·잡화), "living"(생활용품), "furniture"(가구), "sports"(스포츠·레저), "kids"(유아·아동), "other"(기타).',
  '5. conditionGrade: 사진으로 보이는 외관과 매물 설명으로 추정해 "S"·"A"·"B"·"C" 중 하나만. S=미개봉·새것 같은 상태, A=사용감 적고 깨끗함, B=스크래치·사용감이 눈에 보임, C=하자·파손·많이 사용. 사진만으로 판단이 어려우면 "B".',
  '6. conditionNote: 사진에서 보이는 스크래치·변색·파손·구성품 포함 여부와 매물 설명의 특이사항을 한국어 한 줄로(최대 100자). 매물 캡처에 보이는 판매자 이름·전화번호·주소·동네 같은 개인정보는 절대 옮기지 마세요. 없으면 "".',
  '7. retailPrice: 같은 모델 새 제품의 한국 정가(출고가 기준, 원 단위 정수). 중고 매물에 적힌 가격이 아닙니다. 모르면 null. 예: 에어팟 프로 2 → 359000, 다이슨 에어랩 HS05 → 599000, 닌텐도 스위치 OLED → 439000.',
  '8. listedPrice: 매물 캡처에 판매자가 적은 판매 희망 가격(원 단위 정수)이 보이면 그 값, 아니면 null.',
  '9. searchQuery: 쿠팡·네이버 검색에 넣을 한국어 검색어(브랜드 + 모델명, 예: "에어팟 프로 2 USB-C").',
  '10. confidence: 이 판독 결과를 얼마나 확신하는지 0~1 숫자.',
  '',
  '출력은 아래 JSON 하나만, 다른 설명 없이:',
  '{"brand":"Apple","model":"에어팟 프로 2 (USB-C)","category":"digital","conditionGrade":"A","conditionNote":"왼쪽 유닛 미세 스크래치, 박스·케이스 포함","retailPrice":359000,"listedPrice":210000,"searchQuery":"에어팟 프로 2 USB-C","confidence":0.88}',
].join('\n');

/* ---------- Gemini 호출 ---------- */
function callGeminiModel(apiKey, model, parts, opts) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  return fetch(url, {
    method: 'POST',
    signal: ctrl.signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts }],
      generationConfig: {
        temperature: 0.15,
        maxOutputTokens: 1024,
        responseMimeType: 'application/json',
      },
    }),
  }).then(async (res) => {
    if (res.ok) {
      const data = await res.json().catch(() => null);
      return { ok: true, model, data };
    }
    const detail = await res.text().catch(() => '');
    return { ok: false, model, status: res.status, detail: String(detail).slice(0, 160) };
  }).catch((err) => ({
    ok: false,
    model,
    status: 0,
    abort: !!(err && err.name === 'AbortError'),
    detail: String((err && err.message) || '').slice(0, 120),
  })).finally(() => clearTimeout(timer));
}

async function generateWithFallback(apiKey, parts, opts) {
  const models = opts.models && opts.models.length ? opts.models : [GEMINI_MODEL];
  let last = null;
  for (const model of models) {
    const remaining = opts.deadlineAt - Date.now();
    if (remaining < 2000) break;
    if (dailyRemaining() <= 0) {
      return { ok: false, model: models[0], status: 429, localLimit: true, detail: 'daily_cap' };
    }
    dailyCount();
    const attempt = await callGeminiModel(apiKey, model, parts, {
      ...opts,
      timeoutMs: Math.min(opts.timeoutMs, remaining),
    });
    if (attempt.ok) return attempt;
    last = attempt;
    if (!RETRYABLE_STATUS.has(attempt.status)) return attempt;
  }
  return last || { ok: false, model: models[0], status: 0, detail: 'no_attempt' };
}

/* ---------- 결과 정규화 ---------- */
const CATEGORY_SET = new Set(['digital', 'fashion', 'living', 'furniture', 'sports', 'kids', 'other']);
const GRADE_SET = new Set(['S', 'A', 'B', 'C']);

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const cleaned = String(value).replace(/[^\d.]/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function toPrice(value) {
  const n = toNumber(value);
  if (!n || n <= 0) return null;
  if (n < 500 || n > 100000000) return null;
  return Math.round(n);
}

function normalizeCategory(value) {
  const v = String(value || '').trim().toLowerCase();
  if (CATEGORY_SET.has(v)) return v;
  if (/digital|전자|가전|디지털|it|electronics|device/.test(v)) return 'digital';
  if (/fashion|패션|잡화|의류|신발|가방/.test(v)) return 'fashion';
  if (/living|생활|주방|욕실/.test(v)) return 'living';
  if (/furniture|가구|침대|의자|책상/.test(v)) return 'furniture';
  if (/sport|스포츠|레저|자전거|캠핑|운동/.test(v)) return 'sports';
  if (/kids|유아|아동|유모차|장난감/.test(v)) return 'kids';
  return 'other';
}

function normalizeResult(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  const brand = String(parsed.brand || '').replace(/\s+/g, ' ').trim().slice(0, 30);
  let model = String(parsed.model || parsed.modelName || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  // 브랜드가 model 앞에 중복으로 들어오면 정리
  if (brand && model.toLowerCase().startsWith(brand.toLowerCase() + ' ')) {
    model = model.slice(brand.length + 1).trim();
  }
  const category = normalizeCategory(parsed.category);
  let grade = String(parsed.conditionGrade || parsed.grade || '').trim().toUpperCase().replace(/급$/, '');
  if (!GRADE_SET.has(grade)) grade = 'B';
  const conditionNote = String(parsed.conditionNote || parsed.note || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const retailPrice = toPrice(parsed.retailPrice);
  const listedPrice = toPrice(parsed.listedPrice);
  let searchQuery = String(parsed.searchQuery || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!searchQuery) searchQuery = [brand, model].filter(Boolean).join(' ').trim();
  let confidence = toNumber(parsed.confidence);
  if (confidence != null && confidence > 1 && confidence <= 100) confidence = confidence / 100;
  if (confidence == null || confidence < 0 || confidence > 1) confidence = null;

  if (!model && !brand && !retailPrice) return null;

  return {
    brand,
    model,
    category,
    conditionGrade: grade,
    conditionNote,
    retailPrice,
    listedPrice,
    searchQuery,
    confidence,
  };
}

/* ---------- 핸들러 ---------- */
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', 'same-origin');

  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';

  if (req.method === 'OPTIONS') {
    res.setHeader('Allow', 'GET, POST, OPTIONS');
    return res.status(204).end();
  }

  if (req.method === 'GET') {
    return res.status(200).json({
      ok: true,
      service: 'danggeunscan',
      configured: !!apiKey,
      model: GEMINI_MODEL,
      dailyCap: DAILY_CAP,
      remaining: dailyRemaining(),
      rate: { perMinute: RATE_MIN_MAX, perHour: RATE_HOUR_MAX },
    });
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST, OPTIONS');
    return res.status(405).json({ ok: false, error: 'method_not_allowed', message: 'GET 또는 POST만 지원해요.' });
  }

  if (!apiKey) {
    return res.status(503).json({
      ok: false,
      error: 'not_configured',
      message: 'AI 스캔이 아직 설정되지 않았어요. 직접 입력으로 시세를 계산할 수 있어요.',
    });
  }

  /* 본문 파싱 — Vercel은 JSON 본문을 자동 파싱하지만, 문자열로 올 때도 처리 */
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (_) { body = null; }
  }
  if (!body || typeof body !== 'object') {
    return res.status(400).json({ ok: false, error: 'bad_request', message: '요청 본문을 읽지 못했어요.' });
  }

  const img = readImage(body);
  if (img.error) {
    return res.status(400).json({ ok: false, error: 'bad_image', message: img.error });
  }

  /* 레이트 리밋 */
  const ip = clientIp(req);
  const perMin = hitRate(MINUTE_WINDOWS, ip, RATE_WINDOW_MS, RATE_MIN_MAX);
  if (!perMin.ok) {
    res.setHeader('Retry-After', String(Math.max(5, perMin.retryAfter || 30)));
    return res.status(429).json({
      ok: false,
      error: 'rate_limited',
      message: '사진 분석을 너무 빠르게 여러 번 했어요. 잠시(1분) 뒤에 다시 시도해 주세요.',
    });
  }
  const perHour = hitRate(HOUR_WINDOWS, ip, 60 * 60 * 1000, RATE_HOUR_MAX);
  if (!perHour.ok) {
    res.setHeader('Retry-After', String(Math.max(60, perHour.retryAfter || 600)));
    return res.status(429).json({
      ok: false,
      error: 'hour_limited',
      message: '한 시간에 사진 분석을 너무 많이 했어요. 직접 입력으로 시세를 계산하거나 1시간 뒤에 다시 시도해 주세요.',
    });
  }

  /* 같은 사진 캐시 */
  const cacheKey = hashString(img.mime + ':' + img.data);
  const cached = cacheGet(cacheKey);
  if (cached) {
    return res.status(200).json({ ok: true, cached: true, aiModel: GEMINI_MODEL, ...cached });
  }

  if (dailyRemaining() <= 0) {
    return res.status(429).json({
      ok: false,
      error: 'daily_cap',
      message: '오늘 사진 분석 한도를 모두 썼어요. 내일 다시 되고, 지금은 직접 입력으로 시세를 계산할 수 있어요.',
    });
  }

  const parts = [
    { text: VISION_PROMPT },
    { inline_data: { mime_type: img.mime, data: img.data } },
  ];

  const result = await generateWithFallback(apiKey, parts, {
    models: [GEMINI_MODEL, ...GEMINI_FALLBACK_MODELS],
    timeoutMs: VISION_TIMEOUT_MS,
    deadlineAt: Date.now() + VISION_DEADLINE_MS,
  });

  if (!result.ok) {
    if (result.localLimit) {
      return res.status(429).json({
        ok: false,
        error: 'daily_cap',
        message: '오늘 사진 분석 한도를 모두 썼어요. 지금은 직접 입력으로 시세를 계산할 수 있어요.',
      });
    }
    if (result.abort) {
      return res.status(504).json({
        ok: false,
        error: 'timeout',
        message: '사진 읽기가 오래 걸려 멈췄어요. 밝은 곳에서 물건이 크게 보이게 다시 찍어 주세요.',
      });
    }
    if (result.status === 429) {
      res.setHeader('Retry-After', '60');
      return res.status(429).json({
        ok: false,
        error: 'quota',
        message: 'AI 사용량이 잠시 꽉 찼어요. 1분 뒤에 다시 시도하거나 직접 입력해 주세요.',
      });
    }
    if (result.status === 503) {
      res.setHeader('Retry-After', '30');
      return res.status(503).json({
        ok: false,
        error: 'model_busy',
        message: 'AI가 잠시 붐비네요. 30초 뒤에 다시 찍어 주세요.',
      });
    }
    return res.status(502).json({
      ok: false,
      error: 'upstream_error',
      status: result.status,
      message: '사진 분석에 실패했어요. 다시 찍거나 직접 입력해 주세요.',
      detail: result.detail ? String(result.detail).slice(0, 120) : undefined,
    });
  }

  const data = result.data || {};
  const candidate = data.candidates && data.candidates[0];
  const text = candidate && candidate.content && candidate.content.parts
    ? candidate.content.parts.map((p) => p.text || '').join('')
    : '';
  const parsed = parseAiJson(text);
  const normalized = normalizeResult(parsed);

  if (!normalized) {
    return res.status(200).json({
      ok: true,
      cached: false,
      aiModel: result.model || GEMINI_MODEL,
      result: null,
      remaining: dailyRemaining(),
      message: '사진에서 물건을 특정하지 못했어요. 모델명이 크게 보이게 다시 찍거나 직접 입력해 주세요.',
    });
  }

  const payload = {
    result: normalized,
    remaining: dailyRemaining(),
  };
  cacheSet(cacheKey, payload);

  return res.status(200).json({
    ok: true,
    cached: false,
    aiModel: result.model || GEMINI_MODEL,
    ...payload,
  });
}
