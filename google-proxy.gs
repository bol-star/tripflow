/**
 * TripFlow 장소 검색 공용 서버 (Google Apps Script 웹 앱) — Google Places + 카카오 로컬
 *
 * - 가족·친구 누가, 어느 브라우저·기기에서 검색하든 Google·카카오 호출은 모두 여기를 거칩니다.
 *   그래서 아무도 키를 입력할 필요가 없습니다.
 * - Google 호출 수를 한 곳에서 세고, 한 달 MONTHLY_LIMIT 회가 되면 Google을 더 부르지 않고
 *   limited:true 를 돌려줍니다. 그러면 앱은 Google 없이(카카오·오픈맵 등으로) 검색합니다.
 * - 월 기준은 Google 청구와 같은 미국 태평양 시간입니다. (한국 시간 매달 1일 오후 4~5시에 초기화)
 * - 키는 코드에 넣지 않고 [프로젝트 설정 > 스크립트 속성]에만 저장합니다.
 *   GOOGLE_PLACES_KEY: Google 키 (API 제한: Places API (New))
 *   KAKAO_REST_KEY: 카카오 REST API 키 (카카오는 무료 한도 안에서 요금이 없어 횟수를 세지 않습니다)
 * - 같은 장소·반경 검색은 30분 동안 저장해 두고 다시 쓰며, 이때는 Google을 부르지 않아 횟수도 늘지 않습니다.
 *
 * 배포: [배포 > 새 배포 > 웹 앱], 실행 사용자 "나", 액세스 권한 "모든 사용자".
 * 코드를 바꾼 뒤에는 [배포 > 배포 관리 > 수정 > 버전: 새 버전]으로 다시 배포해야 같은 주소에 반영됩니다.
 */

const MONTHLY_LIMIT = 1000;
const BILLING_TZ = 'America/Los_Angeles';
const CACHE_SECONDS = 30 * 60;
const MAX_RADIUS = 10000;
const FIELD_MASK = 'places.displayName,places.formattedAddress,places.location,places.rating,places.userRatingCount,places.primaryTypeDisplayName,places.googleMapsUri';
const TEST_FIELD_MASK = 'places.displayName';
const CATEGORY_TYPES = {
  '맛집': ['restaurant'],
  '카페': ['cafe', 'bakery'],
  '관광': ['tourist_attraction', 'museum', 'park'],
  '쇼핑': ['shopping_mall', 'department_store', 'market', 'gift_shop'],
  '숙소': ['hotel', 'lodging']
};
// Kakao Local requests the app may ask for: category/keyword search only, plain query strings.
const KAKAO_PATH_RE = /^\/v2\/local\/search\/(category|keyword)\.json\?[A-Za-z0-9_=&%.\-]+$/;
const KAKAO_MAX_REQS = 40;

function doGet(e) {
  const p = (e && e.parameter) || {};
  let out;
  try {
    if (p.action === 'usage') {
      out = usage_();
    } else if (p.action === 'nearby') {
      out = nearby_(p, false);
    } else if (p.action === 'test') {
      out = nearby_({ cat: '맛집', lat: '33.5097', lng: '126.5219', radius: '2000' }, true);
    } else {
      out = { ok: false, error: 'unknown_action' };
    }
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  return json_(out);
}

// Kakao requests come as one POST (text/plain JSON) holding a batch of request paths.
function doPost(e) {
  let body = {};
  try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (err) { body = {}; }
  let out;
  try {
    if (body.action === 'kakao') {
      out = kakao_(body.reqs);
    } else {
      out = { ok: false, error: 'unknown_action' };
    }
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  return json_(out);
}

function json_(out) {
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function kakao_(reqs) {
  const apiKey = PropertiesService.getScriptProperties().getProperty('KAKAO_REST_KEY');
  if (!apiKey) return { ok: false, error: 'not_configured' };
  if (!Array.isArray(reqs) || reqs.length === 0 || reqs.length > KAKAO_MAX_REQS) return { ok: false, error: 'bad_request' };
  const paths = reqs.map(String);
  if (!paths.every(function (p) { return KAKAO_PATH_RE.test(p); })) return { ok: false, error: 'bad_request' };

  const cache = CacheService.getScriptCache();
  const keys = paths.map(function (p) {
    return 'kk|' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, p));
  });
  const results = new Array(paths.length);
  const todo = [];
  paths.forEach(function (p, i) {
    const hit = cache.get(keys[i]);
    if (hit) results[i] = { status: 200, data: JSON.parse(hit) };
    else todo.push(i);
  });

  if (todo.length > 0) {
    const responses = UrlFetchApp.fetchAll(todo.map(function (i) {
      return {
        url: 'https://dapi.kakao.com' + paths[i],
        headers: { Authorization: 'KakaoAK ' + apiKey },
        muteHttpExceptions: true
      };
    }));
    responses.forEach(function (res, j) {
      const i = todo[j];
      const status = res.getResponseCode();
      let data = null;
      try { data = JSON.parse(res.getContentText()); } catch (err) { data = null; }
      if (status === 200 && data) {
        results[i] = { status: 200, data: data };
        try { cache.put(keys[i], JSON.stringify(data), CACHE_SECONDS); } catch (err) { /* too large to cache: skip */ }
      } else {
        results[i] = { status: status, error: (data && (data.message || data.msg)) || ('HTTP ' + status) };
      }
    });
  }
  return { ok: true, results: results };
}

function monthKey_() {
  return 'count_' + Utilities.formatDate(new Date(), BILLING_TZ, 'yyyy-MM');
}

function usedThisMonth_(props) {
  return Number(props.getProperty(monthKey_()) || 0);
}

function usage_() {
  const props = PropertiesService.getScriptProperties();
  return {
    ok: true,
    used: usedThisMonth_(props),
    limit: MONTHLY_LIMIT,
    month: monthKey_().slice(6),
    keyConfigured: Boolean(props.getProperty('GOOGLE_PLACES_KEY')),
    kakaoConfigured: Boolean(props.getProperty('KAKAO_REST_KEY'))
  };
}

// Count one Google call before making it. Locked so simultaneous searches from
// different devices can never push the month past MONTHLY_LIMIT.
function reserve_() {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const props = PropertiesService.getScriptProperties();
    const key = monthKey_();
    const used = Number(props.getProperty(key) || 0);
    if (used >= MONTHLY_LIMIT) return { allowed: false, used: used };
    props.setProperty(key, String(used + 1));
    return { allowed: true, used: used + 1 };
  } finally {
    lock.releaseLock();
  }
}

function nearby_(p, isTest) {
  const props = PropertiesService.getScriptProperties();
  const apiKey = props.getProperty('GOOGLE_PLACES_KEY');
  if (!apiKey) return { ok: false, error: 'not_configured', used: usedThisMonth_(props), limit: MONTHLY_LIMIT };

  const types = CATEGORY_TYPES[p.cat];
  const lat = Number(p.lat);
  const lng = Number(p.lng);
  const radius = Math.min(MAX_RADIUS, Math.max(100, Math.round(Number(p.radius) || 0)));
  if (!types || !isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return { ok: false, error: 'bad_request' };
  }

  const cache = CacheService.getScriptCache();
  const catIndex = Object.keys(CATEGORY_TYPES).indexOf(p.cat);
  const cacheKey = ['nearby', catIndex, lat.toFixed(4), lng.toFixed(4), radius].join('|');
  if (!isTest) {
    const hit = cache.get(cacheKey);
    if (hit) return { ok: true, places: JSON.parse(hit), used: usedThisMonth_(props), limit: MONTHLY_LIMIT, cached: true };
  }

  const slot = reserve_();
  if (!slot.allowed) return { ok: false, limited: true, used: slot.used, limit: MONTHLY_LIMIT };

  const res = UrlFetchApp.fetch('https://places.googleapis.com/v1/places:searchNearby', {
    method: 'post',
    contentType: 'application/json',
    headers: {
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': isTest ? TEST_FIELD_MASK : FIELD_MASK
    },
    payload: JSON.stringify({
      includedTypes: types,
      maxResultCount: isTest ? 3 : 15,
      languageCode: 'ko',
      locationRestriction: { circle: { center: { latitude: lat, longitude: lng }, radius: radius } }
    }),
    muteHttpExceptions: true
  });

  const status = res.getResponseCode();
  let data = {};
  try { data = JSON.parse(res.getContentText() || '{}'); } catch (err) { data = {}; }
  if (status !== 200) {
    const message = (data.error && data.error.message) || ('HTTP ' + status);
    return { ok: false, status: status, error: message, used: slot.used, limit: MONTHLY_LIMIT };
  }

  const places = Array.isArray(data.places) ? data.places : [];
  if (!isTest) {
    try { cache.put(cacheKey, JSON.stringify(places), CACHE_SECONDS); } catch (err) { /* too large to cache: skip */ }
  }
  return { ok: true, places: places, used: slot.used, limit: MONTHLY_LIMIT };
}
