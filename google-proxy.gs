/**
 * TripFlow 공용 서버 (Google Apps Script 웹 앱) — Google Places + 카카오 로컬 + 영수증 인식 + 환율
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
 * - 영수증 인식(Google Cloud Vision, 문서 텍스트 인식)도 여기서 한 달 OCR_MONTHLY_LIMIT 장까지만 부릅니다.
 *   Vision은 매달 1,000장까지 무료라 이 한도 안에서는 요금이 나오지 않습니다. 한도가 차면 앱이 기기 안에서 읽습니다.
 *   키: GOOGLE_VISION_KEY (없으면 GOOGLE_PLACES_KEY 를 씁니다 — 이 키의 API 제한에 Cloud Vision API 를 추가해 두세요)
 * - 환율은 ExchangeRate-API 공개 주소(키 없음, 하루 1번 갱신)에서 받아 6시간 저장해 둡니다.
 * - 함께 쓰기: 공유 링크(#s=열쇠)를 가진 사람끼리 일정·경비·영수증 사진을 함께 씁니다.
 *   데이터는 이 스크립트 주인의 구글 드라이브 'TripFlow 공유 데이터' 폴더에 저장합니다.
 *   드라이브 권한은 drive.file(이 스크립트가 만든 파일만 보고 고칠 수 있음)만 씁니다.
 *   appsscript.json 의 oauthScopes 에 아래 두 줄이 있어야 합니다.
 *     "https://www.googleapis.com/auth/script.external_request"
 *     "https://www.googleapis.com/auth/drive.file"
 *   열쇠 원문은 서버에 저장하지 않고, 열쇠의 SHA-256 값으로만 공유 공간을 찾습니다.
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
const OCR_MONTHLY_LIMIT = 500;
const OCR_MAX_BASE64 = 7 * 1024 * 1024;
const FX_CACHE_SECONDS = 6 * 60 * 60;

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
    } else if (p.action === 'fx') {
      out = fx_();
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
    } else if (body.action === 'receipt') {
      out = receipt_(body.image);
    } else if (body.action === 'sync') {
      out = sync_(body);
    } else if (body.action === 'receiptPut') {
      out = receiptPut_(body);
    } else if (body.action === 'receiptGet') {
      out = receiptGet_(body);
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

function monthKey_(prefix) {
  return (prefix || 'count') + '_' + Utilities.formatDate(new Date(), BILLING_TZ, 'yyyy-MM');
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
    kakaoConfigured: Boolean(props.getProperty('KAKAO_REST_KEY')),
    ocrUsed: Number(props.getProperty(monthKey_('ocr')) || 0),
    ocrLimit: OCR_MONTHLY_LIMIT,
    visionConfigured: Boolean(props.getProperty('GOOGLE_VISION_KEY') || props.getProperty('GOOGLE_PLACES_KEY')),
    syncReady: Boolean(props.getProperty('SYNC_ROOT_ID'))
  };
}

// Count one Google call before making it. Locked so simultaneous searches from
// different devices can never push the month past MONTHLY_LIMIT.
function reserve_(prefix, limit) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const props = PropertiesService.getScriptProperties();
    const key = monthKey_(prefix);
    const max = limit || MONTHLY_LIMIT;
    const used = Number(props.getProperty(key) || 0);
    if (used >= max) return { allowed: false, used: used };
    props.setProperty(key, String(used + 1));
    return { allowed: true, used: used + 1 };
  } finally {
    lock.releaseLock();
  }
}

// Give a slot back when Google refused the call (refused calls are not billed).
function release_(prefix) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const props = PropertiesService.getScriptProperties();
    const key = monthKey_(prefix);
    const used = Number(props.getProperty(key) || 0);
    if (used > 0) props.setProperty(key, String(used - 1));
    return used > 0 ? used - 1 : 0;
  } finally {
    lock.releaseLock();
  }
}

// Receipt photo (base64 JPEG) -> words with their corner points, for the app to find the total.
function receipt_(image) {
  const props = PropertiesService.getScriptProperties();
  const apiKey = props.getProperty('GOOGLE_VISION_KEY') || props.getProperty('GOOGLE_PLACES_KEY');
  if (!apiKey) return { ok: false, error: 'not_configured' };
  const b64 = String(image || '').replace(/^data:image\/[a-z+]+;base64,/i, '');
  if (!b64 || b64.length > OCR_MAX_BASE64 || !/^[A-Za-z0-9+\/=]+$/.test(b64)) return { ok: false, error: 'bad_request' };

  const slot = reserve_('ocr', OCR_MONTHLY_LIMIT);
  if (!slot.allowed) return { ok: false, limited: true, used: slot.used, limit: OCR_MONTHLY_LIMIT };

  const res = UrlFetchApp.fetch('https://vision.googleapis.com/v1/images:annotate?key=' + encodeURIComponent(apiKey), {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ requests: [{ image: { content: b64 }, features: [{ type: 'DOCUMENT_TEXT_DETECTION' }] }] }),
    muteHttpExceptions: true
  });
  const status = res.getResponseCode();
  let data = {};
  try { data = JSON.parse(res.getContentText() || '{}'); } catch (err) { data = {}; }
  const r0 = (data.responses && data.responses[0]) || {};
  if (status !== 200 || r0.error) {
    const used = release_('ocr');
    const message = (r0.error && r0.error.message) || (data.error && data.error.message) || ('HTTP ' + status);
    return { ok: false, status: status, error: message, used: used, limit: OCR_MONTHLY_LIMIT };
  }
  const ann = r0.textAnnotations || [];
  const words = ann.slice(1, 1500).map(function (a) {
    const v = (a.boundingPoly && a.boundingPoly.vertices) || [];
    const out = [a.description || ''];
    for (let i = 0; i < 4; i++) { out.push(Math.round((v[i] && v[i].x) || 0), Math.round((v[i] && v[i].y) || 0)); }
    return out;
  });
  return {
    ok: true,
    used: slot.used,
    limit: OCR_MONTHLY_LIMIT,
    locale: (ann[0] && ann[0].locale) || '',
    text: String((ann[0] && ann[0].description) || '').slice(0, 12000),
    words: words
  };
}

// Exchange rates: units of each currency per 1 KRW (rates By Exchange Rate API, https://www.exchangerate-api.com)
function fx_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('fx|KRW');
  if (hit) return JSON.parse(hit);
  const res = UrlFetchApp.fetch('https://open.er-api.com/v6/latest/KRW', { muteHttpExceptions: true });
  let data = {};
  try { data = JSON.parse(res.getContentText() || '{}'); } catch (err) { data = {}; }
  if (res.getResponseCode() !== 200 || data.result !== 'success' || !data.rates) {
    return { ok: false, error: (data && data['error-type']) || ('HTTP ' + res.getResponseCode()) };
  }
  const out = { ok: true, base: 'KRW', rates: data.rates, updated: data.time_last_update_utc || '', source: 'ExchangeRate-API' };
  try { cache.put('fx|KRW', JSON.stringify(out), FX_CACHE_SECONDS); } catch (err) { /* skip */ }
  return out;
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

// ==================== 함께 쓰기(공유) ====================
// 앱은 일정·경비를 작은 조각(여행·날짜·장소·사용 금액·준비물)으로 나눠 바뀐 조각만 보냅니다.
// 서버는 조각마다 마지막으로 받은 값을 지키고(나중에 온 값이 이김), 바뀔 때마다 번호(rev)를 하나 올립니다.
// 앱은 20초마다 "내가 본 번호"를 물어보고, 그 사이 바뀐 조각만 받아 갑니다.
const SYNC_FOLDER_NAME = 'TripFlow 공유 데이터';
const SYNC_MAX_SPACES = 30;
const SYNC_MAX_OPS = 3000;
const SYNC_MAX_STATE_CHARS = 4 * 1024 * 1024;
const SYNC_KEY_RE = /^[A-Za-z0-9_-]{22,64}$/;
const SYNC_ENTITY_RE = /^(trip|day|stop|exp|chk):[A-Za-z0-9_.:%~*'()!\-]{1,300}$/;
const RECEIPT_ID_RE = /^[A-Za-z0-9_.%~*'()!\-]{1,120}$/;
const RECEIPT_MAX_BASE64 = 2 * 1024 * 1024;
const REV_CACHE_SECONDS = 6 * 60 * 60;
const DRIVE_API = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';

// 편집기에서 한 번 실행하면 드라이브 권한 허용 창이 뜹니다. 허용하면 'TripFlow 공유 데이터' 폴더가 만들어집니다.
function setupSharing() {
  const id = syncRoot_(PropertiesService.getScriptProperties());
  Logger.log('공유 폴더 준비됨: ' + id);
}

function sync_(body) {
  const sp = space_(body.space, body.create === true);
  if (sp.error) return { ok: false, error: sp.error };
  const ops = Array.isArray(body.ops) ? body.ops : [];
  if (ops.length > SYNC_MAX_OPS) return { ok: false, error: 'too_many_ops' };
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (!op || typeof op.k !== 'string' || !SYNC_ENTITY_RE.test(op.k)) return { ok: false, error: 'bad_op' };
    if (!op.del && (op.v === null || typeof op.v !== 'object' || Array.isArray(op.v))) return { ok: false, error: 'bad_op' };
  }
  const since = Math.max(0, Math.floor(Number(body.since) || 0));
  if (!ops.length && since === spaceRev_(sp.sid)) return { ok: true, rev: since, changes: [], same: true };

  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    const rec = spaceRecord_(sp.sid);
    const st = readState_(rec);
    if (ops.length) {
      const rev = st.rev + 1;
      const trash = [];
      ops.forEach(function (op) {
        if (op.del) {
          st.ents[op.k] = { r: rev, del: 1 };
          if (op.k.indexOf('exp:') === 0) {
            const rid = op.k.slice(op.k.lastIndexOf(':') + 1);
            if (st.files[rid]) { trash.push(st.files[rid]); delete st.files[rid]; }
          }
        } else {
          st.ents[op.k] = { r: rev, v: op.v };
        }
      });
      st.rev = rev;
      const text = JSON.stringify(st);
      if (text.length > SYNC_MAX_STATE_CHARS) return { ok: false, error: 'too_large' };
      driveWrite_(rec.f, text);
      rec.rev = rev;
      saveSpaceRecord_(sp.sid, rec);
      trash.forEach(function (fid) { try { driveTrash_(fid); } catch (err) { /* already gone */ } });
    }
    // A device that remembers a number this space never reached (space was reset) gets everything again.
    const reset = since > st.rev;
    const from = reset ? 0 : since;
    const changes = [];
    Object.keys(st.ents).forEach(function (k) {
      const e = st.ents[k];
      if (e.r > from) changes.push(e.del ? { k: k, del: 1 } : { k: k, v: e.v });
    });
    return { ok: true, rev: st.rev, changes: changes, files: Object.keys(st.files), reset: reset };
  } finally {
    lock.releaseLock();
  }
}

function receiptPut_(body) {
  const sp = space_(body.space, false);
  if (sp.error) return { ok: false, error: sp.error };
  const id = String(body.id || '');
  if (!RECEIPT_ID_RE.test(id)) return { ok: false, error: 'bad_request' };
  const b64 = String(body.image || '').replace(/^data:image\/[a-z+]+;base64,/i, '');
  if (!b64 || b64.length > RECEIPT_MAX_BASE64 || !/^[A-Za-z0-9+\/=]+$/.test(b64)) return { ok: false, error: 'bad_request' };
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    const rec = spaceRecord_(sp.sid);
    const st = readState_(rec);
    if (st.files[id]) return { ok: true, exists: true };
    const known = Object.keys(st.ents).some(function (k) {
      return k.indexOf('exp:') === 0 && !st.ents[k].del && k.slice(k.lastIndexOf(':') + 1) === id;
    });
    if (!known) return { ok: false, error: 'unknown_expense' };
    const fid = driveCreate_(id + '.jpg', 'image/jpeg', rec.d, Utilities.newBlob(Utilities.base64Decode(b64), 'image/jpeg', id + '.jpg'));
    st.files[id] = fid;
    driveWrite_(rec.f, JSON.stringify(st));
    CacheService.getScriptCache().put('rf_' + sp.sid + '_' + id, fid, REV_CACHE_SECONDS);
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

function receiptGet_(body) {
  const sp = space_(body.space, false);
  if (sp.error) return { ok: false, error: sp.error };
  const id = String(body.id || '');
  if (!RECEIPT_ID_RE.test(id)) return { ok: false, error: 'bad_request' };
  const cache = CacheService.getScriptCache();
  let fid = cache.get('rf_' + sp.sid + '_' + id);
  if (!fid) {
    const st = readState_(spaceRecord_(sp.sid));
    fid = st.files[id];
    if (!fid) return { ok: false, error: 'not_found' };
    cache.put('rf_' + sp.sid + '_' + id, fid, REV_CACHE_SECONDS);
  }
  const res = drive_('get', DRIVE_API + '/' + encodeURIComponent(fid) + '?alt=media');
  return { ok: true, image: Utilities.base64Encode(res.getBlob().getBytes()) };
}

// The share key never leaves this function: spaces are found by its SHA-256.
function spaceId_(key) {
  const d = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, key, Utilities.Charset.UTF_8);
  return d.map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('').slice(0, 32);
}

function space_(key, create) {
  key = String(key || '');
  if (!SYNC_KEY_RE.test(key)) return { error: 'bad_space' };
  const sid = spaceId_(key);
  if (CacheService.getScriptCache().get('rev_' + sid) !== null || spaceRecord_(sid)) return { sid: sid };
  if (!create) return { error: 'no_space' };
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    if (spaceRecord_(sid)) return { sid: sid };
    const props = PropertiesService.getScriptProperties();
    const count = props.getKeys().filter(function (k) { return k.indexOf('sp_') === 0; }).length;
    if (count >= SYNC_MAX_SPACES) return { error: 'too_many_spaces' };
    const root = syncRoot_(props);
    const dir = driveCreate_('공유 ' + sid.slice(0, 8), 'application/vnd.google-apps.folder', root, null);
    const f = driveCreate_('state.json', 'application/json', dir, JSON.stringify({ v: 1, rev: 0, ents: {}, files: {} }));
    saveSpaceRecord_(sid, { f: f, d: dir, rev: 0 });
    return { sid: sid };
  } finally {
    lock.releaseLock();
  }
}

function spaceRecord_(sid) {
  const raw = PropertiesService.getScriptProperties().getProperty('sp_' + sid);
  return raw ? JSON.parse(raw) : null;
}

function saveSpaceRecord_(sid, rec) {
  PropertiesService.getScriptProperties().setProperty('sp_' + sid, JSON.stringify(rec));
  CacheService.getScriptCache().put('rev_' + sid, String(rec.rev), REV_CACHE_SECONDS);
}

// Polls are answered from the cache, so an idle space costs no Drive call and no property read.
function spaceRev_(sid) {
  const cache = CacheService.getScriptCache();
  const c = cache.get('rev_' + sid);
  if (c !== null) return Number(c);
  const rec = spaceRecord_(sid);
  const rev = rec ? Number(rec.rev) || 0 : 0;
  cache.put('rev_' + sid, String(rev), REV_CACHE_SECONDS);
  return rev;
}

function syncRoot_(props) {
  let id = props.getProperty('SYNC_ROOT_ID');
  if (id) return id;
  id = driveCreate_(SYNC_FOLDER_NAME, 'application/vnd.google-apps.folder', null, null);
  props.setProperty('SYNC_ROOT_ID', id);
  return id;
}

function readState_(rec) {
  const res = drive_('get', DRIVE_API + '/' + encodeURIComponent(rec.f) + '?alt=media');
  let st;
  try { st = JSON.parse(res.getContentText('UTF-8') || '{}'); } catch (err) { st = {}; }
  st.rev = Number(st.rev) || 0;
  st.ents = st.ents || {};
  st.files = st.files || {};
  return st;
}

function driveWrite_(fid, text) {
  drive_('patch', DRIVE_UPLOAD + '/' + encodeURIComponent(fid) + '?uploadType=media', Utilities.newBlob(text, 'application/json').getBytes(), 'application/json');
}

function driveTrash_(fid) {
  drive_('patch', DRIVE_API + '/' + encodeURIComponent(fid), JSON.stringify({ trashed: true }), 'application/json');
}

function driveCreate_(name, mime, parent, data) {
  const meta = { name: name, mimeType: mime };
  if (parent) meta.parents = [parent];
  if (data === null || data === undefined) {
    return JSON.parse(drive_('post', DRIVE_API + '?fields=id', JSON.stringify(meta), 'application/json').getContentText()).id;
  }
  const blob = typeof data === 'string' ? Utilities.newBlob(data, mime) : data;
  const boundary = 'tripflow' + Utilities.getUuid().replace(/-/g, '');
  const head = Utilities.newBlob('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(meta) + '\r\n--' + boundary + '\r\nContent-Type: ' + mime + '\r\n\r\n').getBytes();
  const tail = Utilities.newBlob('\r\n--' + boundary + '--').getBytes();
  const res = drive_('post', DRIVE_UPLOAD + '?uploadType=multipart&fields=id', head.concat(blob.getBytes(), tail), 'multipart/related; boundary=' + boundary);
  return JSON.parse(res.getContentText()).id;
}

function drive_(method, url, payload, contentType) {
  const opt = { method: method, headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true };
  if (payload !== undefined && payload !== null) {
    opt.payload = payload;
    if (contentType) opt.contentType = contentType;
  }
  const res = UrlFetchApp.fetch(url, opt);
  const code = res.getResponseCode();
  if (code >= 300) {
    const msg = res.getContentText().slice(0, 300);
    if (code === 401 || code === 403) throw new Error('drive_not_authorized: ' + msg);
    throw new Error('drive_' + code + ': ' + msg);
  }
  return res;
}
