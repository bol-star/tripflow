/**
 * TripFlow Google 장소 검색 공용 서버 (Google Apps Script 웹 앱)
 *
 * - 가족·친구 누가, 어느 브라우저·기기에서 검색하든 Google Places 호출은 모두 여기를 거칩니다.
 * - Google 호출 수를 한 곳에서 세고, 한 달 MONTHLY_LIMIT 회가 되면 Google을 더 부르지 않고
 *   limited:true 를 돌려줍니다. 그러면 앱은 Google 없이(카카오·오픈맵 등으로) 검색합니다.
 * - 월 기준은 Google 청구와 같은 미국 태평양 시간입니다. (한국 시간 매달 1일 오후 4~5시에 초기화)
 * - Google 키는 코드에 넣지 않고 [프로젝트 설정 > 스크립트 속성]의 GOOGLE_PLACES_KEY 에만 저장합니다.
 * - 같은 장소·반경 검색은 30분 동안 저장해 두고 다시 쓰며, 이때는 Google을 부르지 않아 횟수도 늘지 않습니다.
 *
 * 배포: [배포 > 새 배포 > 웹 앱], 실행 사용자 "나", 액세스 권한 "모든 사용자".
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
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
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
    keyConfigured: Boolean(props.getProperty('GOOGLE_PLACES_KEY'))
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
