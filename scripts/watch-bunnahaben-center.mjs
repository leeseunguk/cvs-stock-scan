#!/usr/bin/env node
// 부나하벤 12CS(2026) 센터재고 감시
//
// CU: 포켓CU /api/v1/order (dispMenuNo 20=CU BAR 주류관, 22=예약구매 등) productList 를 폴링.
//     각 상품의 encodedCnt(Base64)를 디코딩하면 "stock:N" = 센터(본사 물류) 배정 재고 수량.
//     APP) 온라인주류는 점포 진열 없이 센터에서 픽업/배송되므로 이 값이 실제 구매 가능 재고.
// CU 조기신호: /api/search/rest/stock/main 의 판매 플래그(on_item_no, deliv_yn, online_product_sale_yn 등) 변화 감시.
// E24: 공개 센터재고 API 없음 → 유일한 신호인 점포재고(stock-search/store)를 느린 주기로 병행.
//     WATCH_E24_INTERVAL_MS=0 이면 E24 스캔 비활성.
//
// 알림: Apps Script 웹앱 → lsu1080@gmail.com (URL은 ~/.cvs-stock/mail-url.txt)
// 사용: node scripts/watch-bunnahaben-center.mjs
//   WATCH_INTERVAL_MS    CU 폴링 주기 (기본 60000)
//   WATCH_E24_INTERVAL_MS E24 점포스캔 주기 (기본 0=끔, 점포재고 불필요 시 그대로)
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
const POLL_MS = Number(process.env.WATCH_INTERVAL_MS ?? 60_000);
const E24_INTERVAL_MS = Number(process.env.WATCH_E24_INTERVAL_MS ?? 0);
const STATE_FILE = join(STATE_DIR, 'watch-center-state.json');
const STORE_CACHE = join(STATE_DIR, 'e24-stores.json');
const LOG_FILE = join(STATE_DIR, 'watch-center.log');

const E24_PLU = '5029704222025'; // 위스키)부나하벤12년캐스크스트랭스(2026)(내부코드)
const CU_SEARCH_WORD = '부나하벤12CS';
const CU_MENUS = ['20', '22', '19', '21', '23']; // CU BAR / 예약구매 / 픽업 / 배달 / 홈배송
const MENU_NAMES = { '20': 'CU BAR(주류)', '22': '예약구매', '19': '픽업', '21': '배달', '23': '홈배송' };
const E24_BATCH = 150;
const E24_CONCURRENCY = 4;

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

// 부나하벤 12년 캐스크스트렝스(2026) 타겟 판별 — 일반 12년/18년/스튜라더와 구분
function isTargetItem(name) {
  const n = String(name ?? '');
  if (!/부나하벤|bunnahabhain/i.test(n)) return false;
  return /12\s*CS|12년?\s*캐스크|캐스크\s*스트렝스|캐스크\s*스트랭스|cask\s*strength/i.test(n);
}

function isBunnahabhain(name) {
  return /부나하벤|bunnahabhain/i.test(String(name ?? ''));
}

// encodedCnt: "tot:12;day:12;tmpOrder:0;stock:12;totBuy:0;dayBuy:0;onceMin:0;soldout:N" (Base64)
function decodeStock(encodedCnt) {
  const out = {};
  if (!encodedCnt) return out;
  try {
    const s = Buffer.from(String(encodedCnt), 'base64').toString('utf8');
    for (const part of s.split(';')) {
      const i = part.indexOf(':');
      if (i > 0) out[part.slice(0, i)] = part.slice(i + 1);
    }
  } catch {}
  return out;
}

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
    return { cuItems: {}, cuFlags: {}, e24: {}, e24LastRun: 0, initialized: false };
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

// ---------- CU 센터재고 ----------
async function cuOrderProducts(menuNo) {
  const r = await fetchRetry('https://www.pocketcu.co.kr/api/v1/order', {
    method: 'POST',
    headers: CU_H,
    body: JSON.stringify({ dispMenuNo: menuNo, areaPageNo: 0, storeCd: '' }),
  });
  if (!r.ok) throw new Error(`CU order/${menuNo} HTTP ${r.status}`);
  const j = await r.json();
  return j?.productList ?? [];
}

async function cuSearchItem() {
  const r = await fetchRetry('https://www.pocketcu.co.kr/api/search/rest/stock/main', {
    method: 'POST',
    headers: CU_H,
    body: JSON.stringify({
      searchWord: CU_SEARCH_WORD,
      spellModifyUseYn: 'Y',
      offset: 0,
      limit: 10,
      searchSort: 'recom',
    }),
  });
  if (!r.ok) throw new Error(`CU search HTTP ${r.status}`);
  const j = await r.json();
  return j?.data?.stockResult?.result?.rows?.map((x) => x.fields) ?? [];
}

// 판매 플래그 중 의미 있는 변화만 추출
const FLAG_KEYS = [
  'on_item_no', 'deliv_yn', 'pickup_yn', 'home_yn', 'reserv_yn', 'store_yn',
  'online_product_sale_yn', 'online_product_del_yn', 'online_product_disp_yn',
  'sale_s_ymdhms', 'sale_e_ymdhms', 'launch_ymd', 'mod_ymdhms', 'item_nm',
];

async function scanCU(state, mails) {
  // 1) 오더/전시 메뉴에서 타겟 상품 + 센터재고
  const seen = new Map(); // key: menu:onItemNo|name
  for (const menu of CU_MENUS) {
    let products;
    try {
      products = await cuOrderProducts(menu);
    } catch (e) {
      log(`CU ${MENU_NAMES[menu]} 조회 오류: ${e.message}`);
      continue;
    }
    for (const p of products) {
      const name = p.prdDispNm ?? '';
      if (!isBunnahabhain(name)) continue;
      const st = decodeStock(p.encodedCnt);
      const stock = Number(st.stock ?? p.centerStockCnt ?? 0);
      const rec = {
        menu: MENU_NAMES[menu],
        name,
        onItemNo: p.onItemNo ?? '',
        itemSvcId: p.itemSvcId ?? '',
        saleYn: p.saleYn ?? '',
        stock,
        centerStockCnt: p.centerStockCnt ?? null,
        tmpOrder: Number(st.tmpOrder ?? p.tmpOrderCnt ?? 0),
        soldout: st.soldout ?? '',
        tot: Number(st.tot ?? 0),
        day: Number(st.day ?? 0),
        salePrc: p.salePrc ?? null,
      };
      seen.set(`${menu}:${p.onItemNo || name}`, rec);

      const key = `cu:${menu}:${p.onItemNo || name}`;
      const prev = state.cuItems[key];
      const isTarget = isTargetItem(name);
      if (!prev) {
        state.cuItems[key] = { firstSeen: new Date().toISOString(), lastStock: stock, alerted: false };
        log(`CU 상품 발견 [${rec.menu}] ${name} onItemNo=${rec.onItemNo} stock=${stock} saleYn=${rec.saleYn}`);
        if (!state.initialized) continue; // 첫 스윕은 베이스라인 — 기존 상품은 메일 없이 기록만
        mails.push({
          kind: 'new',
          subject: `[센터재고감시] CU ${isTarget ? '타겟상품 ' : ''}신규 등록: ${name}`,
          lines: [
            `CU ${rec.menu}에 부나하벤 상품이 새로 표시되었습니다.`,
            `상품: ${name}`,
            `onItemNo: ${rec.onItemNo || '(없음)'}`,
            `센터재고(stock): ${stock} / 센터재고필드: ${rec.centerStockCnt ?? '-'} / 임시주문: ${rec.tmpOrder}`,
            `판매한도 tot/day: ${rec.tot}/${rec.day} / saleYn: ${rec.saleYn} / 품절플래그: ${rec.soldout || '-'}`,
            `가격: ${rec.salePrc ?? '-'}`,
          ],
        });
      } else if (prev.lastStock !== stock) {
        state.cuItems[key].lastStock = stock;
        if (stock > 0 && prev.lastStock <= 0) {
          mails.push({
            kind: 'stock',
            subject: `[센터재고감시] CU 센터재고 감지: ${name} ${stock}개`,
            lines: [
              `CU ${rec.menu} 상품의 센터재고가 0 → ${stock}개로 변경되었습니다.`,
              `상품: ${name}`,
              `onItemNo: ${rec.onItemNo || '(없음)'}`,
              `센터재고(stock): ${stock} / 임시주문: ${rec.tmpOrder} / 품절플래그: ${rec.soldout || '-'}`,
              `판매한도 tot/day: ${rec.tot}/${rec.day} / saleYn: ${rec.saleYn}`,
            ],
          });
          log(`CU 센터재고 감지 [${rec.menu}] ${name} stock=${stock}`);
        } else {
          log(`CU 재고 변동 [${rec.menu}] ${name}: ${prev.lastStock} → ${stock}`);
        }
      }
      if (isTarget && stock > 0 && !state.cuItems[key].alerted) {
        state.cuItems[key].alerted = true;
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  // 2) 검색 API 플래그 변화 (조기 신호 — on_item_no 부여/판매채널 오픈)
  try {
    const items = await cuSearchItem();
    for (const f of items) {
      const key = `search:${f.item_cd}`;
      const cur = {};
      for (const k of FLAG_KEYS) cur[k] = f[k] ?? '';
      const prev = state.cuFlags[key];
      if (!prev) {
        state.cuFlags[key] = { ...cur, firstSeen: new Date().toISOString() };
        log(`CU 검색상품 등록 확인: ${f.item_nm} (${f.item_cd})`);
        continue;
      }
      const changed = FLAG_KEYS.filter((k) => String(prev[k] ?? '') !== String(cur[k] ?? ''));
      if (changed.length > 0) {
        const diffs = changed.map((k) => `${k}: ${prev[k] || '∅'} → ${cur[k] || '∅'}`).join(', ');
        state.cuFlags[key] = { ...cur };
        log(`CU 플래그 변화 ${f.item_nm}: ${diffs}`);
        const liveSignals = changed.filter((k) =>
          ['on_item_no', 'deliv_yn', 'pickup_yn', 'home_yn', 'reserv_yn', 'online_product_sale_yn', 'sale_s_ymdhms'].includes(k),
        );
        if (liveSignals.length > 0) {
          mails.push({
            kind: 'flag',
            subject: `[센터재고감시] CU 판매 신호 변경: ${f.item_nm}`,
            lines: [
              `CU 상품의 판매 관련 필드가 변경되었습니다.`,
              `상품: ${f.item_nm} (${f.item_cd})`,
              `변경: ${diffs}`,
              '',
              'on_item_no가 부여되면 웹/앱 상세가 열리고, 채널 플래그가 Y가 되면 주문 가능 상태입니다.',
            ],
          });
        }
      }
    }
  } catch (e) {
    log(`CU 검색 조회 오류: ${e.message}`);
  }

  return [...seen.values()];
}

// ---------- 이마트24 (공개 센터재고 API 없음 → 점포재고만 가능) ----------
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

async function scanE24(state, mails) {
  const stores = await loadE24Stores();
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
          hits.push({ code: String(row.BIZNO), name: st.name ?? row.BIZNO, stock: qty, address: st.address ?? '' });
        }
      }
    } catch (e) {
      log(`E24 배치 오류: ${e.message}`);
    }
    done++;
    if (done % 10 === 0) log(`E24 스캔 진행: ${done}/${batches.length} 배치`);
  });
  log(`E24 스캔 완료: 점포 ${codes.length}, 재고 ${hits.length}`);

  const fresh = [];
  for (const h of hits) {
    if (!state.e24[h.code]) {
      state.e24[h.code] = new Date().toISOString();
      fresh.push(h);
    }
  }
  if (fresh.length > 0) {
    mails.push({
      kind: 'e24',
      subject: `[재고감시] E24 부나하벤12CS 점포재고 발견 ${fresh.length}곳`,
      lines: [
        '이마트24 부나하벤 12년 CS(2026) 점포 재고가 발견되었습니다.',
        '(E24는 공개 센터재고 API가 없어 점포재고 기준입니다)',
        '',
        ...fresh.map((h) => `E24\t${h.name}\t재고 ${h.stock}\t${h.address}`),
        '',
        `감지 시각: ${new Date().toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })}`,
        '※ 실시간 재고는 변동될 수 있으니 방문 전 매장 확인 권장.',
      ],
    });
  }
}

// ---------- 메인 루프 ----------
const sec = (ms) => `${Math.round(ms / 1000)}초`;
log(
  `센터재고 감시 시작: CU ${CU_MENUS.length}개 메뉴 + 검색플래그 ${sec(POLL_MS)} 주기` +
    (E24_INTERVAL_MS > 0 ? `, E24 점포스캔 ${sec(E24_INTERVAL_MS)} 주기` : ', E24 비활성') +
    `, 수신 ${TO}`,
);
let lastE24 = 0;
for (;;) {
  const state = loadState();
  const mails = [];
  try {
    const cuItems = await scanCU(state, mails);
    const target = cuItems.filter((i) => isTargetItem(i.name));
    if (target.length > 0) {
      log(
        `CU 타겟상품 현재 상태: ` +
          target.map((t) => `[${t.menu}] ${t.name} stock=${t.stock} saleYn=${t.saleYn}`).join(' | '),
      );
    } else {
      log(`CU 오더 메뉴 ${CU_MENUS.length}개 조회 완료 — 부나하벤 상품 ${cuItems.length}종 (타겟 0)`);
    }
  } catch (e) {
    log(`CU 스캔 오류: ${e.message}`);
  }

  if (E24_INTERVAL_MS > 0 && Date.now() - lastE24 >= E24_INTERVAL_MS) {
    lastE24 = Date.now();
    state.e24LastRun = lastE24;
    try {
      await scanE24(state, mails);
    } catch (e) {
      log(`E24 스캔 오류: ${e.message}`);
    }
  }

  state.initialized = true;
  saveState(state);

  for (const m of mails) {
    try {
      await sendMail(m.subject, m.lines.join('\n'));
      log(`이메일 발송: ${m.subject}`);
    } catch (e) {
      log(`메일 발송 실패: ${e.message}`);
    }
  }

  await new Promise((r) => setTimeout(r, POLL_MS));
}
