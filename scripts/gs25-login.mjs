#!/usr/bin/env node
// GS25 로그인 세션 발급: 티켓 발급 -> GS 허브 bridge -> 네이버 로그인 -> v2 코드 교환 -> authReturn 토큰 저장
// 사용: node scripts/gs25-login.mjs [--profile <dir>] [--session <file>]
// 사전: npm i -D playwright && npx playwright install chromium (프로젝트 밖 임시 설치도 가능)
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const BFF = 'https://b2c-bff.woodongs.com';
const HUB = 'https://ex-hubpage.grm.gsretail.com';

const args = process.argv.slice(2);
function argOf(name, dflt) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
}
const SESSION_FILE =
  argOf('--session', null) ??
  process.env.GS25_SESSION_FILE ??
  join(homedir(), '.cvs-stock', 'gs25-session.json');
const PROFILE_DIR =
  argOf('--profile', null) ??
  process.env.GS25_PROFILE_DIR ??
  join(homedir(), '.cvs-stock', 'gs25-profile');
const DEVICE = randomUUID();

const HEADERS = {
  Accept: 'application/json',
  'Content-Type': 'application/json',
  'User-Agent': 'woodongs-app/5.3.61 (Android; 14; sdk_gphone64_arm64)',
  request_id: randomUUID(),
  appinfo_device_id: DEVICE,
  appinfo_model_name: 'sdk_gphone64_arm64',
  appinfo_os_version: '14',
  appinfo_app_version: '5.3.61',
  appinfo_app_build_number: '2132',
  appinfo_os_type: 'android',
  'grm-sysCdDtl': '2011',
};

async function issueTicket() {
  const r = await fetch(`${BFF}/api/bff/v4/grmHub/authTicket`, {
    method: 'POST',
    headers: HEADERS,
    body: '{}',
  });
  const j = await r.json();
  if (j?.resultCode !== '0000' || !j.ticket) throw new Error(`티켓 발급 실패: ${JSON.stringify(j).slice(0, 200)}`);
  return j.ticket;
}

// GS 허브 '닫기' 화면 또는 콜백 URL에서 code/state를 읽어 공식 v2 loginNaver를 호출한다.
const EXCHANGE_JS = `
(async()=>{
let c,s;
try{const o=JSON.parse(localStorage.getItem('loginObject')||'{}');c=o.code;s=o.state}catch(e){}
if(!c){const q=new URLSearchParams(location.search);c=q.get('code');s=q.get('state')}
if(!c)return{ok:false,msg:'no code: '+location.href};
const n=document.querySelector('#__nuxt')?.__vue_app__?.config.globalProperties.$nuxt;
if(!n?.runWithContext)return{ok:false,msg:'no nuxt ctx'};
const m=await import('/_nuxt/integration.qMzZghpE.js');
const r=await n.runWithContext(async()=>{
let a;try{a=typeof m.u==='function'?m.u():m.u?.value??m.u}catch(e){a=m.u?.value??m.u}
if(!a||typeof a.loginNaver!=='function'){for(const k in m){try{let v=m[k];v=typeof v==='function'?v():v?.value??v;if(v&&typeof v.loginNaver==='function'){a=v;break}}catch(e){}}}
return typeof a?.loginNaver==='function'?await a.loginNaver({code:c,state:s}):'NO_API'});
return{ok:true,result:typeof r==='string'?r:JSON.stringify(r).slice(0,600)};
})()`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    console.error('playwright가 없습니다. 프로젝트 밖에서라도 설치 후 다시 실행하세요:');
    console.error('  npm i playwright && npx playwright install chromium');
    console.error('  (또는 이 스크립트와 같은 Node에서 playwright를 resolve할 수 있게 설치)');
    process.exit(1);
  }

  const ticket = await issueTicket();
  const bridge =
    `${HUB}/bizmgt/signin/bridge?` +
    new URLSearchParams({
      grmSysCdDtl: '2011',
      page: 'NAVER',
      return: `${BFF}/api/bff/v4/grmHub/authReturn`,
      ticket,
    });
  console.log(`[+] ticket 발급, deviceId=${DEVICE}`);
  console.log(`[+] session=${SESSION_FILE}`);
  console.log(`[+] profile=${PROFILE_DIR}`);

  mkdirSync(PROFILE_DIR, { recursive: true });
  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    args: ['--start-maximized'],
    viewport: { width: 1280, height: 900 },
  });
  const page = ctx.pages[0] ?? (await ctx.newPage());
  await page.bringToFront();

  try {
    await page.goto(bridge, { waitUntil: 'domcontentloaded' });
    await sleep(4000);
    for (const sel of ["text=확인", "button:has-text('확인')"]) {
      try {
        await page.click(sel, { timeout: 1500 });
        console.log('[+] 팝업 닫기');
        break;
      } catch {}
    }
    await sleep(1000);
    try {
      await page.evaluate(
        `(async()=>{const r=document.querySelector('#__nuxt')?.__vue_app__?.config.globalProperties.$router;await r.push('/bizmgt/signin/bridge/naver')})()`,
      );
    } catch {
      await page.goto(`${HUB}/bizmgt/signin/bridge/naver`, { waitUntil: 'domcontentloaded' });
    }

    console.log('[+] 네이버 로그인을 기다립니다 (최대 5분). 창에서 로그인/동의만 완료하면 됩니다.');
    const deadline = Date.now() + 300_000;
    let lastLog = 0;
    let nidDumped = false;
    for (;;) {
      if (Date.now() > deadline) throw new Error(`시간 초과: ${page.url()}`);
      const u = page.url();
      if (u.includes('nid.naver.com') && !nidDumped && Date.now() - lastLog > 8000) {
        nidDumped = true;
        try {
          const dump = await page.evaluate(`(()=>{
const els=[...document.querySelectorAll('button,input[type=submit],input[type=button],a.btn,[role=button],.btn')];
return els.map(e=>({tag:e.tagName,type:e.type||'',text:(e.innerText||e.value||'').trim().slice(0,30),cls:(e.className||'').toString().slice(0,60),id:e.id||''})).slice(0,40)})()`);
          console.log('[i] naver 페이지 요소:', JSON.stringify(dump).slice(0, 1500));
        } catch {}
      }
      if (u.includes('nid.naver.com')) {
        for (const sel of [
          "button:has-text('동의')", "button:has-text('확인')", "input[value='동의']",
          "a:has-text('동의')", 'button[type=submit]', 'input[type=submit]',
          '.btn_green', '#approveBtn', 'button.btn_green',
        ]) {
          try {
            await page.click(sel, { timeout: 700 });
            console.log(`[+] naver 동의 클릭: ${sel}`);
            break;
          } catch {}
        }
      }
      // '닫기' 화면: localStorage.loginObject에 code 저장됨
      try {
        const lo = await page.evaluate(`localStorage.getItem('loginObject')`);
        if (lo && JSON.parse(lo).code) break;
      } catch {}
      if (u.includes('code=') && u.includes('grm.gsretail.com')) break;
      if (Date.now() - lastLog > 15000) {
        console.log('    ...', u.slice(0, 110));
        lastLog = Date.now();
      }
      await sleep(2000);
    }

    console.log('[+] code 확보, v2 코드 교환 실행...');
    try {
      const res = await page.evaluate(EXCHANGE_JS);
      console.log('[+] exchange:', JSON.stringify(res).slice(0, 400));
    } catch (e) {
      console.log('[+] exchange 중 리다이렉트(정상):', String(e.message ?? e).slice(0, 120));
    }

    try {
      await page.waitForURL('**/grmHub/authReturn**', { timeout: 30000 });
    } catch {}
    await sleep(1000);

    const finalUrl = page.url();
    console.log('[+] final:', finalUrl.slice(0, 160));
    const qs = new URL(finalUrl).searchParams;
    const token = qs.get('token');
    const refresh = qs.get('refresh');
    if (!token || !refresh) {
      const rp = await page.evaluate(
        `JSON.parse(sessionStorage.getItem('bridge')||'{}').returnParams||null`,
      ).catch(() => null);
      console.log('[i] returnParams:', JSON.stringify(rp).slice(0, 600));
      if (rp?.token && rp?.refresh) {
        saveSession(rp.token, rp.refresh);
        return;
      }
      throw new Error(`토큰을 얻지 못했습니다. result=${qs.get('result')} resultCode=${qs.get('resultCode')}`);
    }
    saveSession(token, refresh);
  } finally {
    await ctx.close();
  }
}

function saveSession(accessToken, refreshToken) {
  const file = SESSION_FILE;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ accessToken, refreshToken, deviceId: DEVICE }), {
    mode: 0o600,
  });
  console.log(`[+] 세션 저장 완료: ${file}`);
  console.log('[+] 이제 `node src/cli.js <상품> --chain gs25 --region 대전` 등을 사용할 수 있습니다.');
}

main().catch((e) => {
  console.error('오류:', e.message ?? e);
  process.exit(1);
});
