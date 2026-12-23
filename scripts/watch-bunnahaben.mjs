#!/usr/bin/env node
// 부나하벤 12년 CS(캐스크 스트렝스) 편의점 상품 등록 감시
// CU/이마트24 상품검색 API를 주기적으로 폴링해 타겟 상품이 카탈로그에 등록되면
// Google Apps Script 웹앱을 통해 lsu1080@gmail.com으로 이메일 발송
// 사용: node scripts/watch-bunnahaben.mjs   (백그라운드: nohup node ... &)
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// 메일 발송 URL은 외부 파일/환경변수로 분리 (레포에 커밋하지 않음)
const STATE_DIR_EARLY = join(homedir(), '.cvs-stock');
const MAIL_URL =
  process.env.WATCH_MAIL_URL ??
  (existsSync(join(STATE_DIR_EARLY, 'mail-url.txt'))
    ? readFileSync(join(STATE_DIR_EARLY, 'mail-url.txt'), 'utf8').trim()
    : '');
const TO = process.env.WATCH_MAIL_TO ?? 'lsu1080@gmail.com';
const POLL_MS = Number(process.env.WATCH_INTERVAL_MS ?? 5 * 60 * 1000);
const STATE_DIR = join(homedir(), '.cvs-stock');
const STATE_FILE = join(STATE_DIR, 'watch-bunnahaben.json');
const LOG_FILE = join(STATE_DIR, 'watch-bunnahaben.log');
const KEYWORD = '부나하벤';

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
  'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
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
    return { seen: {}, alerted: {} };
  }
}
function saveState(s) {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 1));
}

// 부나하벤 12년 CS/캐스크스트렝스 계열만 타겟. 다른 연도·제품은 노이즈라 제외.
function isTarget(name) {
  if (!/부나하벤/i.test(name)) return false;
  return /(cs|캐스크|스트렝|스트랭|cask)/i.test(name) || /202[5-9]/.test(name);
}

async function cuItems() {
  const r = await fetch('https://www.pocketcu.co.kr/api/search/rest/stock/main', {
    method: 'POST',
    headers: CU_H,
    body: JSON.stringify({
      searchWord: KEYWORD,
      spellModifyUseYn: 'Y',
      offset: 0,
      limit: 30,
      searchSort: 'recom',
    }),
  });
  if (!r.ok) throw new Error(`CU 검색 HTTP ${r.status}`);
  const j = await r.json();
  return (j?.data?.stockResult?.result?.rows ?? []).map((x) => {
    const f = x.fields ?? {};
    return {
      chain: 'CU',
      code: f.item_cd,
      onItemNo: f.on_item_no,
      name: f.item_nm,
      price: f.hyun_maega,
    };
  });
}

async function e24Items() {
  const r = await fetch('https://everse.emart24.co.kr/stock/stock/search', {
    method: 'POST',
    headers: E24_H,
    body: `currentPage=1&pageCnt=50&sortType=SALE&saleProductYn=N&searchWord=${encodeURIComponent(KEYWORD)}`,
  });
  if (!r.ok) throw new Error(`이마트24 검색 HTTP ${r.status}`);
  const j = await r.json();
  return (j.productList ?? []).map((p) => ({
    chain: 'E24',
    code: p.pluCd,
    name: p.goodsNm,
  }));
}

async function sendMail(subject, body) {
  if (!MAIL_URL) throw new Error('메일 URL 없음: ~/.cvs-stock/mail-url.txt 또는 WATCH_MAIL_URL');
  const r = await fetch(MAIL_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ subject, body }),
    redirect: 'follow',
  });
  const t = await r.text();
  if (!r.ok || t !== 'ok') throw new Error(`메일 발송 실패: HTTP ${r.status} ${t.slice(0, 100)}`);
}

async function poll() {
  const state = loadState();
  const found = [];
  for (const [label, fn] of [
    ['CU', cuItems],
    ['이마트24', e24Items],
  ]) {
    try {
      for (const it of await fn()) {
        const key = `${it.chain}:${it.code}`;
        if (!state.seen[key]) {
          state.seen[key] = { name: it.name, firstSeen: new Date().toISOString() };
          log(`신규 상품 감지: ${it.chain} ${it.name} (${it.code})`);
        }
        if (isTarget(it.name) && !state.alerted[key]) found.push(it);
      }
    } catch (e) {
      log(`${label} 조회 오류: ${e.message}`);
    }
  }
  saveState(state);

  for (const it of found) {
    const key = `${it.chain}:${it.code}`;
    const subject = `[재고감시] ${it.chain} ${it.name} 등록됨`;
    const body = [
      `${it.chain} 상품 카탈로그에 타겟 상품이 등록되었습니다.`,
      '',
      `상품명: ${it.name}`,
      `상품코드: ${it.code}`,
      it.onItemNo ? `onItemNo: ${it.onItemNo}` : '',
      it.price ? `가격: ${Number(it.price).toLocaleString()}원` : '',
      '',
      `감지 시각: ${new Date().toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })}`,
      '',
      '※ 카탈로그 등록 감지이며 실제 점포 재고는 별도 확인이 필요합니다.',
    ]
      .filter(Boolean)
      .join('\n');
    try {
      await sendMail(subject, body);
      state.alerted[key] = new Date().toISOString();
      saveState(state);
      log(`이메일 발송 완료: ${subject}`);
    } catch (e) {
      log(`이메일 발송 실패(${key}): ${e.message}`);
    }
  }
  return found.length;
}

const intervalTxt = POLL_MS % 60000 === 0 ? `${POLL_MS / 60000}분` : `${Math.round(POLL_MS / 1000)}초`;
log(`감시 시작: "${KEYWORD}" CS/캐스크 계열, ${intervalTxt} 간격, 수신 ${TO}`);
for (;;) {
  try {
    await poll();
  } catch (e) {
    log(`poll 오류: ${e.message}`);
  }
  await new Promise((r) => setTimeout(r, POLL_MS));
}
