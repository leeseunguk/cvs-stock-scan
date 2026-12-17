import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fetchRetry, sleep } from './util.js';

const BFF = 'https://b2c-bff.woodongs.com';
const APIGW = 'https://b2c-apigw.woodongs.com';
// /store/stock 의 CloudFront 규칙이 Flutter 앱 UA를 요구한다. woodongs-app UA는 403.
const UA_STOCK = 'Dart/3.5 (dart:io)';
const UA_APP = 'woodongs-app/5.3.61 (Android; 14; sdk_gphone64_arm64)';
const UA_WEB =
  'Mozilla/5.0 (Linux; Android 15; SM-S928N) AppleWebKit/537.36 Chrome/124.0 Mobile Safari/537.36';

export function gs25SessionFile() {
  return process.env.GS25_SESSION_FILE ?? join(homedir(), '.cvs-stock', 'gs25-session.json');
}

export function gs25SessionExists() {
  return existsSync(gs25SessionFile());
}

function jwtExp(token) {
  try {
    const p = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return typeof p.exp === 'number' ? p.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

let sessionCache = null;
export function gs25LoadSession() {
  if (sessionCache) return sessionCache;
  const file = gs25SessionFile();
  if (!existsSync(file)) {
    throw new Error(
      `GS25 세션이 없습니다: ${file}\n` +
        '먼저 `node scripts/gs25-login.mjs`로 네이버 로그인을 완료하세요.',
    );
  }
  const j = JSON.parse(readFileSync(file, 'utf8'));
  if (!j.accessToken || !j.refreshToken || !j.deviceId) {
    throw new Error(`GS25 세션 파일 형식이 올바르지 않습니다: ${file}`);
  }
  if (jwtExp(j.accessToken) < Date.now() + 60_000) {
    throw new Error('GS25 액세스 토큰이 만료되었습니다. gs25-login.mjs를 다시 실행하세요.');
  }
  sessionCache = j;
  return j;
}

function appHeaders(session, ua) {
  return {
    Authorization: `Bearer ${session.accessToken}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': ua,
    'x-device-id': session.deviceId,
    request_id: randomUUID(),
    appinfo_device_id: session.deviceId,
    appinfo_model_name: 'sdk_gphone64_arm64',
    appinfo_os_version: '14',
    appinfo_app_version: '5.3.61',
    appinfo_app_build_number: '2132',
    appinfo_os_type: 'android',
  };
}

async function tokenReissue(session) {
  const h = appHeaders(session, UA_APP);
  delete h.Authorization;
  h.Refresh = session.refreshToken;
  const r = await fetchRetry(`${BFF}/api/bff/v4/auth/tokenReissue`, {
    method: 'POST',
    headers: h,
    body: '{}',
  });
  const j = await r.json().catch(() => null);
  if (!r.ok || j?.resultCode !== '0000' || !j?.data?.access) {
    throw new Error('GS25 토큰 갱신 실패 — gs25-login.mjs를 다시 실행하세요.');
  }
  const next = { ...session, accessToken: j.data.access, refreshToken: j.data.refresh ?? session.refreshToken };
  const file = gs25SessionFile();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(next), { mode: 0o600 });
  sessionCache = next;
  return next;
}

export async function gs25FindItem(keyword) {
  const r = await fetchRetry(`${APIGW}/search/v3/totalSearch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': UA_WEB, Accept: 'application/json' },
    body: JSON.stringify({ query: keyword, page: 0, size: 10 }),
  });
  if (!r.ok) throw new Error(`GS25 상품검색 -> HTTP ${r.status}`);
  const j = await r.json();
  const docs = (j?.SearchQueryResult?.Collection ?? []).flatMap((c) =>
    (c.Documentset?.Document ?? []).map((d) => d.field ?? d),
  );
  const p = docs.find((x) => (x.itemName ?? x.productName ?? '').includes(keyword)) ?? docs[0];
  if (!p?.itemCode) return null;
  return { name: p.itemName ?? p.productName, code: String(p.itemCode), sellPrice: p.sellPrice };
}

// v1/store: 무인증, 반경 내 점포 목록 (radiusCondition/pageCount 사용 가능)
export async function gs25StoresInRegion(bbox, step = 0.03) {
  const stores = new Map();
  let calls = 0;
  for (let la = bbox[0]; la <= bbox[1]; la += step) {
    for (let lo = bbox[2]; lo <= bbox[3]; lo += step) {
      const q = new URLSearchParams({
        serviceCode: '01',
        myPositionXCoordination: String(lo),
        myPositionYCoordination: String(la),
        centerPositionXCoordination: String(lo),
        centerPositionYCoordination: String(la),
        radiusCondition: '5000',
        pageNumber: '0',
        pageCount: '100',
      });
      const r = await fetchRetry(`${BFF}/api/bff/v1/store?${q}`, {
        headers: { 'User-Agent': UA_WEB, Accept: 'application/json' },
      });
      calls++;
      if (!r.ok) continue;
      const j = await r.json();
      for (const s of j.stores ?? []) if (!stores.has(s.storeCode)) stores.set(s.storeCode, s);
    }
  }
  return { calls, stores: [...stores.values()] };
}

// v2/store/stock: Bearer + Dart UA 필수, radiusCondition <= 1900, pageNumber/pageCount 금지(403)
// 응답은 해당 좌표 기준 가장 가까운 점포만 최대 ~33개 — 점포 좌표를 순회하는 greedy cover로 전체 커버
async function gs25StockQueryRaw(session, itemCode, lat, lng) {
  const q = new URLSearchParams({
    serviceCode: '01',
    itemCode,
    myPositionXCoordination: String(lng),
    myPositionYCoordination: String(lat),
    centerPositionXCoordination: String(lng),
    centerPositionYCoordination: String(lat),
    radiusCondition: '1900',
    pickupStoreYn: 'N',
    realTimeStockYn: 'Y',
  });
  const r = await fetch(`${BFF}/api/bff/v2/store/stock?${q}`, {
    headers: appHeaders(session, UA_STOCK),
  });
  if (r.status === 401 || r.status === 403) {
    const err = new Error(`GS25 재고 API -> HTTP ${r.status}`);
    err.status = r.status;
    throw err;
  }
  if (!r.ok) throw new Error(`GS25 재고 API -> HTTP ${r.status}`);
  return r.json();
}

export async function gs25StockQuery(itemCode, lat, lng) {
  const session = gs25LoadSession();
  try {
    return await gs25StockQueryRaw(session, itemCode, lat, lng);
  } catch (e) {
    if (e.status !== 401 && e.status !== 403) throw e;
    const renewed = await tokenReissue(session);
    return gs25StockQueryRaw(renewed, itemCode, lat, lng);
  }
}

// pickupStkQty/dlvyStkQty는 같은 실물 재고의 채널별 뷰라 realStockQuantity만 센다.
function gs25Qty(store) {
  return parseInt(store.realStockQuantity, 10) || 0;
}

export async function gs25ScanRegion(itemCode, stores, onProgress) {
  const uncovered = new Map(stores.map((s) => [s.storeCode, s]));
  const stockMap = new Map();
  let calls = 0;
  const maxCalls = Math.max(50, stores.length + 20);
  while (uncovered.size > 0 && calls < maxCalls) {
    const s = uncovered.values().next().value;
    const j = await gs25StockQuery(
      itemCode,
      parseFloat(s.storeYCoordination),
      parseFloat(s.storeXCoordination),
    );
    calls++;
    for (const st of j.stores ?? []) {
      const qty = gs25Qty(st);
      const prev = stockMap.get(st.storeCode);
      if (!prev || qty > prev.qty) stockMap.set(st.storeCode, { ...st, qty });
      uncovered.delete(st.storeCode);
    }
    if (onProgress) onProgress(calls, stockMap.size, uncovered.size);
    await sleep(650);
  }
  return { calls, stores: [...stockMap.values()], uncovered: uncovered.size };
}

export function gs25InStock(store) {
  return gs25Qty(store) > 0;
}

export function gs25StoreInfo(store) {
  return {
    name: store.storeName,
    stock: gs25Qty(store),
    address: store.storeAddress ?? '',
    phone: store.storeTelephoneNumber ?? '',
  };
}
