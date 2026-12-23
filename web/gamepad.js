// Controllers: Xbox, PlayStation, Razer Kishi, Backbone, Switch Pro and anything else the browser's
// Gamepad API reports, wired, Bluetooth or clipped to a phone.
//
// In a world: the sticks move and look with their full analog range, the triggers mine and place, and
// the rest follows Bedrock. In menus the left stick moves a cursor, the d-pad jumps between buttons
// and slots (mcport.rt.patch.PadScreens publishes where they are), and a bar names the buttons the way
// they are printed on the controller in hand. View / Create opens the controls card: look speed,
// invert, and every button can be changed. Presses become the same SDL events a keyboard and mouse
// make (native/sdl.js), so Minecraft's own input code runs unchanged.
//
// The controller takes over when it is used and lets go when the screen, mouse or keyboard is.
(function () {
  'use strict';
  if (typeof navigator.getGamepads !== 'function') return;

  const sdl = () => window.__mcSDL;
  const key = (code, down) => { const s = sdl(); if (s && s.injectKey) s.injectKey(code, down); };
  const button = (b, down) => { const s = sdl(); if (s && s.injectButton) s.injectButton(b, down); };
  // Java reads keys once a tick or frame, so a tap has to last a moment.
  const tapKey = (code, ms) => { key(code, true); setTimeout(() => key(code, false), ms || 60); };
  const pad = window.__mcPad = { active: false, screen: -1, targets: null, at: 0 };
  // Shared with touch.js; TouchPatches.keyboardTick takes the stick's direction and speed from it.
  const move = window.__mcTouchState || (window.__mcTouchState = { aim: false, x: 0, y: 0, tapMode: false, stick: false, moveX: 0, moveY: 0 });

  // ---------------------------------------------------------------- which controller
  const XBOX = ['A', 'B', 'X', 'Y', 'LB', 'RB', 'LT', 'RT', 'View', 'Menu', 'L3', 'R3', '\u25B2', '\u25BC', '\u25C0', '\u25B6', 'Home', 'Share'];
  const SONY = ['\u2715', '\u25CB', '\u25A1', '\u25B3', 'L1', 'R1', 'L2', 'R2', 'Create', 'Options', 'L3', 'R3', '\u25B2', '\u25BC', '\u25C0', '\u25B6', 'PS', 'Touchpad'];
  const NINTENDO = ['B', 'A', 'Y', 'X', 'L', 'R', 'ZL', 'ZR', '\u2212', '+', 'L3', 'R3', '\u25B2', '\u25BC', '\u25C0', '\u25B6', 'Home', 'Capture'];
  const TINT = {
    xbox: ['#6fcf3c', '#ff5a4f', '#4f9dff', '#ffc933'],
    sony: ['#8fb4ff', '#ff7d86', '#f29ad0', '#5fe0bd'],
    nintendo: ['#f2f2f2', '#f2f2f2', '#f2f2f2', '#f2f2f2'],
  };
  function identify(id) {
    const s = String(id || '').toLowerCase();
    const sony = { kind: 'sony', labels: SONY }, xbox = { kind: 'xbox', labels: XBOX };
    if (/backbone|358a/.test(s)) return { name: 'Backbone', ...(/playstation|\bps\b/.test(s) ? sony : xbox) };
    if (/kishi/.test(s)) return { name: 'Razer Kishi', ...xbox };
    if (/dualsense|0ce6|0df2/.test(s)) return { name: 'PlayStation controller', ...sony };
    if (/dualshock|054c|sony|playstation|^wireless controller|\bps[345]\b/.test(s)) {
      return { name: 'PlayStation controller', kind: 'sony', labels: SONY.map((l) => (l === 'Create' ? 'Share' : l)) };
    }
    if (/057e|nintendo|switch|joy-con|^pro controller/.test(s)) return { name: 'Switch controller', kind: 'nintendo', labels: NINTENDO };
    if (/1532|razer/.test(s)) return { name: 'Razer controller', ...xbox };
    if (/045e|xbox|xinput/.test(s)) return { name: 'Xbox controller', ...xbox };
    return { name: 'Controller', ...xbox };
  }

  // Browsers put most controllers in the "standard" order themselves. Firefox and some Linux drivers
  // hand over the raw one; these are the two raw layouts in use.
  const V = (b) => (b ? (typeof b === 'number' ? b : Math.max(b.value, b.pressed ? 1 : 0)) : 0);
  function read(g) {
    const a = g.axes, raw = g.buttons;
    const out = { b: new Array(18).fill(0), lx: a[0] || 0, ly: a[1] || 0, rx: a[2] || 0, ry: a[3] || 0 };
    const trig = (v) => Math.max(0, ((v || 0) + 1) / 2);
    if (g.mapping !== 'standard' && a.length === 8 && raw.length >= 11) {         // Linux kernel order
      const sony = info.kind === 'sony';
      const order = sony ? { 0: 0, 1: 1, 2: 3, 3: 2, 4: 4, 5: 5, 8: 8, 9: 9, 10: 16, 11: 10, 12: 11 }
        : { 0: 0, 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 8, 7: 9, 8: 16, 9: 10, 10: 11 };
      for (const k in order) out.b[order[k]] = V(raw[k]);
      // a trigger's axis reads 0 until it first moves, which would look half pressed
      out.b[6] = seenTrigger(2, a[2]) ? trig(a[2]) : 0;
      out.b[7] = seenTrigger(5, a[5]) ? trig(a[5]) : 0;
      out.rx = a[3]; out.ry = a[4];
      out.b[14] = a[6] < -0.5 ? 1 : 0; out.b[15] = a[6] > 0.5 ? 1 : 0;
      out.b[12] = a[7] < -0.5 ? 1 : 0; out.b[13] = a[7] > 0.5 ? 1 : 0;
    } else if (g.mapping !== 'standard' && info.kind === 'sony' && raw.length >= 13 && a.length >= 6) {   // PlayStation HID order
      const order = { 0: 2, 1: 0, 2: 1, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8, 9: 9, 10: 10, 11: 11, 12: 16, 13: 17, 14: 12, 15: 13, 16: 14, 17: 15 };
      for (const k in order) out.b[order[k]] = V(raw[k]);
      out.ry = a[5];
      if (a.length >= 10 && Math.abs(a[9]) <= 1.01) {                             // the d-pad as one 8-way axis
        const d = Math.round((a[9] + 1) * 3.5);
        out.b[12] = d === 7 || d === 0 || d === 1 ? 1 : 0; out.b[15] = d >= 1 && d <= 3 ? 1 : 0;
        out.b[13] = d >= 3 && d <= 5 ? 1 : 0; out.b[14] = d >= 5 && d <= 7 ? 1 : 0;
      }
    } else {
      for (let i = 0; i < 18; i++) out.b[i] = V(raw[i]);
    }
    return out;
  }
  const triggerSeen = {};
  function seenTrigger(i, v) { if (v) triggerSeen[i] = true; return triggerSeen[i]; }

  // ---------------------------------------------------------------- settings
  const ACTIONS = [
    ['jump', 'Jump', 0], ['sneak', 'Sneak / fly down', 1], ['attack', 'Mine / attack', 7], ['use', 'Place / use', 6],
    ['inventory', 'Inventory', 3], ['offhand', 'Swap hands', 2], ['prev', 'Hotbar left', 4], ['next', 'Hotbar right', 5],
    ['sprint', 'Sprint', 10], ['sneakLock', 'Sneak on / off', 11], ['drop', 'Drop (hold: stack)', 13], ['pick', 'Pick block', 14],
    ['view', 'Camera view', 12], ['chat', 'Chat', 15], ['pause', 'Pause', 9], ['controls', 'Controls', 8],
  ];
  const defaults = () => ({ speed: 5, invert: false, binds: Object.fromEntries(ACTIONS.map((a) => [a[0], a[2]])) });
  let set = defaults();
  try {
    const saved = JSON.parse(localStorage.getItem('mw_pad') || 'null');
    if (saved) set = { speed: Math.min(10, Math.max(1, saved.speed | 0 || 5)), invert: !!saved.invert, binds: { ...set.binds, ...saved.binds } };
  } catch (e) { /* no storage: defaults */ }
  const save = () => { try { localStorage.setItem('mw_pad', JSON.stringify(set)); } catch (e) { /* private window */ } };

  // ---------------------------------------------------------------- on-screen parts
  const css = document.createElement('style');
  css.textContent = `
  .pad-ui { position: fixed; z-index: 45; pointer-events: none; font: 400 13px/1.25 'Minecraft', monospace; color: #fff; text-shadow: 1px 1px 0 #3f3f3f; -webkit-user-select: none; user-select: none; }
  #pad-cursor { left: 0; top: 0; width: 26px; height: 26px; margin: -13px 0 0 -13px; display: none; }
  #pad-cursor.on { display: block; }
  #pad-cursor::before, #pad-cursor::after { content: ''; position: absolute; background: #fff; box-shadow: 0 0 0 2px rgba(0,0,0,.75); }
  #pad-cursor::before { left: 11px; top: 1px; width: 4px; height: 24px; }
  #pad-cursor::after { left: 1px; top: 11px; width: 24px; height: 4px; box-shadow: -2px 0 0 0 rgba(0,0,0,.75), 2px 0 0 0 rgba(0,0,0,.75); }
  #pad-toast { left: 50%; top: calc(env(safe-area-inset-top) + 10px); transform: translateX(-50%); padding: 9px 14px; background: rgba(16,16,16,.88); border: 2px solid #000; outline: 1px solid #5a5a5a; opacity: 0; transition: opacity .2s; white-space: nowrap; }
  #pad-toast.on { opacity: 1; }
  #pad-hints { left: calc(env(safe-area-inset-left) + 8px); bottom: calc(env(safe-area-inset-bottom) + 6px); display: none; gap: 5px 12px; flex-wrap: wrap; font-size: 12px; }
  #pad-hints.on { display: flex; }
  .pad-key { display: inline-block; box-sizing: border-box; min-width: 20px; height: 20px; padding: 0 5px; margin-right: 5px; border-radius: 10px; background: #1b1b1b; border: 1.5px solid #8b8b8b; text-align: center; font: 700 11px/17px system-ui, sans-serif; text-shadow: none; vertical-align: middle; }
  #pad-card { inset: 0; display: none; place-items: center; background: rgba(0,0,0,.6); pointer-events: auto; z-index: 46; }
  #pad-card.on { display: grid; }
  #pad-card > div { box-sizing: border-box; width: min(620px, 94vw); max-height: 94vh; overflow: auto; padding: 12px; background: #c6c6c6; border: 2px solid #000; box-shadow: inset 2px 2px 0 #fff, inset -2px -2px 0 #555; color: #3f3f3f; text-shadow: none; }
  #pad-card h2 { margin: 0 0 8px; font: inherit; font-size: 16px; }
  #pad-card ul { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: 1fr 1fr; gap: 3px 8px; }
  #pad-card li { display: flex; align-items: center; justify-content: space-between; min-height: 26px; padding: 0 7px; background: #8b8b8b; color: #fff; text-shadow: 1px 1px 0 #3f3f3f; border: 2px solid transparent; cursor: pointer; }
  #pad-card li.at { border-color: #fff; background: #6f7d9c; }
  #pad-card li .pad-key { margin: 0; }
  #pad-card p { margin: 8px 0 0; }
  #pad-keys { left: 50%; bottom: calc(env(safe-area-inset-bottom) + 34px); transform: translateX(-50%); display: none; padding: 6px; background: rgba(16,16,16,.92); border: 2px solid #000; outline: 1px solid #5a5a5a; z-index: 46; }
  #pad-keys.on { display: block; }
  #pad-keys div { display: flex; justify-content: center; gap: 3px; margin: 3px 0; }
  #pad-keys b { min-width: 26px; height: 24px; padding: 0 4px; box-sizing: border-box; font: inherit; line-height: 21px; text-align: center; background: #5a5a5a; border: 2px solid #222; }
  #pad-keys b.at { background: #6f7d9c; border-color: #fff; }
  body.pad-on canvas { cursor: none; }
  body.pad-on #mt-kbd { display: none; }`;
  const el = (id) => { const d = document.createElement('div'); d.id = id; d.className = 'pad-ui'; return d; };
  const cursorEl = el('pad-cursor'), toastEl = el('pad-toast'), hintsEl = el('pad-hints'), cardEl = el('pad-card'), keysEl = el('pad-keys');
  toastEl.setAttribute('role', 'status');
  const mount = () => { document.head.appendChild(css); document.body.append(cursorEl, hintsEl, keysEl, cardEl, toastEl); };
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);

  let info = identify('');
  const cap = (i) => '<span class="pad-key"' + (i < 4 ? ' style="color:' + TINT[info.kind][i] + '"' : '') + '>' + info.labels[i] + '</span>';
  let toastTimer = 0;
  function toast(html, ms) {
    toastEl.innerHTML = html;
    toastEl.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('on'), ms || 4000);
  }

  // ---------------------------------------------------------------- game state
  const boot = () => String((window.__mc && window.__mc['boot-state']) || '');
  const fresh = () => performance.now() - pad.at < 1500;
  const screenName = () => (/(?:^| )screen=(\S+)/.exec(boot()) || [])[1] || '';
  const inLevel = () => / level=true/.test(' ' + boot());
  function menuOpen() {
    // PadScreens reports the screen every frame; boot-state (4 a second) covers the first moments.
    return fresh() && pad.screen >= 0 ? pad.screen !== 0 : screenName() !== 'null' || !inLevel();
  }
  const container = () => (fresh() && pad.screen >= 0 ? pad.screen === 2 : /inventory/i.test(screenName()));
  const canvasBox = () => {
    const c = sdl() && sdl().canvas;
    return c ? c.getBoundingClientRect() : { left: 0, top: 0, width: innerWidth, height: innerHeight };
  };

  // ---------------------------------------------------------------- held input
  const held = new Map();                     // action -> release function
  function hold(name, down, up) { if (!held.has(name)) { held.set(name, up); down(); } }
  function drop(name) { const up = held.get(name); if (up) { held.delete(name); up(); } }
  const holdKey = (name, code) => hold(name, () => key(code, true), () => key(code, false));
  const holdMouse = (name, b) => hold(name, () => button(b, true), () => button(b, false));
  function releaseAll() {
    for (const name of [...held.keys()]) drop(name);
    stopMoving();
    sprint = false;
  }
  let moving = false, sprint = false, sneakLock = false;
  function stopMoving() {
    if (!moving) return;
    moving = false;
    move.stick = false; move.moveX = move.moveY = 0;
    const s = sdl(); if (s && s.injectMove) s.injectMove(0, 0);
  }

  // ---------------------------------------------------------------- sticks
  /** Radial dead zone, then the rest of the travel as 0..1. */
  function stick(x, y, dead) {
    const len = Math.hypot(x, y);
    if (len <= dead) return [0, 0, 0];
    const v = Math.min(1, (len - dead) / (0.95 - dead));
    return [x / len, y / len, v];
  }

  function cycleSlot(d) {
    const s = sdl();
    if (s) s.injectWheel(0, -d);                     // the wheel moves from whatever slot is selected now
  }

  function world(p, now, dt, down, pressed, released) {
    const [mx, my, mv] = stick(p.lx, p.ly, 0.16);
    if (mv > 0) {
      const speed = Math.min(1, 0.25 + 0.75 * mv / 0.85);
      moving = true;
      move.aim = false;
      move.stick = true; move.moveX = mx * speed; move.moveY = -my * speed;
      const s = sdl(); if (s && s.injectMove) s.injectMove(mx * Math.max(mv, 0.4), -my * Math.max(mv, 0.4));
    } else {
      stopMoving();
      if (sprint) { sprint = false; drop('sprint'); }
    }
    const [lx, ly, lv] = stick(p.rx, p.ry, 0.12);
    if (lv > 0) {
      // slow near the middle for aiming, up to 220 degrees a second at the default speed; one mouse
      // pixel turns 0.15 degrees at Minecraft's default sensitivity
      const rate = Math.pow(lv, 1.9) * 220 * (set.speed / 5) * dt / 0.15;
      const s = sdl();
      if (s) s.injectMouse(lx * rate, ly * rate * 0.7 * (set.invert ? -1 : 1));
    }
    const b = set.binds;
    if (down(b.jump)) holdKey('jump', 'Space'); else drop('jump');
    if (pressed(b.sneakLock)) sneakLock = !sneakLock;
    if (down(b.sneak) || sneakLock) holdKey('sneak', 'ShiftLeft'); else drop('sneak');
    if (down(b.attack)) holdMouse('attack', 0); else drop('attack');
    if (down(b.use)) holdMouse('use', 2); else drop('use');
    if (pressed(b.sprint)) { sprint = true; holdKey('sprint', 'ControlLeft'); }
    if (pressed(b.inventory) || pressed(17)) tapKey('KeyE');
    if (pressed(b.offhand)) tapKey('KeyF');
    if (pressed(b.prev)) cycleSlot(-1);
    if (pressed(b.next)) cycleSlot(1);
    if (pressed(b.view)) tapKey('F5');
    if (pressed(b.pick)) { button(1, true); setTimeout(() => button(1, false), 60); }
    if (pressed(b.chat)) tapKey('KeyT');
    if (pressed(b.pause)) tapKey('Escape');
    if (pressed(b.controls)) openCard();
    if (pressed(b.drop)) dropAt = now;
    if (dropAt && now - dropAt > 600) {       // held: the whole stack
      dropAt = 0;
      key('ControlLeft', true); key('KeyQ', true);
      setTimeout(() => { key('KeyQ', false); if (!sprint) key('ControlLeft', false); }, 60);
    } else if (dropAt && released(b.drop)) { dropAt = 0; tapKey('KeyQ'); }
  }
  let dropAt = 0;

  // ---------------------------------------------------------------- menus
  const cur = { x: 0, y: 0, vx: 0 };
  function placeCursor(x, y) {
    const r = canvasBox();
    cur.x = Math.max(0, Math.min(r.width - 1, x));
    cur.y = Math.max(0, Math.min(r.height - 1, y));
    cursorEl.style.transform = 'translate(' + (r.left + cur.x).toFixed(1) + 'px,' + (r.top + cur.y).toFixed(1) + 'px)';
    const s = sdl(); if (s) s.injectMouse(0, 0, cur.x, cur.y);
  }
  /** Buttons and slots of the screen in canvas pixels: { x, y, w, h, text }. */
  function targets() {
    const t = fresh() && pad.targets;
    if (!t || !t.length) return [];
    const r = canvasBox(), kx = r.width / t[0], ky = r.height / t[1], out = [];
    for (let i = 2; i + 4 < t.length; i += 5) {
      const o = { x: t[i] * kx, y: t[i + 1] * ky, w: t[i + 2] * kx, h: t[i + 3] * ky, text: t[i + 4] === 1 };
      if (o.x + o.w > 0 && o.y + o.h > 0 && o.x < r.width && o.y < r.height) out.push(o);
    }
    return out;
  }
  const hit = (o) => cur.x >= o.x && cur.x < o.x + o.w && cur.y >= o.y && cur.y < o.y + o.h;
  /** The next target in a direction: nearest first, with things off to the side counting as further. */
  function jump(dx, dy) {
    const list = targets();
    let best = null, score = Infinity;
    const here = list.find(hit);
    const cx = here ? here.x + here.w / 2 : cur.x, cy = here ? here.y + here.h / 2 : cur.y;
    for (const o of list) {
      if (o === here) continue;
      const ox = o.x + o.w / 2, oy = o.y + o.h / 2;
      const ahead = (ox - cx) * dx + (oy - cy) * dy;
      if (ahead < 3) continue;
      const side = dx ? Math.max(0, Math.abs(oy - cy) - (here ? 0 : o.h / 2)) : Math.max(0, Math.abs(ox - cx) - (o.w - (here ? here.w : 0)) / 2);
      const s = ahead + side * 2.5;
      if (s < score) { score = s; best = o; }
    }
    if (best) placeCursor(best.x + best.w / 2, best.y + best.h / 2);
    else if (!list.length) tapKey(dx ? (dx > 0 ? 'ArrowRight' : 'ArrowLeft') : (dy > 0 ? 'ArrowDown' : 'ArrowUp'));
  }
  let repeatAt = 0, wheel = 0;
  /** Runs fn on a press and again while the d-pad is held. */
  function dpad(now, down, pressed, fn) {
    const dirs = [[12, 0, -1], [13, 0, 1], [14, -1, 0], [15, 1, 0]];
    for (const [i, x, y] of dirs) if (pressed(i)) { repeatAt = now + 380; fn(x, y); return; }
    if (now > repeatAt) for (const [i, x, y] of dirs) if (down(i)) { repeatAt = now + 110; fn(x, y); return; }
  }
  function menu(p, now, dt, down, pressed) {
    const r = canvasBox();
    const [x, y, v] = stick(p.lx, p.ly, 0.16);
    if (v > 0) {
      // fast across the screen, slower over something you may be aiming at
      const over = targets().some(hit) ? 0.62 : 1;
      const rate = (0.15 + Math.pow(v, 1.7)) * Math.max(r.width, 480) * 0.85 * over * dt;
      placeCursor(cur.x + x * rate, cur.y + y * rate);
    }
    dpad(now, down, pressed, jump);
    const [, sy, sv] = stick(p.rx, p.ry, 0.25);
    if (sv > 0) {
      wheel += -sy * sv * 14 * dt;
      const n = Math.trunc(wheel);
      if (n) { wheel -= n; const s = sdl(); if (s) s.injectWheel(0, n); }
    }
    if (down(0)) holdMouse('click', 0); else drop('click');
    if (pressed(0)) {
      const o = targets().find(hit);
      if (o && o.text) setTimeout(openKeys, 120);
    }
    if (down(2)) holdMouse('click2', 2); else drop('click2');
    if (pressed(3)) {
      if (container()) {                      // move the stack across, a shift-click
        key('ShiftLeft', true);
        setTimeout(() => button(0, true), 40);
        setTimeout(() => button(0, false), 100);
        setTimeout(() => key('ShiftLeft', false), 180);
      } else if (sdl() && sdl().textInput) openKeys();
    }
    if (pressed(4) || pressed(5)) {           // the tabs of screens that have them
      const back = pressed(4);
      key('ControlLeft', true); if (back) key('ShiftLeft', true);
      tapKey('Tab', 50);
      setTimeout(() => { key('ControlLeft', false); if (back) key('ShiftLeft', false); }, 90);
    }
    if (pressed(1) || (pressed(9) && inLevel()) || (pressed(17) && container())) tapKey('Escape');
    if (pressed(8)) openCard();
  }

  // ---------------------------------------------------------------- on-screen keyboard
  const ROWS = [['1234567890', '!@#$%^&*()'], ['qwertyuiop', '~[]{}<>|\\='], ["asdfghjkl'", '+-_:;"?.,/'], ['zxcvbnm,./', "`'      /."]];
  const kb = { on: false, r: 1, c: 0, shift: false, sym: false };
  const wide = [['shift', 'Shift'], ['sym', '#+='], ['space', 'Space'], ['del', 'Delete'], ['enter', 'Enter']];
  const kbRow = (r) => (r === 4 ? wide.map((w) => w[1]) : [...ROWS[r][kb.sym ? 1 : 0]].map((c) => (kb.shift ? c.toUpperCase() : c)));
  function drawKeys() {
    keysEl.innerHTML = [0, 1, 2, 3, 4].map((r) => '<div>' + kbRow(r).map((c, i) => '<b class="' + (r === kb.r && i === kb.c ? 'at' : '') + '">'
      + (c === '<' ? '&lt;' : c === '&' ? '&amp;' : c === ' ' ? '&nbsp;' : c) + '</b>').join('') + '</div>').join('');
  }
  function openKeys() {
    if (kb.on || !pad.active || !(sdl() && sdl().textInput)) return;
    kb.on = true; kb.sym = false; kb.shift = false; kb.r = 1; kb.c = 0;
    drawKeys(); keysEl.classList.add('on');
  }
  function closeKeys() { kb.on = false; keysEl.classList.remove('on'); }
  function keyboard(now, down, pressed) {
    if (!(sdl() && sdl().textInput) || !menuOpen()) { closeKeys(); return; }
    dpad(now, down, pressed, (x, y) => {
      const from = kbRow(kb.r).length;
      kb.r = (kb.r + y + 5) % 5;
      const n = kbRow(kb.r).length;
      if (y && n !== from) kb.c = Math.min(n - 1, Math.floor((kb.c + 0.5) * n / from));
      kb.c = (kb.c + x + n) % n;
      drawKeys();
    });
    const send = (t) => sdl().injectText(t);
    const enter = () => { closeKeys(); tapKey('Enter'); };
    if (pressed(0)) {
      if (kb.r < 4) { send(kbRow(kb.r)[kb.c]); if (kb.shift) { kb.shift = false; drawKeys(); } }
      else {
        const w = wide[kb.c][0];
        if (w === 'space') send(' ');
        else if (w === 'del') tapKey('Backspace', 30);
        else if (w === 'enter') enter();
        else { kb[w] = !kb[w]; drawKeys(); }
      }
    }
    if (pressed(2)) tapKey('Backspace', 30);
    if (pressed(3)) send(' ');
    if (pressed(10)) { kb.shift = !kb.shift; drawKeys(); }
    if (pressed(9)) enter();
    if (pressed(1)) { closeKeys(); if (/ChatScreen$/.test(screenName())) tapKey('Escape'); }
  }

  // ---------------------------------------------------------------- the controls card
  const card = { on: false, at: 0, listen: '', paused: false };
  const rows = () => [['speed', 'Look speed', set.speed + ' / 10'], ['invert', 'Invert look', set.invert ? 'On' : 'Off'],
    ...ACTIONS.map(([id, label]) => [id, label, cap(set.binds[id])]), ['reset', 'Reset all', ''], ['close', 'Done', '']];
  function drawCard() {
    cardEl.innerHTML = '<div><h2>' + info.name + '</h2><ul>' + rows().map((r, i) => '<li data-i="' + i + '" class="' + (i === card.at ? 'at' : '') + '"><span>' + r[1]
      + '</span><span>' + (card.listen === r[0] ? 'Press a button' : r[2]) + '</span></li>').join('') + '</ul><p>'
      + (card.listen ? 'Press the button to use.' : 'Left stick moves, right stick looks. Pick a row to change its button.') + '</p></div>';
    const at = cardEl.querySelector('.at');
    if (at && at.scrollIntoView) at.scrollIntoView({ block: 'nearest' });
  }
  function openCard() {
    releaseAll();
    card.paused = inLevel() && !menuOpen();   // stop the world behind the card
    if (card.paused) tapKey('Escape');
    card.on = true; card.at = 0; card.listen = '';
    drawCard(); cardEl.classList.add('on');
  }
  function closeCard() {
    card.on = false; card.listen = '';
    cardEl.classList.remove('on');
    save();
    if (card.paused && menuOpen()) tapKey('Escape');
    card.paused = false;
  }
  function choose(id, d) {
    if (id === 'speed') set.speed = Math.min(10, Math.max(1, set.speed + (d || 1)));
    else if (id === 'invert') set.invert = !set.invert;
    else if (d) return;
    else if (id === 'reset') set = defaults();
    else if (id === 'close') { closeCard(); return; }
    else card.listen = id;
    drawCard();
  }
  function cardInput(p, now, down, pressed) {
    if (card.listen) {
      const i = p.b.findIndex((v, k) => pressed(k));
      if (i < 0) return;
      // the action that had this button gets the old one, so nothing is left without a button
      const other = ACTIONS.find((a) => set.binds[a[0]] === i);
      if (other) set.binds[other[0]] = set.binds[card.listen];
      set.binds[card.listen] = i;
      card.listen = '';
      drawCard();
      return;
    }
    const list = rows();
    dpad(now, down, pressed, (x, y) => {
      const id = list[card.at][0];
      if (x && id === 'speed') { choose(id, x); return; }
      card.at = Math.max(0, Math.min(list.length - 1, card.at + x + y * 2));
      drawCard();
    });
    if (pressed(0)) choose(list[card.at][0], 0);
    else if (pressed(1) || pressed(8) || pressed(9)) closeCard();
  }
  cardEl.addEventListener('pointerdown', (e) => {
    e.stopPropagation(); e.preventDefault();
    const li = e.target.closest('li');
    if (li) { card.at = +li.dataset.i; choose(rows()[card.at][0], 0); } else if (e.target === cardEl) closeCard();
  });

  // ---------------------------------------------------------------- who is in charge
  function takeOver(on) {
    if (pad.active === on) return;
    pad.active = on;
    document.body.classList.toggle('pad-on', on);
    if (window.__mcTouch && window.__mcTouch.controller) window.__mcTouch.controller(on);
    if (on) { move.aim = false; move.tapMode = false; } else { releaseAll(); sneakLock = false; closeKeys(); }
    if (!on) { cursorEl.classList.remove('on'); hintsEl.classList.remove('on'); wasMenu = null; }
  }
  document.addEventListener('pointerdown', (e) => { if (e.isTrusted && !card.on) takeOver(false); }, true);
  let mouseMoved = 0;
  document.addEventListener('pointermove', (e) => {
    if (!e.isTrusted || e.pointerType !== 'mouse' || !pad.active) return;
    mouseMoved += Math.abs(e.movementX || 0) + Math.abs(e.movementY || 0);
    if (mouseMoved > 40) takeOver(false);     // a bumped desk is not a mouse in use
  }, true);
  addEventListener('keydown', (e) => { if (e.isTrusted && !card.on) takeOver(false); }, true);

  let hintsFor = '';
  function hints(open) {
    const kind = !open ? '' : kb.on ? 'keys' : container() ? 'container' : 'menu';
    if (kind + info.name === hintsFor) return;
    hintsFor = kind + info.name;
    const list = { keys: [[0, 'Type'], [2, 'Delete'], [3, 'Space'], [9, 'Enter'], [1, 'Close']],
      container: [[0, 'Take / place'], [2, 'Half / one'], [3, 'Quick move'], [1, 'Close']],
      menu: [[0, 'Select'], [1, 'Back'], [8, 'Controls']] }[kind] || [];
    hintsEl.innerHTML = list.map(([i, t]) => '<span>' + cap(i) + t + '</span>').join('');
    hintsEl.classList.toggle('on', !!list.length);
  }

  // ---------------------------------------------------------------- polling
  let index = -1, last = [], lastTime = 0, wasMenu = null, chatSeen = false;
  const stale = new Set();                    // buttons still down from another screen: ignored until let go
  const pressedAt = (v, was) => v > (was ? 0.2 : 0.35);      // triggers: a light pull counts, without chatter
  function current(pads) {
    // the controller used last; another one takes over with a button press
    for (const g of pads) if (g && g.connected && g.index !== index && g.buttons.some((b) => V(b) > 0.6)) return g;
    return [...pads].find((g) => g && g.connected && g.index === index) || null;
  }
  function select(g) {
    index = g.index;
    last = [];
    info = identify(g.id);
    pad.name = info.name;
    hintsFor = '';
    toast(info.name + ' connected &nbsp; ' + cap(set.binds.controls) + 'Controls');
  }
  function lost() {
    index = -1;
    const wasPlaying = pad.active && inLevel() && !menuOpen();
    if (card.on) closeCard();
    takeOver(false);
    if (wasPlaying) tapKey('Escape');         // the batteries died in the middle of a fight
    toast(info.name + ' disconnected');
  }
  function frame(now) {
    requestAnimationFrame(frame);
    const dt = Math.min(0.1, Math.max(0, (now - lastTime) / 1000));
    lastTime = now;
    let pads;
    try { pads = navigator.getGamepads() || []; } catch (e) { return; }   // blocked by the page around this one
    const g = current(pads);
    if (!g) { if (index >= 0) lost(); return; }
    if (g.index !== index) select(g);
    if (!document.hasFocus() && document.hidden) return;
    const p = read(g);
    const isDown = p.b.map((v, i) => pressedAt(v, last[i]));
    const was = last;
    last = isDown;
    for (const i of stale) if (!isDown[i]) stale.delete(i);
    const down = (i) => !!isDown[i] && !stale.has(i), pressed = (i) => down(i) && !was[i], released = (i) => !isDown[i] && !!was[i];
    if (!pad.active) {
      if (!isDown.some((d, i) => d && !was[i]) && Math.hypot(p.lx, p.ly) < 0.5 && Math.hypot(p.rx, p.ry) < 0.5) return;
      mouseMoved = 0;
      takeOver(true);
    }
    if (!(sdl() && sdl().canvas)) return;
    if (card.on) { cursorEl.classList.remove('on'); hints(false); cardInput(p, now, down, pressed); return; }
    const open = menuOpen();
    if (open !== wasMenu) {
      wasMenu = open;
      releaseAll();
      if (open) { sneakLock = false; const r = canvasBox(); placeCursor(r.width / 2, r.height / 2); }
      else closeKeys();
      cursorEl.classList.toggle('on', open);
      isDown.forEach((d, i) => { if (d) stale.add(i); });
      return;
    }
    cursorEl.classList.toggle('on', open && !kb.on);
    const chat = open && /ChatScreen$/.test(screenName());
    if (chat && !chatSeen) openKeys();
    chatSeen = chat && (chatSeen || kb.on);
    hints(open);
    if (kb.on) keyboard(now, down, pressed);
    else if (open) menu(p, now, dt, down, pressed);
    else world(p, now, dt, down, pressed, released);
  }
  requestAnimationFrame(frame);
  Object.assign(pad, { identify, get settings() { return set; }, get cursor() { return cur; } });
})();
