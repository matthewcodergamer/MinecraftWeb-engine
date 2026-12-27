// The public page in a visible Chrome window: open it, press its button, wait for the title screen.
const { chromium } = require('playwright-core');
const fs = require('fs');
(async () => {
  const b = await chromium.launch({ channel: 'chrome', headless: false, ignoreDefaultArgs: ['--enable-automation'],
    args: ['--start-maximized', '--test-type', '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required'] });
  const p = await (await b.newContext({ viewport: null })).newPage();
  const t0 = Date.now(), log = (...a) => console.log('WIN', ((Date.now() - t0) / 1000).toFixed(1), Date.now() / 1000, ...a);
  const net = {};
  const cdp = await p.context().newCDPSession(p);
  await cdp.send('Network.enable');
  cdp.on('Network.responseReceived', (e) => { net[e.requestId] = e.response.url; });
  cdp.on('Network.loadingFinished', (e) => { if (e.encodedDataLength > 200000) log('NET', e.encodedDataLength, (net[e.requestId] || '?').replace(/\?.*/, '').slice(-90)); });
  await p.waitForTimeout(3000);
  log('open');
  await p.goto('https://matthewcodergamer.github.io/', { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(5000);
  for (const f of p.frames()) log('FRAME', f.url().slice(0, 140), JSON.stringify(await f.$$eval('button,a[href],[role=button]', (x) => x.filter((e) => e.offsetParent).map((e) => (e.id || '') + ':' + e.textContent.trim().slice(0, 30)).slice(0, 25)).catch(String)));
  let last = '';
  const end = Date.now() + 420000;
  let titleAt = 0;
  while (Date.now() < end) {
    for (const f of p.frames()) {
      const hit = await f.evaluate(() => {
        const e = [...document.querySelectorAll('button,a,[role=button]')].find((x) => x.offsetParent && !x.disabled && /^(play|start|continue|skip|launch)/i.test(x.textContent.trim()));
        if (!e) return '';
        const r = e.getBoundingClientRect(); return JSON.stringify([e.textContent.trim().slice(0, 40), r.x + r.width / 2, r.y + r.height / 2]);
      }).catch(() => '');
      if (hit && hit !== last) { last = hit; log('CLICK', f.url().slice(0, 80), hit); await p.waitForTimeout(1200);
        await f.locator('button,a,[role=button]').filter({ hasText: /^\s*(play|start|continue|skip|launch)/i }).first().click({ timeout: 4000 }).catch((e) => log('no click', String(e).slice(0, 120))); }
      const s = await f.evaluate(() => String((window.__mc || {})['boot-state'] || '')).catch(() => '');
      if (/TitleScreen/.test(s) && /loadFinished=true/.test(s) && !titleAt) { titleAt = Date.now(); log('TITLE'); }
    }
    if (titleAt && Date.now() - titleAt > 9000) break;
    await p.waitForTimeout(500);
  }
  // A look around the menu with the real mouse: Singleplayer, then the Create World screen.
  const s = await p.evaluate(() => [innerWidth, innerHeight]);
  await p.mouse.move(s[0] * 0.5, s[1] * 0.42, { steps: 40 }); await p.waitForTimeout(700); log('menu');
  await p.mouse.click(s[0] * 0.5, s[1] * 0.45); await p.waitForTimeout(6000);
  log('done');
  await b.close();
})().catch((e) => { console.log('WIN failed', e); process.exit(1); });
