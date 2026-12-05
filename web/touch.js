// Bedrock touch controls for the real Java client page (play.html).
//
// Java Edition itself is unchanged: the TitleScreen, menus and inventory are
// tapped directly (a tap reaches the canvas as a mouse click, a vertical drag on
// a menu scrolls it, a keyboard button opens the phone keyboard for text
// fields). In a world with no screen open, Bedrock's touch controls appear in
// one of Bedrock's three control modes, measured from Bedrock screenshots in
// units of the screen's short side, with Bedrock's own textures
// (Mojang/bedrock-samples: textures/gui/controls, textures/ui):
//
//   joystick   Joystick & tap to interact: square stick; sprint beside the
//              jump / sneak column. Bedrock's default.
//   dpad       D-Pad & tap to interact: D-pad with sneak in the middle
//              (diagonals while walking forward, double-tap forward to
//              sprint) and jump.
//   crosshair  Joystick & aim crosshair: stick, jump / sneak / interact column,
//              attack and sprint.
//
// The top bar holds perspective, chat and the menu (hold it to change mode).
// In the tap modes a ring follows the finger like Bedrock's.
// Like Bedrock, buttons change with what the player is doing (Java publishes the
// player's state, window.__mcEye.flags): jump/sneak become fly up/down while
// flying and swim up/down in water, sneak becomes dismount while riding, the
// shield button only shows with a shield, and sprint lights up while sprinting.
// Dragging anywhere else turns the camera; a short tap there uses or places,
// holding mines. Everything goes through the SDL shim (window.__mcSDL), so Java
// sees exactly the keys and mouse buttons a keyboard and mouse would send.
// Textures: Mojang/bedrock-samples resource_pack/textures/gui/controls and ui.
'use strict';
(function () {
  const params = new URLSearchParams(location.search);
  const forced = params.get('touch');
  const TOUCH = forced === '1' || (forced !== '0' && (('ontouchstart' in window)
    || (navigator.maxTouchPoints || 0) > 0 || matchMedia('(pointer: coarse)').matches));
  if (!TOUCH) return;

  const ART = 'ui/touch/';
  const LOOK_SCALE = 2.4;     // mouse units per CSS px of drag (0.15 degrees each at default sensitivity)
  const TAP_MS = 250, TAP_SLOP = 10, HOLD_MS = 300;
  const F = { FLYING: 1, MAYFLY: 2, WATER: 4, UNDERWATER: 8, RIDING: 16, SPRINTING: 32, CROUCH: 64, SHIELD: 128, OFFHAND: 256 };
  const sdl = () => window.__mcSDL;
  const key = (code, down) => { const s = sdl(); if (s && s.injectKey) s.injectKey(code, down); };
  const tapKey = (code) => { key(code, true); setTimeout(() => key(code, false), 60); };
  const button = (b, down) => { const s = sdl(); if (s && s.injectButton) s.injectButton(b, down); };
  const bootState = () => String((window.__mc && window.__mc['boot-state']) || '');
  const screenName = (b) => { const m = /(?:^| )screen=(\S+)/.exec(b); return m ? m[1] : ''; };

  // Control mode, as in Bedrock's Settings > Touch > Control Mode:
  //   joystick   "Joystick & tap to interact" (Bedrock's default)
  //   dpad       "D-Pad & tap to interact"
  //   crosshair  "Joystick & aim crosshair" (attack and interact buttons)
  // ?touchLayout= picks one and remembers it; holding the menu button cycles through them.
  const MODES = { joystick: 'Joystick & tap to interact', dpad: 'D-Pad & tap to interact', crosshair: 'Joystick & aim crosshair' };
  let scheme = params.get('touchLayout') || '';
  try {
    if (MODES[scheme]) localStorage.setItem('mw_touch_layout', scheme);
    else scheme = localStorage.getItem('mw_touch_layout') || 'joystick';
  } catch (e) { /* private mode */ }
  if (!MODES[scheme]) scheme = 'joystick';

  // Geometry is measured from Bedrock screenshots of each mode and expressed in --u, 1% of the
  // screen's short side, so every control keeps Bedrock's size and place on any phone. Bedrock
  // draws the movement controls see-through over the world; the top bar is solid.
  const css = `
  #mt { position: fixed; inset: 0; z-index: 40; touch-action: none; user-select: none; -webkit-user-select: none;
    -webkit-touch-callout: none; display: none; --u: 3.9px; }
  #mt.on { display: block; }
  #mt .scheme { display: none; }
  #mt[data-scheme="dpad"] .scheme.dpad, #mt[data-scheme="joystick"] .scheme.joystick,
  #mt[data-scheme="crosshair"] .scheme.crosshair { display: block; }
  #mt .b { position: absolute; touch-action: none; opacity: .5; }
  #mt .b.pressed { opacity: .8; }
  #mt .b[hidden] { display: none; }
  #mt .b > img.art { position: absolute; inset: 0; width: 100%; height: 100%; display: block;
    image-rendering: pixelated; pointer-events: none; -webkit-user-drag: none; }
  #mt .b.faded { opacity: .28; }
  #mt .b.faded.lit { opacity: .7; }
  /* the stick: Bedrock's joystick_frame / joystick_knob, knob half the frame */
  #mt-stick { position: absolute; display: none; touch-action: none; opacity: .4; }
  #mt[data-scheme="joystick"] #mt-stick { display: block; left: calc(var(--u) * 6.1); bottom: calc(var(--u) * 13.9);
    width: calc(var(--u) * 23.1); height: calc(var(--u) * 23.1); }
  #mt[data-scheme="crosshair"] #mt-stick { display: block; left: calc(var(--u) * 9); bottom: calc(var(--u) * 8);
    width: calc(var(--u) * 34); height: calc(var(--u) * 34); }
  #mt-stick > img { position: absolute; image-rendering: pixelated; pointer-events: none; -webkit-user-drag: none; }
  #mt-stick > img.frame { inset: 0; width: 100%; height: 100%; }
  #mt-stick > img.knob { left: 25%; top: 25%; width: 50%; height: 50%; will-change: transform; }
  #mt-dpad { position: absolute; left: calc(var(--u) * 1.3); bottom: calc(var(--u) * 7.4);
    width: calc(var(--u) * 43.6); height: calc(var(--u) * 43.6); }
  #mt-dpad .diag { display: none; }
  #mt-dpad.fwd .diag { display: block; }
  /* the top bar: three solid Bedrock buttons at the top center */
  #mt-top { position: absolute; top: 0; left: 50%; transform: translateX(-50%); display: flex; gap: calc(var(--u) * .35); }
  #mt-top .t { position: relative; width: calc(var(--u) * 6.7); height: calc(var(--u) * 6.7); box-sizing: border-box;
    background: #a1a5ae; border: max(1.5px, calc(var(--u) * .4)) solid #1c2333; border-radius: calc(var(--u) * .5);
    box-shadow: inset 0 calc(var(--u) * -.7) 0 #6c717d; display: grid; place-items: center; touch-action: none; }
  #mt-top .t.pressed { background: #8c909a; box-shadow: inset 0 calc(var(--u) * .5) 0 #6c717d; }
  #mt-top .t > img { width: 66%; height: 66%; object-fit: contain; image-rendering: pixelated; pointer-events: none;
    margin-top: calc(var(--u) * -.4); filter: brightness(0) saturate(100%) invert(12%) sepia(30%) saturate(900%) hue-rotate(190deg); }
  /* comment.png is a white bubble with a dark outline: multiply keeps the outline and lets the gray through */
  #mt-top .t > img.keep { filter: none; mix-blend-mode: multiply; }
  /* Bedrock's touch ring where the finger is in the tap-to-interact modes */
  #mt-ring { position: absolute; display: none; width: calc(var(--u) * 22); height: calc(var(--u) * 22); margin: calc(var(--u) * -11) 0 0 calc(var(--u) * -11);
    border: 2px solid rgba(255,255,255,.85); border-radius: 50%; box-sizing: border-box; pointer-events: none; }
  #mt-ring.on { display: block; }
  #mt-ring::after { content: ''; position: absolute; left: 50%; top: 50%; width: 0; height: 0; border-radius: 50%;
    background: rgba(255,255,255,.9); transform: translate(-50%, -50%); transition: width .3s linear, height .3s linear; }
  #mt-ring.hold::after { width: 42%; height: 42%; }
  #mt-toast { position: absolute; left: 50%; top: calc(var(--u) * 11); transform: translateX(-50%); display: none;
    font: 400 calc(var(--u) * 3.6)/1 'Minecraft', monospace; color: #fff; text-shadow: 2px 2px 0 #3f3f3f;
    background: rgba(0,0,0,.6); padding: calc(var(--u) * 1.4) calc(var(--u) * 2); white-space: nowrap; pointer-events: none; }
  #mt-toast.on { display: block; }
  #mt-kbd { position: fixed; z-index: 41; top: max(8px, env(safe-area-inset-top)); left: max(10px, env(safe-area-inset-left));
    width: 54px; height: 44px; display: none; place-items: center; background: rgba(0,0,0,.6); border: 2px solid #000;
    box-shadow: inset 0 0 0 1px rgba(255,255,255,.25); touch-action: manipulation; }
  #mt-kbd.on { display: grid; }
  #mt-kbd img { width: 34px; height: auto; image-rendering: pixelated; pointer-events: none; }
  #mt-text { position: fixed; left: -1000px; top: 0; width: 10px; height: 10px; opacity: 0; font-size: 16px; }
  `;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  // Every button face is a Bedrock texture (name.png / name_pressed.png, 22x22).
  const art = (name) => '<img class="art" src="' + ART + name + '.png" data-idle="' + ART + name + '.png" data-pressed="'
    + ART + name + '_pressed.png" alt="" draggable="false">';
  const box = (g) => 'style="width:calc(var(--u)*' + g.s + ');height:calc(var(--u)*' + g.s + ');'
    + 'right:calc(var(--u)*' + g.r + ');bottom:calc(var(--u)*' + g.b + ')"';
  const btn = (attrs, g, inner, label) => {
    const extra = /class="([^"]*)"/.exec(attrs);
    return '<div class="b' + (extra ? ' ' + extra[1] : '') + '" ' + attrs.replace(/\s*class="[^"]*"/, '') + ' aria-label="'
      + label + '" ' + box(g) + '>' + inner + '</div>';
  };
  const dp = (col, row) => 'style="left:calc(var(--u)*' + (col * 14.6) + ');top:calc(var(--u)*' + (row * 14.6)
    + ');width:calc(var(--u)*13.8);height:calc(var(--u)*13.8)"';
  const top = (attrs, icon, label, cls) => '<div class="t" ' + attrs + ' aria-label="' + label + '"><img' + (cls ? ' class="' + cls + '"' : '') + ' src="' + ART + icon + '" alt="" draggable="false"></div>';

  const root = document.createElement('div');
  root.id = 'mt';
  root.dataset.scheme = scheme;
  root.innerHTML =
    '<div id="mt-stick" aria-label="Move"><img class="frame" src="' + ART + 'joystick_frame.png" alt="" draggable="false">' +
    '<img class="knob" src="' + ART + 'joystick_knob.png" alt="" draggable="false"></div>' +
    // ---- Joystick & tap to interact: sprint beside the jump / sneak column
    '<div class="scheme joystick">' +
    btn('data-role="jump" data-keys="Space"', { s: 9.3, r: 5, b: 45.9 }, art('jump'), 'Jump') +
    btn('data-role="sneak" data-toggle="ShiftLeft"', { s: 9.3, r: 5, b: 31.5 }, art('sneak'), 'Sneak') +
    btn('data-role="sprint" data-toggle="ControlLeft"', { s: 9.3, r: 19.1, b: 38.3 }, art('sprint'), 'Sprint') +
    '</div>' +
    // ---- D-Pad & tap to interact: the D-pad (sneak in the middle) and jump
    '<div id="mt-dpad" class="scheme dpad">' +
    '  <div class="b diag" data-keys="KeyW,KeyA" ' + dp(0, 0) + '>' + art('up_left') + '</div>' +
    '  <div class="b" data-keys="KeyW" data-fwd="1" ' + dp(1, 0) + '>' + art('up') + '</div>' +
    '  <div class="b diag" data-keys="KeyW,KeyD" ' + dp(2, 0) + '>' + art('up_right') + '</div>' +
    '  <div class="b" data-keys="KeyA" ' + dp(0, 1) + '>' + art('left') + '</div>' +
    '  <div class="b" data-role="sneak-dpad" data-toggle="ShiftLeft" ' + dp(1, 1) + '>' + art('sneak_dpad') + '</div>' +
    '  <div class="b" data-keys="KeyD" ' + dp(2, 1) + '>' + art('right') + '</div>' +
    '  <div class="b" data-keys="KeyS" ' + dp(1, 2) + '>' + art('down') + '</div>' +
    '</div>' +
    '<div class="scheme dpad">' +
    btn('data-role="jump" data-keys="Space"', { s: 13.8, r: 6.6, b: 22 }, art('jump'), 'Jump') +
    '</div>' +
    // ---- Joystick & aim crosshair: attack and interact act on the crosshair
    '<div class="scheme crosshair">' +
    btn('data-role="jump" data-keys="Space"', { s: 12, r: 5.8, b: 62.3 }, art('jump'), 'Jump') +
    btn('data-role="sneak" data-toggle="ShiftLeft"', { s: 12, r: 5.8, b: 44.2 }, art('sneak'), 'Sneak') +
    btn('data-mouse="2"', { s: 12, r: 5.8, b: 26 }, art('interact'), 'Interact') +
    btn('data-mouse="0"', { s: 12, r: 24, b: 35 }, art('attack'), 'Attack') +
    btn('data-role="sprint" data-toggle="ControlLeft" class="faded"', { s: 12, r: 24, b: 53.3 }, art('sprint'), 'Sprint') +
    '</div>' +
    // ---- top bar (Bedrock: emote, chat, menu). Java has no emotes, so the first button
    // switches the camera perspective (F5); holding the menu button changes the control mode.
    '<div id="mt-top">' +
    top('data-tap="F5"', 'dr_body.png', 'Perspective') +
    top('data-tap="KeyT"', 'chat_bubble.png', 'Chat', 'keep') +
    top('id="mt-pause"', 'menu_threebars.png', 'Menu') +
    '</div>' +
    '<div id="mt-ring"></div><div id="mt-toast" role="status"></div>';
  const kbd = document.createElement('div');
  kbd.id = 'mt-kbd';
  kbd.setAttribute('aria-label', 'Keyboard');
  kbd.innerHTML = '<img src="' + ART + 'chat_keyboard.png" alt="">';
  const text = document.createElement('input');
  text.id = 'mt-text';
  text.type = 'text';
  text.autocapitalize = 'off';
  text.autocomplete = 'off';
  text.spellcheck = false;
  text.setAttribute('autocorrect', 'off');
  text.setAttribute('enterkeyhint', 'done');

  function mount() {
    document.body.appendChild(root);
    document.body.appendChild(kbd);
    document.body.appendChild(text);
    layout();
  }

  // ---------------------------------------------------------------- layout
  // The hotbar is where Java draws it: 182x22 GUI pixels at the bottom center at the
  // automatic GUI scale; tapping a slot selects it as in Bedrock.
  let hotbar = { x: 0, y: 0, w: 0, h: 0, slot: 0 };
  function guiScale(fw, fh) {
    let s = 1;
    while (s < 8 && fw / (s + 1) >= 320 && fh / (s + 1) >= 240) s++;
    return s;
  }
  function layout() {
    const short = Math.min(innerWidth, innerHeight);
    root.style.setProperty('--u', (short / 100).toFixed(2) + 'px');
    const canvas = sdl() && sdl().canvas;
    const cw = canvas && canvas.clientWidth ? canvas.clientWidth : innerWidth;
    const ch = canvas && canvas.clientHeight ? canvas.clientHeight : innerHeight;
    const fw = canvas && canvas.width ? canvas.width : cw, fh = canvas && canvas.height ? canvas.height : ch;
    const s = guiScale(fw, fh) * (cw / fw);       // CSS px per GUI px
    hotbar = { w: 182 * s, h: 22 * s, slot: 20 * s, x: (cw - 182 * s) / 2, y: ch - 22 * s };
  }
  addEventListener('resize', () => setTimeout(layout, 50));
  addEventListener('orientationchange', () => setTimeout(layout, 300));

  // ---------------------------------------------------------------- player state
  // Bedrock swaps buttons with the situation; Java tells the page what the player is doing.
  let flags = 0;
  function setArt(el, name) {
    const im = el.querySelector('img.art');
    if (!im || im.dataset.name === name) return;
    im.dataset.name = name;
    im.dataset.idle = ART + name + '.png';
    im.dataset.pressed = ART + name + '_pressed.png';
    im.src = el.classList.contains('pressed') ? im.dataset.pressed : im.dataset.idle;
  }
  // A sneak button holds Shift while flying or swimming (descend), taps it while riding
  // (dismount), and toggles crouching on foot.
  function setSneakMode(el, mode) {
    if (el.dataset.mode === mode) return;
    if (el.dataset.toggle && el.classList.contains('pressed')) { key(el.dataset.toggle, false); setPressed(el, false); }
    el.dataset.mode = mode;
    delete el.dataset.toggle; delete el.dataset.keys; delete el.dataset.tap;
    if (mode === 'toggle') el.dataset.toggle = 'ShiftLeft';
    else if (mode === 'tap') el.dataset.tap = 'ShiftLeft';
    else el.dataset.keys = 'ShiftLeft';
  }
  function applyState(f) {
    flags = f;
    const flying = !!(f & F.FLYING), water = !!(f & F.WATER) && !flying, riding = !!(f & F.RIDING);
    root.querySelectorAll('[data-role="jump"]').forEach((el) =>
      setArt(el, flying ? 'flyingascend' : water ? 'waterascend' : 'jump'));
    root.querySelectorAll('[data-role="sneak"]').forEach((el) => {
      setArt(el, riding ? 'dismount' : flying ? 'flyingdescend' : water ? 'waterdescend' : 'sneak');
      setSneakMode(el, riding ? 'tap' : flying || water ? 'hold' : 'toggle');
    });
    root.querySelectorAll('[data-role="sneak-dpad"]').forEach((el) => {
      setArt(el, riding ? 'dismount' : flying ? 'flyingdescend' : water ? 'waterdescend' : 'sneak_dpad');
      setSneakMode(el, riding ? 'tap' : flying || water ? 'hold' : 'toggle');
    });
    root.querySelectorAll('[data-role="shield"]').forEach((el) => { el.hidden = !(f & F.SHIELD); });
    root.querySelectorAll('[data-role="sprint"]').forEach((el) =>
      el.classList.toggle('lit', !!(f & F.SPRINTING) || el.classList.contains('pressed')));
  }

  // ---------------------------------------------------------------- visibility
  // Controls only in a world with no screen open, so taps on menus, the pause
  // screen and the inventory reach Java as clicks.
  let inWorld = false;
  function sync() {
    const b = bootState();
    const world = screenName(b) === 'null' && b.indexOf('level=true') >= 0;
    if (world !== inWorld) {
      inWorld = world;
      root.classList.toggle('on', world);
      if (!world) releaseAll();
      else layout();
    }
    const eye = window.__mcEye;
    const f = eye && typeof eye.flags === 'number' && performance.now() - eye.t < 2000 ? eye.flags : 0;
    if (f !== flags || !root.dataset.applied) { root.dataset.applied = '1'; applyState(f); }
    const typing = !!(sdl() && sdl().textInput);
    kbd.classList.toggle('on', !world && typing);
    if (!typing && document.activeElement === text) text.blur();
  }
  setInterval(sync, 150);

  // ---------------------------------------------------------------- buttons
  const held = new Map();   // pointerId -> { el, keys, mouse }
  let lastForward = 0;
  function setPressed(el, on) {
    el.classList.toggle('pressed', on);
    const im = el.querySelector('img.art[data-pressed]');
    if (im) im.src = on ? im.dataset.pressed : im.dataset.idle;
    if (el.dataset.role === 'sprint') el.classList.toggle('lit', on || !!(flags & F.SPRINTING));
  }
  function setScheme(next) {
    releaseAll();
    scheme = next;
    root.dataset.scheme = next;
    try { localStorage.setItem('mw_touch_layout', next); } catch (e) { /* private mode */ }
  }
  function press(el, id) {
    if (el.id === 'mt-pause') {
      // Holding the menu button cycles the control mode; a tap pauses.
      setPressed(el, true);
      held.set(id, { el, keys: [], mouse: -1, at: performance.now(), pause: true });
      return;
    }
    if (el.dataset.toggle) {
      const on = !el.classList.contains('pressed');
      setPressed(el, on);
      key(el.dataset.toggle, on);
      return;
    }
    if (el.dataset.tap) { setPressed(el, true); tapKey(el.dataset.tap); setTimeout(() => setPressed(el, false), 120); return; }
    const keys = el.dataset.keys ? el.dataset.keys.split(',') : [];
    if (el.dataset.fwd) {
      // Double-tap forward to sprint, as in Bedrock's D-pad scheme.
      const now = performance.now();
      if (now - lastForward < 320) keys.push('ControlLeft');
      lastForward = now;
    }
    const mouse = el.dataset.mouse != null ? Number(el.dataset.mouse) : -1;
    for (const k of keys) key(k, true);
    if (mouse >= 0) button(mouse, true);
    if (el.dataset.fwd) root.querySelector('#mt-dpad').classList.add('fwd');
    setPressed(el, true);
    held.set(id, { el, keys, mouse });
  }
  function release(id) {
    const h = held.get(id);
    if (!h) return;
    held.delete(id);
    if (h.pause) {
      setPressed(h.el, false);
      if (performance.now() - h.at > 650) {
        const order = Object.keys(MODES);
        setScheme(order[(order.indexOf(scheme) + 1) % order.length]);
        toast('Control Mode: ' + MODES[scheme]);
      }
      else tapKey('Escape');
      return;
    }
    for (const k of h.keys) key(k, false);
    if (h.mouse >= 0) button(h.mouse, false);
    setPressed(h.el, false);
    if (h.el.dataset.fwd || h.keys.indexOf('KeyW') >= 0) {
      const still = [...held.values()].some((v) => v.keys.indexOf('KeyW') >= 0);
      if (!still) root.querySelector('#mt-dpad').classList.remove('fwd');
    }
  }
  function releaseAll() {
    for (const id of [...held.keys()]) release(id);
    for (const id of [...looks.keys()]) endLook(id, true);
    stickEnd(null);
  }
  // Sliding a finger across the D-pad moves between directions like Bedrock.
  function slideTo(id, x, y) {
    const h = held.get(id);
    if (!h || !h.el.closest('#mt-dpad')) return;
    const under = document.elementFromPoint(x, y);
    const el = under && under.closest('#mt-dpad .b');
    if (!el || el === h.el || el.dataset.toggle) return;
    if (el.classList.contains('diag') && !root.querySelector('#mt-dpad').classList.contains('fwd')) return;
    const keepSprint = h.keys.indexOf('ControlLeft') >= 0;
    release(id);
    press(el, id);
    if (keepSprint && held.get(id)) { key('ControlLeft', true); held.get(id).keys.push('ControlLeft'); }
  }

  // ---------------------------------------------------------------- joystick
  // Bedrock's square stick: the knob follows the thumb inside the frame and the
  // vector drives the movement keys through the SDL shim's analog mapping.
  let stick = null;   // { id, cx, cy, r }
  function stickStart(e) {
    const f = root.querySelector('#mt-stick').getBoundingClientRect();
    stick = { id: e.pointerId, cx: f.left + f.width / 2, cy: f.top + f.height / 2, r: f.width * 0.25 };
    stickMove(e);
  }
  function stickMove(e) {
    if (!stick || e.pointerId !== stick.id) return false;
    // Square frame, square travel: the knob slides to the frame's edges like Bedrock's.
    const dx = Math.max(-stick.r, Math.min(stick.r, e.clientX - stick.cx));
    const dy = Math.max(-stick.r, Math.min(stick.r, e.clientY - stick.cy));
    root.querySelector('#mt-stick > img.knob').style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
    const s = sdl();
    if (s && s.injectMove) s.injectMove(dx / stick.r, -dy / stick.r);
    return true;
  }
  function stickEnd(id) {
    if (!stick || (id != null && id !== stick.id)) return;
    stick = null;
    root.querySelector('#mt-stick > img.knob').style.transform = '';
    const s = sdl();
    if (s && s.injectMove) s.injectMove(0, 0);
  }

  // ---------------------------------------------------------------- ring and toast
  const ring = root.querySelector('#mt-ring');
  function showRing(x, y) {
    if (scheme === 'crosshair') return;   // Bedrock shows it only in the tap-to-interact modes
    ring.style.left = x + 'px';
    ring.style.top = y + 'px';
    ring.classList.add('on');
  }
  const toastEl = root.querySelector('#mt-toast');
  let toastTimer = 0;
  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('on'), 1800);
  }

  // ---------------------------------------------------------------- look / tap / hold
  const looks = new Map();  // pointerId -> { x, y, t, moved, holding, timer }
  function beginLook(e) {
    const l = { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, t: performance.now(), moved: false, holding: false, timer: 0 };
    l.timer = setTimeout(() => {
      if (!l.moved) { l.holding = true; button(0, true); ring.classList.add('hold'); }
    }, HOLD_MS);
    looks.set(e.pointerId, l);
    showRing(e.clientX, e.clientY);
  }
  function moveLook(e) {
    const l = looks.get(e.pointerId);
    if (!l) return;
    const dx = e.clientX - l.x, dy = e.clientY - l.y;
    l.x = e.clientX; l.y = e.clientY;
    if (Math.abs(e.clientX - l.sx) + Math.abs(e.clientY - l.sy) > TAP_SLOP) l.moved = true;
    if (!l.holding) showRing(e.clientX, e.clientY);
    const s = sdl();
    if (s && s.injectMouse && (dx || dy)) s.injectMouse(Math.round(dx * LOOK_SCALE), Math.round(dy * LOOK_SCALE));
  }
  function endLook(id, cancel) {
    const l = looks.get(id);
    if (!l) return;
    looks.delete(id);
    clearTimeout(l.timer);
    if (!looks.size) ring.classList.remove('on', 'hold');
    if (l.holding) { button(0, false); return; }
    if (!cancel && !l.moved && performance.now() - l.t < TAP_MS) {
      button(2, true);
      setTimeout(() => button(2, false), 60);
    }
  }

  root.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    try { root.setPointerCapture(e.pointerId); } catch (err) { /* old Safari */ }
    if (e.target.closest('#mt-stick')) { stickStart(e); return; }
    const el = e.target.closest('.b, .t');
    if (el && !el.hidden) { press(el, e.pointerId); return; }
    // Hotbar slots (Java draws them; the page knows where).
    if (e.clientY >= hotbar.y && e.clientX >= hotbar.x && e.clientX <= hotbar.x + hotbar.w) {
      const slot = Math.max(0, Math.min(8, Math.floor((e.clientX - hotbar.x - hotbar.slot * 0.05) / hotbar.slot)));
      const s = sdl();
      if (s && s.injectSlot) s.injectSlot(slot);
      return;
    }
    beginLook(e);
  }, { passive: false });
  root.addEventListener('pointermove', (e) => {
    if (stickMove(e)) return;
    if (held.has(e.pointerId)) { slideTo(e.pointerId, e.clientX, e.clientY); return; }
    moveLook(e);
  }, { passive: true });
  const up = (e) => { stickEnd(e.pointerId); release(e.pointerId); endLook(e.pointerId, e.type === 'pointercancel'); };
  root.addEventListener('pointerup', up, { passive: true });
  root.addEventListener('pointercancel', up, { passive: true });
  root.addEventListener('contextmenu', (e) => e.preventDefault());

  // ---------------------------------------------------------------- menus: drag to scroll
  // On Java screens a tap is left to the browser, which turns it into the mouse
  // click Java expects. A vertical drag becomes mouse-wheel steps instead, so
  // world lists, resource packs and options scroll with a finger.
  let drag = null;
  document.addEventListener('touchstart', (e) => {
    if (inWorld || e.touches.length !== 1 || e.target.closest('#mt, #mt-kbd, #shaderpacks, button, a, input')) { drag = null; return; }
    const t = e.touches[0];
    drag = { y: t.clientY, x: t.clientX, sy: t.clientY, scrolling: false, acc: 0 };
  }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (!drag || e.touches.length !== 1) return;
    const t = e.touches[0];
    if (!drag.scrolling && Math.abs(t.clientY - drag.sy) > 12) drag.scrolling = true;
    if (!drag.scrolling) return;
    e.preventDefault();
    const s = sdl();
    if (s && s.injectMouse && s.canvas) {
      const r = s.canvas.getBoundingClientRect();
      s.injectMouse(0, 0, drag.x - r.left, drag.y - r.top);   // the wheel goes to the list under the finger
    }
    drag.acc += (t.clientY - drag.y) / 26;
    drag.y = t.clientY;
    const steps = drag.acc > 0 ? Math.floor(drag.acc) : Math.ceil(drag.acc);
    if (steps && s && s.injectWheel) { s.injectWheel(0, steps); drag.acc -= steps; }
  }, { passive: false });
  document.addEventListener('touchend', (e) => {
    if (drag && drag.scrolling && e.cancelable) e.preventDefault();  // no click at the end of a scroll
    drag = null;
  }, { passive: false });

  // ---------------------------------------------------------------- on-screen keyboard
  // Java asks for text input (SDL_StartTextInput) when a field is focused, but a
  // phone only opens its keyboard from a tap, so the keyboard button does that.
  kbd.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    text.value = '';
    try { text.focus({ preventScroll: true }); } catch (err) { text.focus(); }
  });
  text.addEventListener('beforeinput', (e) => {
    const s = sdl();
    if (!s) return;
    if (e.inputType === 'insertText' || e.inputType === 'insertReplacementText' || e.inputType === 'insertCompositionText') {
      if (e.data && s.injectText) s.injectText(e.data);
    } else if (e.inputType === 'deleteContentBackward') {
      tapKey('Backspace');
    } else if (e.inputType === 'insertLineBreak') {
      tapKey('Enter');
    }
    e.preventDefault();
  });
  text.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); tapKey('Enter'); text.blur(); }
    else if (e.key === 'Backspace') { e.preventDefault(); tapKey('Backspace'); }
    e.stopPropagation();
  });

  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
  window.__mcTouch = { layout, sync, applyState, get inWorld() { return inWorld; }, get scheme() { return scheme; } };
})();
