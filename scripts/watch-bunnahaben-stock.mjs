#!/usr/bin/env node
// 부나하벤 12CS(2026) 점포 재고 감시
// - 이마트24: 전국 점포 bizNo를 배치(bizNoArr)로 묶어 stock-search 조회 → BIZQTY>0 감지
// - CU: 주요 도시 좌표 프로브 → /api/store stock>0 감지
// 재고 발견 시 Apps Script 웹앱으로 이메일 발송 (메일 URL은 ~/.cvs-stock/mail-url.txt)
// 사용: node scripts/watch-bunnahaben-stock.mjs   (기본 2분 주기, WATCH_INTERVAL_MS로 조정)
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { REGIONS } from '../src/regions.js';
import { e24StoresByArea } from '../src/emart24.js';
import { fetchRetry, mapLimit } from '../src/util.js';

const STATE_DIR = join(homedir(), '.cvs-stock');
const MAIL_URL =
  process.env.WATCH_MAIL_URL ??
  (existsSync(join(STATE_DIR, 'mail-url.txt'))
    ? readFileSync(join(STATE_DIR, 'mail-url.txt'), 'utf8').trim()
    : '');
const TO = 'lsu1080@gmail.com';
const POLL_MS = Number(process.env.WATCH_INTERVAL_MS ?? 120_000);
const STATE_FILE = join(STATE_DIR, 'watch-stock-state.json');
const STORE_CACHE = join(STATE_DIR, 'e24-stores.json');
const LOG_FILE = join(STATE_DIR, 'watch-stock.log');

const E24_PLU = '5029704222025'; // 위스키)부나하벤12년캐스크스트랭스(2026)
const CU_ITEM = { item_cd: '2202000176459', on_item_no: '' }; // APP)부나하벤12CS(2026)
const E24_BATCH = 150;
const E24_CONCURRENCY = 4;

// CU 재고는 위치 기반이라 전국 커버 불가 — 주요 도시 중심부 프로브
const CU_PROBES = [
  ['서울시청', 37.5665, 126.9780], ['수원', 37.2636, 127.0286], ['인천', 37.4563, 126.7052],
  ['대전', 36.3504, 127.3845], ['천안', 36.8151, 127.1139], ['세종', 36.4800, 127.2890],
  ['대구', 35.8714, 128.6014], ['부산', 35.1796, 129.0756], ['울산', 35.5384, 129.3114],
  ['광주', 35.1595, 126.8526], ['전주', 35.8242, 127.1480], ['포항', 36.0190, 129.3435],
  ['창원', 35.2281, 128.6817], ['제주', 33.4996, 126.5312],
];

const CU_UA =
  'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/138.0.0.0 Mobile Safari/537.36;BGFCU';
const CU_H = {
  'content-type': 'application/json',
  'x-requested-with': 'XMLHttpRequest',
  'user-agent': CU_UA,
  accept: 'application/json, text/javascript, */*; q=0.01',
};
const E24_H = {
  accept: 'application/json, text/javascript, */*; q=0.01',
  'x-requested-with': 'XMLHttpRequest',
  'user-agent': 'Mozilla/5.0 (Linux; Android 15)',
};

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    appendFileSync(LOG_FILE, line + '\n');
  } catch {}
}

function loadState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { e24: {}, cu: {} };
  }
}
function saveState(s) {
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 1));
}

async function sendMail(subject, body) {
  if (!MAIL_URL) throw new Error('메일 URL 없음');
  const r = await fetch(MAIL_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ subject, body }),
    redirect: 'follow',
  });
  const t = await r.text();
  if (!r.ok || t !== 'ok') throw new Error(`메일 발송 실패: HTTP ${r.status} ${t.slice(0, 80)}`);
}

// ---------- 이마트24 ----------
async function loadE24Stores() {
  if (existsSync(STORE_CACHE)) {
    const c = JSON.parse(readFileSync(STORE_CACHE, 'utf8'));
    if (Date.now() - c.fetchedAt < 24 * 3600 * 1000 && Object.keys(c.stores).length > 1000) {
      return c.stores;
    }
  }
  const area1 = [...new Set(Object.values(REGIONS).flatMap((r) => r.area1))];
  const map = new Map();
  for (const a of area1) {
    try {
      for (const s of await e24StoresByArea(a)) {
        if (!map.has(s.CODE)) {
          map.set(s.CODE, {
            name: s.TITLE,
            address: `${s.ADDRESS ?? ''} ${s.ADDRESS_DE ?? ''}`.trim(),
          });
        }
      }
    } catch (e) {
      log(`E24 ${a} 점포수집 오류: ${e.message}`);
    }
  }
  const stores = Object.fromEntries(map);
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(STORE_CACHE, JSON.stringify({ fetchedAt: Date.now(), stores }));
  log(`E24 점포 캐시 갱신: ${Object.keys(stores).length}개`);
  return stores;
}

async function e24StockBatch(bizNos) {
  const r = await fetchRetry(
    `https://everse.emart24.co.kr/api/stock/v3/stock-search/store?searchPluCode=${E24_PLU}&bizNoArr=${bizNos.join(',')}`,
    { headers: E24_H },
  );
  if (!r.ok) throw new Error(`E24 재고 HTTP ${r.status}`);
  const j = await r.json();
  return j.storeGoodsQty ?? [];
}

async function scanE24(stores) {
  const codes = Object.keys(stores);
  const batches = [];
  for (let i = 0; i < codes.length; i += E24_BATCH) batches.push(codes.slice(i, i + E24_BATCH));
  const hits = [];
  let done = 0;
  await mapLimit(batches, E24_CONCURRENCY, async (b) => {
    try {
      for (const row of await e24StockBatch(b)) {
        const qty = Number(row.BIZQTY);
        if (qty > 0) {
          const st = stores[String(row.BIZNO)] ?? {};
          hits.push({ chain: 'E24', code: String(row.BIZNO), name: st.name ?? row.BIZNO, stock: qty, address: st.address ?? '' });
        }
      }
    } catch (e) {
      log(`E24 배치 오류: ${e.message}`);
    }
    done++;
    if (done % 10 === 0) log(`E24 스캔 진행: ${done}/${batches.length} 배치`);
  });
  return hits;
}

// ---------- CU ----------
function cuStoreBody(lat, lng) {
  const la = lat.toFixed(4);
  const lo = lng.toFixed(4);
  return {
    latVal: la, longVal: lo, baseLatVal: la, baseLongVal: lo,
    pageType: 'search_improve stock_sch_improve', tabId: '2',
    filterSvcList: [], filterAdtList: [], pickupType: 'change', getRoute: 'IOS',
    areaTplNo: '0', childMealPickUpYn: 'N', isCurrentSearch: 'N',
    searchStock: false, stockCdcYn: 'N',
    jipCd: CU_ITEM.item_cd, itemCd: CU_ITEM.item_cd, item_cd: CU_ITEM.item_cd,
    onItemNo: CU_ITEM.on_item_no, isRecommend: 'Y', recommendId: 'stock',
  };
}

async function scanCU() {
  const hits = [];
  for (const [label, lat, lng] of CU_PROBES) {
    try {
      const r = await fetchRetry('https://www.pocketcu.co.kr/api/store', {
        method: 'POST', headers: CU_H, body: JSON.stringify(cuStoreBody(lat, lng)),
      });
      if (!r.ok) continue;
      const j = await r.json();
      for (const s of j?.storeList ?? []) {
        if (Number(s.stock) > 0) {
          hits.push({
            chain: 'CU', code: s.storeCd, name: s.storeNm,
            stock: Number(s.stock), address: s.doroStoreAddr1 ?? s.addrFst ?? '', probe: label,
          });
        }
      }
    } catch (e) {
      log(`CU ${label} 오류: ${e.message}`);
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return hits;
}

// ---------- 메인 루프 ----------
async function sweep() {
  const state = loadState();
  const fresh = [];

  let e24Stores = {};
  try {
    e24Stores = await loadE24Stores();
  } catch (e) {
    log(`E24 점포 목록 로드 실패: ${e.message}`);
  }
  if (Object.keys(e24Stores).length > 0) {
    const hits = await scanE24(e24Stores);
    for (const h of hits) {
      const k = `e24:${h.code}`;
      if (!state.e24[h.code]) {
        state.e24[h.code] = new Date().toISOString();
        fresh.push(h);
      }
    }
    log(`E24 스캔 완료: 점포 ${Object.keys(e24Stores).length}, 재고 ${hits.length}, 신규 ${fresh.filter((h) => h.chain === 'E24').length}`);
  }

  const cuHits = await scanCU();
  for (const h of cuHits) {
    const k = `cu:${h.code}`;
    if (!state.cu[h.code]) {
      state.cu[h.code] = new Date().toISOString();
      fresh.push(h);
    }
  }
  log(`CU 프로브 완료: ${CU_PROBES.length}개 지점, 재고 ${cuHits.length}, 신규 ${fresh.filter((h) => h.chain === 'CU').length}`);

  saveState(state);

  if (fresh.length > 0) {
    const lines = fresh.map(
      (h) => `${h.chain}\t${h.name}\t재고 ${h.stock}\t${h.address}${h.probe ? ` (프로브:${h.probe})` : ''}`,
    );
    const subject = `[재고감시] 부나하벤12CS 재고 발견 ${fresh.length}곳`;
    const body = [
      '부나하벤 12년 CS(2026) 재고가 발견되었습니다.',
      '',
      ...lines,
      '',
      `감지 시각: ${new Date().toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })}`,
      '',
      '※ 실시간 재고는 변동될 수 있으니 방문 전 매장 확인 권장.',
    ].join('\n');
    try {
      await sendMail(subject, body);
      log(`이메일 발송: ${subject}`);
    } catch (e) {
      log(`메일 발송 실패: ${e.message}`);
    }
  }
}

const intervalTxt = POLL_MS % 60000 === 0 ? `${POLL_MS / 60000}분` : `${Math.round(POLL_MS / 1000)}초`;
log(`재고 감시 시작: E24 전국 스캔 + CU ${CU_PROBES.length}개 지점 프로브, ${intervalTxt} 주기, 수신 ${TO}`);
for (;;) {
  try {
    await sweep();
  } catch (e) {
    log(`sweep 오류: ${e.message}`);
  }
  await new Promise((r) => setTimeout(r, POLL_MS));
}
