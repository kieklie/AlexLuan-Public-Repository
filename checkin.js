const { chromium } = require('playwright');
const crypto = require('crypto');

const COOKIE = process.env.GLADOS_COOKIE || '';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PROXY = process.env.GLADOS_PROXY || '';
const ORIGIN = 'https://glados.network';

function parseCookies(raw) {
  return raw.split(';').map(s => s.trim()).filter(s => s.includes('=')).map(s => {
    const i = s.indexOf('=');
    return { name: s.slice(0, i).trim(), value: s.slice(i + 1).trim(), domain: '.glados.network', path: '/' };
  });
}
const wait = ms => new Promise(r => setTimeout(r, ms));
const log = m => console.log(m);

async function launchBrowser() {
  const base = {
    headless: false,
    ignoreDefaultArgs: ['--enable-automation'],
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled']
  };
  if (PROXY) base.proxy = { server: PROXY };
  for (const opts of [{ channel: 'chrome' }, {}]) {
    try {
      const b = await chromium.launch({ ...base, ...opts });
      log('浏览器已启动：' + (opts.channel || '内置 chromium') + (PROXY ? '（走代理）' : '（直连）'));
      return b;
    } catch (e) {
      log('启动失败（' + (opts.channel || 'chromium') + '）：' + String(e.message).split('\n')[0]);
    }
  }
  throw new Error('没有可用浏览器');
}

async function clickTurnstile(page) {
  const frames = page.frames().filter(f => f.url().includes('challenges.cloudflare.com'));
  for (const f of frames) {
    try {
      const cb = f.locator('input[type="checkbox"], [role="checkbox"], label.cb-lb, label');
      if (await cb.count()) {
        await cb.first().click({ timeout: 4000, force: true });
        log('  已点击 Turnstile 交互复选框（iframe 内）');
        return true;
      }
    } catch (e) { }
  }
  try {
    await page.mouse.move(30, 50, { steps: 12 });
    await page.mouse.click(42, 60);
    log('  已点击 Turnstile 交互复选框（坐标兜底）');
    return true;
  } catch (e) { return false; }
}

async function solveTurnstile(page, sitekey, nonce, rounds = 3) {
  for (let round = 1; round <= rounds; round++) {
    log('Turnstile 第 ' + round + '/' + rounds + ' 轮：渲染 widget');
    await page.evaluate(({ sitekey, nonce, round }) => {
      const old = document.getElementById('__glados_tsbox');
      if (old) old.remove();
      window.__ts = null;
      const box = document.createElement('div');
      box.id = '__glados_tsbox';
      box.style.cssText = 'width:320px;height:80px;position:fixed;left:20px;top:20px;z-index:2147483647;background:#fff;border:1px solid #ddd';
      document.body.appendChild(box);
      try {
        window.turnstile.render(box, {
          sitekey, action: 'checkin', cData: nonce, appearance: 'always', theme: 'light',
          callback: t => { window.__ts = { ok: true, token: t }; },
          'error-callback': e => { window.__ts = { ok: false, why: 'error:' + e }; },
          'expired-callback': () => { window.__ts = { ok: false, why: 'expired' }; }
        });
      } catch (e) { window.__ts = { ok: false, why: 'throw:' + e.message }; }
    }, { sitekey, nonce, round });

    for (let i = 0; i < 8; i++) {
      await wait(4000);
      const r = await page.evaluate(() => window.__ts);
      if (r && r.ok) { log('  Turnstile 放行，token 长度 ' + r.token.length); return r.token; }
      if (r && !r.ok) log('  Turnstile 报错：' + r.why);
      if (i === 1 || i === 4) await clickTurnstile(page);
    }
    log('  本轮未通过，重置后重试');
  }
  return '';
}

(async () => {
  const cookies = parseCookies(COOKIE);
  log('cookie 解析：' + cookies.length + ' 个键 -> ' + cookies.map(c => c.name).join(', '));
  if (cookies.length < 2) throw new Error('GLADOS_COOKIE 里没有足够的键');

  const browser = await launchBrowser();
  const ctx = await browser.newContext({
    userAgent: UA, locale: 'zh-CN', timezoneId: 'Asia/Shanghai',
    viewport: { width: 1440, height: 900 }
  });
  await ctx.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN', 'zh', 'en'] });
    Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
  });
  await ctx.addCookies(cookies);
  const page = await ctx.newPage();

  const api = [];
  page.on('response', async r => {
    if (!r.url().includes('/api/user/')) return;
    let body = '';
    try { body = await r.text(); } catch (e) { }
    const rec = { api: r.url().split('/api/user/')[1].split('?')[0], status: r.status(), body: body.slice(0, 400) };
    api.push(rec);
    if (rec.api === 'checkin') log('[签到接口] HTTP ' + rec.status + ' | ' + rec.body);
  });

  const nav = await page.goto(ORIGIN + '/console/checkin', { waitUntil: 'domcontentloaded', timeout: 90000 });
  log('页面 HTTP ' + (nav ? nav.status() : '无响应') + ' | 标题：' + await page.title());

  const libReady = await page.waitForFunction(() => typeof window.turnstile !== 'undefined', { timeout: 40000 }).then(() => true).catch(() => false);
  log('Turnstile 库加载：' + (libReady ? '就绪' : '失败'));
  if (!libReady) throw new Error('challenges.cloudflare.com 脚本未能加载');

  const auth = await page.evaluate(async () => {
    const r = await fetch('/api/user/status', { credentials: 'include' });
    return await r.text();
  }).catch(() => '');
  const authOk = /"code"\s*:\s*0/.test(auth);
  const daysHit = auth.match(/"leftDays":"([0-9.]+)"/);
  log('账号鉴权：' + (authOk ? '有效' : '失败') + (daysHit ? ' | 剩余 ' + parseInt(daysHit[1], 10) + ' 天' : ''));
  if (!authOk) { log('FAIL: cookie 无效或未登录'); await browser.close(); process.exit(1); }

  const ch = await page.evaluate(async () => {
    const r = await fetch('/api/user/checkin/challenge', { credentials: 'include' });
    return await r.json();
  });
  log('challenge：' + JSON.stringify(ch));
  if (ch.code !== 0 || !ch.nonce) throw new Error('challenge 未返回 nonce');

  const proof = crypto.createHash('sha256').update(ch.nonce + '.glados-observer-v1').digest('hex');
  log('proof 已生成：' + proof.slice(0, 20) + '…');

  let tsState = 'off';
  let turnstileToken = '';
  if (ch.turnstile) {
    turnstileToken = await solveTurnstile(page, ch.turnstile, ch.nonce);
    if (!turnstileToken) {
      log('页面文本：' + (await page.evaluate(() => document.body.innerText || '')).replace(/\s+/g, ' ').slice(0, 500));
      try { await page.screenshot({ path: 'turnstile.png' }); log('已保存诊断截图 turnstile.png'); } catch (e) { }
      log('结论：TURNSTILE_BLOCKED —— 验证组件未放行（IP/环境不被 Cloudflare 信任），未发起签到请求');
      await browser.close();
      process.exit(2);
    }
    tsState = 'ok';
  } else {
    log('本次 challenge 未要求 Turnstile，直接提交');
  }

  await wait(2600);
  const payload = { token: new URL(ORIGIN).hostname, nonce: ch.nonce, proof, tsState };
  if (turnstileToken) payload.turnstile = turnstileToken;
  log('提交签到（tsState=' + tsState + '）');
  const res = await page.evaluate(async p => {
    const r = await fetch('/api/user/checkin', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept': 'application/json, text/plain, */*' },
      body: JSON.stringify(p), credentials: 'include'
    });
    return { status: r.status, text: await r.text() };
  }, payload);
  log('页内签到：HTTP ' + res.status + ' | ' + res.text);

  const t = res.text;
  let verdict = 'UNKNOWN';
  if (/"code"\s*:\s*0/.test(t) && !/"code"\s*:\s*[45]/.test(t)) verdict = 'SUCCESS';
  else if (/device-mismatch|"code"\s*:\s*4/.test(t)) verdict = 'DEVICE_MISMATCH';
  else if (/turnstile|"code"\s*:\s*5/.test(t)) verdict = 'TURNSTILE';
  else if (/没有权限|"code"\s*:\s*-2/.test(t)) verdict = 'UNAUTHORIZED';
  log('结论：' + verdict);
  log('接口汇总：' + JSON.stringify(api.slice(-6)));

  await browser.close();
  process.exit(verdict === 'SUCCESS' ? 0 : 1);
})().catch(e => { log('FAIL: ' + String(e.message)); process.exit(1); });
