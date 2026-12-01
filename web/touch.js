// Bedrock-style touch controls for the real Java client page (play.html).
//
// On phones and tablets the Java TitleScreen, menus and inventory are tapped
// directly: a tap reaches the canvas as a mouse click, a vertical drag on a
// menu scrolls it (mouse wheel), and a keyboard button opens the on-screen
// keyboard while a text field is active. In a world with no screen open the
// Bedrock controls appear: the D-pad with sneak in the middle and diagonals
// while walking forward, jump (fly up / swim up when flying or in water is not
// known to the page, so jump also works as ascend and sneak as descend), attack
// and use, the pause, chat, perspective and inventory buttons, and hotbar taps.
// Dragging anywhere else turns the camera; a short tap there uses or places,
// holding mines. Every action goes through the SDL shim (window.__mcSDL), so
// Java sees exactly the keys and mouse buttons a keyboard and mouse send.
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
  const sdl = () => window.__mcSDL;
  const key = (code, down) => { const s = sdl(); if (s && s.injectKey) s.injectKey(code, down); };
  const tapKey = (code) => { key(code, true); setTimeout(() => key(code, false), 60); };
  const button = (b, down) => { const s = sdl(); if (s && s.injectButton) s.injectButton(b, down); };
  const bootState = () => String((window.__mc && window.__mc['boot-state']) || '');
  const screenName = (b) => { const m = /(?:^| )screen=(\S+)/.exec(b); return m ? m[1] : ''; };

  const css = `
  #mt { position: fixed; inset: 0; z-index: 40; touch-action: none; user-select: none; -webkit-user-select: none;
    -webkit-touch-callout: none; display: none; }
  #mt.on { display: block; }
  #mt img { image-rendering: pixelated; -webkit-user-drag: none; pointer-events: none; display: block; width: 100%; height: 100%; }
  #mt .b { position: absolute; width: var(--b); height: var(--b); touch-action: none; }
  #mt .b.small { width: calc(var(--b) * .72); height: calc(var(--b) * .72); }
  #mt-dpad { position: absolute; left: max(18px, env(safe-area-inset-left)); bottom: max(18px, env(safe-area-inset-bottom));
    width: calc(var(--b) * 3); height: calc(var(--b) * 3); }
  #mt-dpad .diag { display: none; }
  #mt-dpad.fwd .diag { display: block; }
  #mt-right { position: absolute; right: max(18px, env(safe-area-inset-right)); bottom: max(18px, env(safe-area-inset-bottom));
    width: calc(var(--b) * 3.1); height: calc(var(--b) * 2.3); }
  #mt-top { position: absolute; top: max(8px, env(safe-area-inset-top)); right: max(10px, env(safe-area-inset-right));
    display: flex; gap: 8px; }
  #mt-top .t { position: relative; width: calc(var(--b) * .7); height: calc(var(--b) * .7); background: rgba(0,0,0,.45);
    border: 2px solid rgba(0,0,0,.6); box-shadow: inset 0 0 0 1px rgba(255,255,255,.18); display: grid; place-items: center; }
  #mt-top .t img { width: 60%; height: 60%; }
  #mt-dots { position: absolute; width: calc(var(--b) * .62); height: calc(var(--b) * .5); background: rgba(0,0,0,.5);
    border: 2px solid rgba(0,0,0,.6); display: grid; place-items: center; }
  #mt-dots img { width: 70%; height: auto; }
  #mt .pressed { filter: brightness(1.25); }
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

  const root = document.createElement('div');
  root.id = 'mt';
  const img = (name) => '<img src="' + ART + name + '.png" data-idle="' + ART + name + '.png" data-pressed="' + ART + name + '_pressed.png" alt="" draggable="false">';
  root.innerHTML =
    '<div id="mt-dpad">' +
    '  <div class="b diag" data-keys="KeyW,KeyA" style="left:0;top:0">' + img('up_left') + '</div>' +
    '  <div class="b" data-keys="KeyW" data-fwd="1" style="left:var(--b);top:0">' + img('up') + '</div>' +
    '  <div class="b diag" data-keys="KeyW,KeyD" style="left:calc(var(--b)*2);top:0">' + img('up_right') + '</div>' +
    '  <div class="b" data-keys="KeyA" style="left:0;top:var(--b)">' + img('left') + '</div>' +
    '  <div class="b" id="mt-sneak" data-toggle="ShiftLeft" style="left:var(--b);top:var(--b)">' + img('sneak_dpad') + '</div>' +
    '  <div class="b" data-keys="KeyD" style="left:calc(var(--b)*2);top:var(--b)">' + img('right') + '</div>' +
    '  <div class="b" data-keys="KeyS" style="left:var(--b);top:calc(var(--b)*2)">' + img('down') + '</div>' +
    '</div>' +
    '<div id="mt-right">' +
    '  <div class="b" data-keys="Space" style="right:0;bottom:0">' + img('jump') + '</div>' +
    '  <div class="b" data-mouse="0" style="right:calc(var(--b)*1.05);bottom:calc(var(--b)*.15)">' + img('attack') + '</div>' +
    '  <div class="b" data-mouse="2" style="right:calc(var(--b)*2.1);bottom:calc(var(--b)*.15)">' + img('interact') + '</div>' +
    '  <div class="b small" data-toggle="ControlLeft" id="mt-sprint" style="right:calc(var(--b)*.14);bottom:calc(var(--b)*1.15)">' +
    '    <img src="' + ART + 'sprint.png" data-idle="' + ART + 'sprint.png" data-pressed="' + ART + 'sprint_disable.png" alt="" draggable="false"></div>' +
    '</div>' +
    '<div id="mt-top">' +
    '  <div class="t" data-tap="F5" aria-label="Change perspective"><img src="' + ART + 'perspective.png" alt=""></div>' +
    '  <div class="t" data-tap="KeyT" aria-label="Chat"><img src="' + ART + 'chat_send.png" alt=""></div>' +
    '  <div class="t" data-tap="Escape" aria-label="Pause"><img src="' + ART + 'pause_icon.png" alt=""></div>' +
    '</div>' +
    '<div id="mt-dots" data-tap="KeyE" aria-label="Inventory"><img src="' + ART + 'more_dots.png" alt=""></div>';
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
  // Button size follows the short side of the screen like Bedrock's default.
  // The hotbar is where Java draws it: 182x22 GUI pixels at the bottom center,
  // at the automatic GUI scale for this framebuffer.
  let hotbar = { x: 0, y: 0, w: 0, h: 0, slot: 0 };
  function guiScale(fw, fh) {
    let s = 1;
    while (s < 8 && fw / (s + 1) >= 320 && fh / (s + 1) >= 240) s++;
    return s;
  }
  function layout() {
    const short = Math.min(innerWidth, innerHeight);
    root.style.setProperty('--b', Math.round(Math.max(44, Math.min(78, short * 0.15))) + 'px');
    const canvas = sdl() && sdl().canvas;
    const cw = canvas && canvas.clientWidth ? canvas.clientWidth : innerWidth;
    const ch = canvas && canvas.clientHeight ? canvas.clientHeight : innerHeight;
    const fw = canvas && canvas.width ? canvas.width : cw, fh = canvas && canvas.height ? canvas.height : ch;
    const css = cw / fw;                          // CSS px per framebuffer px
    const s = guiScale(fw, fh) * css;             // CSS px per GUI px
    hotbar = { w: 182 * s, h: 22 * s, slot: 20 * s, x: (cw - 182 * s) / 2, y: ch - 22 * s };
    const dots = root.querySelector('#mt-dots');
    dots.style.left = (hotbar.x + hotbar.w + 6) + 'px';
    dots.style.top = (hotbar.y + (hotbar.h - dots.offsetHeight) / 2) + 'px';
  }
  addEventListener('resize', () => setTimeout(layout, 50));
  addEventListener('orientationchange', () => setTimeout(layout, 300));

  // ---------------------------------------------------------------- visibility
  // Controls only in a world with no screen open, so taps on menus, the pause
  // screen and the inventory reach Java as clicks.
  let inWorld = false;
  function sync() {
    const b = bootState();
    const name = screenName(b);
    const world = name === 'null' && b.indexOf('level=true') >= 0;
    if (world !== inWorld) {
      inWorld = world;
      root.classList.toggle('on', world);
      if (!world) releaseAll();
      else layout();
    }
    const typing = !!(sdl() && sdl().textInput);
    kbd.classList.toggle('on', !world && typing);
    if (!typing && document.activeElement === text) text.blur();
  }
  setInterval(sync, 150);

  // ---------------------------------------------------------------- buttons
  const held = new Map();   // pointerId -> { el, keys, mouse }
  function setPressed(el, on) {
    el.classList.toggle('pressed', on);
    const im = el.querySelector('img[data-pressed]');
    if (im) im.src = on ? im.dataset.pressed : im.dataset.idle;
  }
  function press(el, id) {
    if (el.dataset.toggle) {
      const on = !el.classList.contains('pressed');
      setPressed(el, on);
      key(el.dataset.toggle, on);
      return;
    }
    if (el.dataset.tap) { setPressed(el, true); tapKey(el.dataset.tap); setTimeout(() => setPressed(el, false), 120); return; }
    const keys = el.dataset.keys ? el.dataset.keys.split(',') : [];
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
  }
  // Sliding a finger across the D-pad moves between directions like Bedrock.
  function slideTo(id, x, y) {
    const h = held.get(id);
    if (!h || !h.el.closest('#mt-dpad')) return;
    const under = document.elementFromPoint(x, y);
    const el = under && under.closest('#mt-dpad .b');
    if (!el || el === h.el || el.dataset.toggle) return;
    if (el.classList.contains('diag') && !root.querySelector('#mt-dpad').classList.contains('fwd')) return;
    release(id);
    press(el, id);
  }

  // ---------------------------------------------------------------- look / tap / hold
  const looks = new Map();  // pointerId -> { x, y, t, moved, holding, timer }
  function beginLook(e) {
    const l = { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, t: performance.now(), moved: false, holding: false, timer: 0 };
    l.timer = setTimeout(() => {
      if (!l.moved) { l.holding = true; button(0, true); }
    }, HOLD_MS);
    looks.set(e.pointerId, l);
  }
  function moveLook(e) {
    const l = looks.get(e.pointerId);
    if (!l) return;
    const dx = e.clientX - l.x, dy = e.clientY - l.y;
    l.x = e.clientX; l.y = e.clientY;
    if (Math.abs(e.clientX - l.sx) + Math.abs(e.clientY - l.sy) > TAP_SLOP) l.moved = true;
    const s = sdl();
    if (s && s.injectMouse && (dx || dy)) s.injectMouse(Math.round(dx * LOOK_SCALE), Math.round(dy * LOOK_SCALE));
  }
  function endLook(id, cancel) {
    const l = looks.get(id);
    if (!l) return;
    looks.delete(id);
    clearTimeout(l.timer);
    if (l.holding) { button(0, false); return; }
    if (!cancel && !l.moved && performance.now() - l.t < TAP_MS) {
      button(2, true);
      setTimeout(() => button(2, false), 60);
    }
  }

  root.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    try { root.setPointerCapture(e.pointerId); } catch (err) { /* old Safari */ }
    const el = e.target.closest('.b, .t, #mt-dots');
    if (el) { press(el, e.pointerId); return; }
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
    if (held.has(e.pointerId)) { slideTo(e.pointerId, e.clientX, e.clientY); return; }
    moveLook(e);
  }, { passive: true });
  const up = (e) => { release(e.pointerId); endLook(e.pointerId, e.type === 'pointercancel'); };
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
  window.__mcTouch = { layout, sync, get inWorld() { return inWorld; } };
})();
