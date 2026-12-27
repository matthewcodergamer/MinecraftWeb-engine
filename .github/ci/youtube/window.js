// The public page in a visible Chrome window: press PLAY with the real mouse pointer, wait for the
// title screen, make a world from the menu, walk about. The screen is recorded from outside.
const { chromium } = require('playwright-core');
const { execFileSync } = require('child_process');
(async () => {
  const b = await chromium.launch({ channel: 'chrome', headless: false, ignoreDefaultArgs: ['--enable-automation'],
    args: ['--start-maximized', '--test-type', '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required'] });
  const p = await (await b.newContext({ viewport: null })).newPage();
  const log = (...a) => console.log('WIN', (Date.now() / 1000).toFixed(2), ...a);
  const net = {}, cdp = await p.context().newCDPSession(p);
  await cdp.send('Network.enable');
  cdp.on('Network.responseReceived', (e) => { net[e.requestId] = e.response.url; });
  cdp.on('Network.loadingFinished', (e) => { if (e.encodedDataLength > 1e6) log('NET', e.encodedDataLength, (net[e.requestId] || '?').replace(/\?.*/, '').slice(-90)); });
  const wait = (ms) => p.waitForTimeout(ms);
  // Page coordinates to screen coordinates, then the real pointer moves there and clicks.
  async function pointer(x, y, click = true, ms = 900) {
    const w = await p.evaluate(() => [screenX, screenY, outerWidth - innerWidth, outerHeight - innerHeight]);
    const at = Math.round(w[0] + w[2] / 2 + x) + ',' + Math.round(w[1] + w[3] + y);
    try { execFileSync('cliclick', ['-e', String(ms), 'm:' + at].concat(click ? ['w:120', 'c:' + at] : []), { timeout: 15000 }); return true; } catch (e) { log('cliclick', String(e.stderr || e).slice(0, 150)); return false; }
  }
  const offset = async (f) => { let x = 0, y = 0; while (f.parentFrame()) { const h = await f.frameElement(), r = await h.boundingBox(); if (r) { x += r.x; y += r.y; } break; } return [x, y]; };
  const game = async () => { for (const f of p.frames()) if (await f.evaluate(() => !!(window.__mc && window.__mc['boot-state'] !== undefined && window.__mcSDL)).catch(() => false)) return f; };
  const state = async (k) => { const f = await game(); return f ? await f.evaluate((k) => String((window.__mc || {})[k] || ''), k).catch(() => '') : ''; };
  await pointer(700, 500, false, 200);
  await wait(2500);
  log('open');
  await p.goto('https://matthewcodergamer.github.io/', { waitUntil: 'domcontentloaded' });
  await wait(6000);
  const spot = await p.evaluate(() => { const e = [...document.querySelectorAll('button,a,[role=button]')].filter((x) => x.offsetParent && /^play$/i.test(x.textContent.trim())).sort((a, b) => b.getBoundingClientRect().width * b.getBoundingClientRect().height - a.getBoundingClientRect().width * a.getBoundingClientRect().height)[0]; const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; });
  log('PLAY', spot);
  await pointer(...spot);
  await wait(2500);
  if (p.frames().length < 3) { log('page click'); await p.mouse.click(...spot); }
  let seen = '', end = Date.now() + 240000, ok = false;
  while (Date.now() < end && !ok) {
    for (const f of p.frames()) {
      const t = await f.$$eval('button,a,[role=button]', (x) => x.filter((e) => e.offsetParent && !e.disabled).map((e) => e.textContent.trim().slice(0, 24)).filter(Boolean).slice(0, 12)).catch(() => []);
      const k = f.url().slice(0, 90) + ' ' + JSON.stringify(t); if (k !== seen && f !== p.mainFrame()) { seen = k; log('FRAME', k); }
      if (t.some((x) => /^(skip|continue|close ad)/i.test(x))) await f.locator('button,a,[role=button]').filter({ hasText: /^\s*(skip|continue|close ad)/i }).first().click({ timeout: 2000 }).catch(() => {});
    }
    const s = await state('boot-state'); ok = /TitleScreen/.test(s) && /loadFinished=true/.test(s) && /overlay=null/.test(s);
    await wait(400);
  }
  log(ok ? 'TITLE' : 'no title', await state('boot-state'));
  async function press(label, screen, limit = 60000) {
    const end = Date.now() + limit;
    while (Date.now() < end) {
      const raw = await state('screen-buttons'), head = raw.split(' | ')[0], win = / window=(\d+)x(\d+)/.exec(head), gui = / gui=(\d+)x(\d+)/.exec(head);
      if (win && gui && head.includes(screen)) for (const part of raw.split(' | ').slice(1)) {
        const i = part.lastIndexOf('@'); if (part.slice(0, i) !== label) continue;
        const n = part.slice(i + 1).split(',').map(Number), f = await game();
        const c = await f.evaluate(() => { let w = window, x = 0, y = 0; const r = w.__mcSDL.canvas.getBoundingClientRect(); try { while (w.frameElement) { const q = w.frameElement.getBoundingClientRect(); x += q.x; y += q.y; w = w.parent; } } catch (e) { } return [x + r.x, y + r.y, r.width, r.height]; });
        let top = f; while (top.parentFrame() && top.parentFrame() !== p.mainFrame()) top = top.parentFrame();
        const o = top.parentFrame() ? await offset(top) : [0, 0];
        const x = o[0] + c[0] + (n[0] + n[2] / 2) / gui[1] * c[2], y = o[1] + c[1] + (n[1] + n[3] / 2) / gui[2] * c[3];
        log('CLICK', label, Math.round(x), Math.round(y));
        await pointer(x, y); await wait(900);
        if ((await state('screen-buttons')) === raw) { log('again by page'); await p.mouse.move(x, y); await p.mouse.click(x, y); }
        return true;
      }
      await wait(300);
    }
    log('missing', label);
  }
  await wait(5000);
  await press('Singleplayer', 'TitleScreen');
  await wait(4000);
  await press('Create New World', 'CreateWorldScreen', 90000);
  end = Date.now() + 260000;
  while (Date.now() < end && !/level=true player=true/.test(await state('boot-state'))) await wait(1000);
  for (let i = 0; i < 60 && !/screen=null/.test(await state('boot-state')); i++) await wait(500);
  log('WORLD', await state('boot-state')); await wait(5000);
  const f = await game(); const key = (c, d) => f.evaluate(([c, d]) => { window.__mcSDL.injectKey(c, d); }, [c, d]);
  const look = (dx, dy, ms) => f.evaluate(([dx, dy, ms]) => new Promise((ok) => { const t0 = performance.now(); let px = 0, py = 0; (function go() { const k = Math.min(1, (performance.now() - t0) / ms), x = Math.round(dx * k), y = Math.round(dy * k); if (x !== px || y !== py) window.__mcSDL.injectMouse(x - px, y - py); px = x; py = y; k < 1 ? requestAnimationFrame(go) : ok(); })(); }), [dx, dy, ms]);
  log('WALK'); await key('KeyW', true); await look(300, 0, 4000); await look(-500, 40, 4000); await key('Space', true); await wait(200); await key('Space', false); await look(200, 0, 3000); await key('KeyW', false);
  log('LOOK'); await look(1200, -60, 7000); await wait(1500);
  log('done');
  await b.close();
})().catch((e) => { console.log('WIN failed', String(e.stack || e).slice(0, 900)); process.exit(1); });
