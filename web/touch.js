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
// The top bar holds perspective, chat and the menu (hold it to change mode); the
// "..." button at the end of the hotbar opens the inventory, and screens the game
// has no close button for get Bedrock's X in the corner.
// In the tap modes a ring follows the finger like Bedrock's, a tap acts on what is
// under the finger (attack a mob, use or place on a block), holding mines or, with
// food, a bow or a shield in hand, uses it. window.__mcTouchState tells the game
// where the finger points and how the stick is held (mcport.rt.patch.TouchPatches).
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
  // Phones and tablets always show the controls. A laptop with a touch screen shows them only after
  // a finger touches it, and hides them again when its mouse or keyboard is used.
  const handheld = forced === '1' || !!(window.__mcDevice && window.__mcDevice.mobile) || /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
  let fingers = handheld;

  const ART = 'ui/touch/';
  const LOOK_SCALE = 2.4;     // mouse units per CSS px of drag (0.15 degrees each at default sensitivity)
  const TAP_MS = 250, TAP_SLOP = 10, HOLD_MS = 300;
  const F = { FLYING: 1, MAYFLY: 2, WATER: 4, UNDERWATER: 8, RIDING: 16, SPRINTING: 32, CROUCH: 64, SHIELD: 128, OFFHAND: 256,
    USING: 512, ENTITY: 1024, FRIENDLY: 2048, HOLD_USES: 4096 };
  const touchState = window.__mcTouchState = { aim: false, x: 0, y: 0, tapMode: false, stick: false, moveX: 0, moveY: 0 };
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

  // Every control sits on one grid, so buttons and the spaces between them grow together on any
  // screen: layout() sets the button size (--s), the distance from one button to the next (--step),
  // the height of the line both thumbs rest on (--c), the margin from the side (--edge), the stick
  // (--f), a D-pad cell (--d) and the top buttons (--t). --u is 1% of the screen's short side.
  // Bedrock draws the movement controls see-through over the world; the top bar is solid.
  const css = `
  #mt { position: fixed; inset: 0; z-index: 40; touch-action: none; user-select: none; -webkit-user-select: none;
    -webkit-touch-callout: none; display: none; --u: 3.9px; --sl: 0px; --sr: 0px; --sb: 0px; --st: 0px;
    --s: 56px; --step: 72px; --c: 130px; --edge: 16px; --f: 129px; --d: 57px; --t: 46px; }
  #mt.on { display: block; }
  #mt .scheme { display: none; }
  #mt[data-scheme="dpad"] .scheme.dpad, #mt[data-scheme="joystick"] .scheme.joystick,
  #mt[data-scheme="crosshair"] .scheme.crosshair { display: block; }
  #mt .b { position: absolute; touch-action: none; opacity: .5; }
  /* fingers land a little beside a button: the touch target is larger than the art */
  #mt .scheme:not(.dpad) > .b::after, #mt-stick::after { content: ''; position: absolute; inset: -9%; }
  #mt-stick::after { inset: -14%; }
  #mt .b.pressed { opacity: .8; }
  #mt .b[hidden] { display: none; }
  #mt .b > img.art { position: absolute; inset: 0; width: 100%; height: 100%; display: block;
    image-rendering: pixelated; pointer-events: none; -webkit-user-drag: none; }
  #mt .b.faded { opacity: .28; }
  #mt .b.faded.lit { opacity: .7; }
  /* the stick: Bedrock's joystick_frame / joystick_knob, knob half the frame */
  #mt-stick { position: absolute; display: none; touch-action: none; opacity: .4; left: calc(var(--sl) + var(--edge));
    bottom: calc(var(--sb) + var(--c) - var(--f) / 2); width: var(--f); height: var(--f); }
  #mt[data-scheme="joystick"] #mt-stick, #mt[data-scheme="crosshair"] #mt-stick { display: block; }
  #mt-stick > img { position: absolute; image-rendering: pixelated; pointer-events: none; -webkit-user-drag: none; }
  #mt-stick > img.frame { inset: 0; width: 100%; height: 100%; }
  #mt-stick > img.knob { left: 25%; top: 25%; width: 50%; height: 50%; will-change: transform; }
  #mt-dpad { position: absolute; left: calc(var(--sl) + var(--edge) / 2); bottom: calc(var(--sb) + max(6px, var(--c) - var(--d) * 1.5));
    width: calc(var(--d) * 3); height: calc(var(--d) * 3); }
  #mt-dpad .b > img.art { inset: 7%; width: 86%; height: 86%; }
  #mt-dpad .diag { display: none; }
  #mt-dpad.fwd .diag { display: block; }
  /* the top bar: three solid Bedrock buttons at the top center, clear of the screen's edge */
  #mt-top { position: absolute; top: calc(var(--st) + 4px); left: 50%; transform: translateX(-50%); display: flex;
    gap: calc(var(--t) * .14); }
  #mt-top .t::after { content: ''; position: absolute; inset: -4px -7% -45%; }
  #mt-top .t { position: relative; width: var(--t); height: var(--t); box-sizing: border-box; background: rgba(146,146,146,.92);
    border: 2px solid #141414; border-radius: 3px; display: grid; place-items: center; touch-action: none;
    box-shadow: inset 0 -4px 0 #565656, inset 0 2px 0 #c2c2c2; }
  #mt-top .t.pressed { background: #6e6e6e; box-shadow: inset 0 3px 0 #4a4a4a; }
  #mt-top .t > svg { width: 26px; height: 26px; margin-top: -3px; fill: #141414; pointer-events: none; }
  /* Bedrock's touch ring where the finger is in the tap-to-interact modes */
  #mt-ring { position: absolute; display: none; width: calc(var(--u) * 22); height: calc(var(--u) * 22); margin: calc(var(--u) * -11) 0 0 calc(var(--u) * -11);
    border: 2px solid rgba(255,255,255,.85); border-radius: 50%; box-sizing: border-box; pointer-events: none; }
  #mt-ring.on { display: block; }
  #mt-ring::after { content: ''; position: absolute; left: 50%; top: 50%; width: 0; height: 0; border-radius: 50%;
    background: rgba(255,255,255,.9); transform: translate(-50%, -50%); transition: width .3s linear, height .3s linear; }
  #mt-ring.hold::after { width: 42%; height: 42%; }
  #mt-toast { position: absolute; left: 50%; top: calc(var(--st) + var(--t) + 16px); transform: translateX(-50%); display: none;
    font: 400 calc(var(--u) * 3.6)/1 'Minecraft', monospace; color: #fff; text-shadow: 2px 2px 0 #3f3f3f;
    background: rgba(0,0,0,.6); padding: calc(var(--u) * 1.4) calc(var(--u) * 2); white-space: nowrap; pointer-events: none; }
  #mt-toast.on { display: block; }
  /* the inventory button closes Bedrock's hotbar; layout() puts it beside the one Java draws */
  #mt-inv { position: absolute; background: rgba(0,0,0,.42); border: max(1px, calc(var(--u) * .3)) solid rgba(0,0,0,.75);
    box-shadow: inset 0 0 0 max(1px, calc(var(--u) * .3)) rgba(198,198,198,.55); box-sizing: border-box; display: grid; place-items: center; }
  #mt-inv::after { content: ''; position: absolute; inset: -40% -45% 0 0; }
  #mt-inv.pressed { background: rgba(255,255,255,.35); }
  #mt-inv > img { width: 62%; height: auto; image-rendering: pixelated; pointer-events: none; }
  /* Bedrock's contextual button above the hotbar */
  #mt-act { position: absolute; left: 50%; transform: translateX(-50%); padding: 0 calc(var(--u) * 5); height: calc(var(--s) * .85);
    display: grid; place-items: center; font: 400 max(13px, calc(var(--u) * 3.8))/1 'Minecraft', monospace; color: #1c1c1c;
    background: #c6c6c6; border: max(1.5px, calc(var(--u) * .4)) solid #1c1c1c;
    box-shadow: inset 0 calc(var(--u) * -.8) 0 #8b8b8b, inset 0 calc(var(--u) * .4) 0 #f2f2f2; opacity: .85; }
  #mt-act.pressed { background: #a5a5a5; box-shadow: inset 0 calc(var(--u) * .8) 0 #7c7c7c; }
  #mt-act[hidden], #mt-inv[hidden] { display: none; }
  #mt .glyph { position: absolute; left: 25%; top: 20%; width: 50%; height: 54%; object-fit: contain; image-rendering: pixelated; pointer-events: none; }
  #mt-x { position: fixed; z-index: 41; top: calc(var(--st, 0px) + 6px); right: calc(var(--sr, 0px) + 8px); width: 46px; height: 46px; display: none;
    place-items: center; background: #c6c6c6; border: 2px solid #1c1c1c; box-shadow: inset 0 -4px 0 #8b8b8b, inset 0 2px 0 #f2f2f2;
    box-sizing: border-box; touch-action: manipulation; }
  #mt-x.on { display: grid; }
  #mt-x svg { width: 20px; height: 20px; margin-top: -3px; pointer-events: none; }
  #mt-kbd { position: fixed; z-index: 41; top: calc(var(--st, 0px) + 6px); left: calc(var(--sl, 0px) + 8px);
    width: 54px; height: 46px; display: none; place-items: center; background: rgba(0,0,0,.6); border: 2px solid #000;
    box-shadow: inset 0 0 0 1px rgba(255,255,255,.25); touch-action: manipulation; }
  #mt-kbd.on { display: grid; }
  #mt-kbd img { width: 34px; height: auto; image-rendering: pixelated; pointer-events: none; }
  #mt-fps { position: fixed; z-index: 41; left: calc(var(--sl, 0px) + 8px); bottom: calc(var(--sb, 0px) + 6px); display: none;
    font: 600 12px/1 system-ui, sans-serif; color: #fff; background: rgba(0,0,0,.6); padding: 5px 7px; pointer-events: none; }
  #mt-fps.on { display: block; }
  #mt-text { position: fixed; left: -1000px; top: 0; width: 10px; height: 10px; opacity: 0; font-size: 16px; }
  `;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  // Every button face is a Bedrock texture (name.png / name_pressed.png, 22x22).
  const art = (name) => '<img class="art" src="' + ART + name + '.png" data-idle="' + ART + name + '.png" data-pressed="'
    + ART + name + '_pressed.png" alt="" draggable="false">';
  // A button's place: col 0 is the column at the right edge and 1 the one beside it, row counts
  // button steps up from the line the thumbs rest on, m makes it larger.
  const box = (g) => {
    const size = 'calc(var(--s) * ' + (g.m || 1) + ')', half = 'var(--s) * ' + (g.m || 1) / 2;
    return 'style="width:' + size + ';height:' + size + ';'
      + 'right:calc(var(--sr) + var(--edge) + var(--s) / 2 + var(--step) * ' + g.col + ' - ' + half + ');'
      + 'bottom:calc(var(--sb) + var(--c) + var(--step) * ' + g.row + ' - ' + half + ')"';
  };
  const btn = (attrs, g, inner, label) => {
    const extra = /class="([^"]*)"/.exec(attrs);
    return '<div class="b' + (extra ? ' ' + extra[1] : '') + '" ' + attrs.replace(/\s*class="[^"]*"/, '') + ' aria-label="'
      + label + '" ' + box(g) + '>' + inner + '</div>';
  };
  const dp = (col, row) => 'style="left:calc(var(--d) * ' + col + ');top:calc(var(--d) * ' + row
    + ');width:var(--d);height:var(--d)"';
  // The top buttons' pictures, drawn on a 13 by 13 pixel grid so they stay sharp: an eye for the
  // camera, a speech bubble for chat and three bars for the menu.
  const ICONS = {
    view: 'M4 0h5v1H4zM2 1h2v1H2zM9 1h2v1H9zM1 2h1v1H1zM11 2h1v1h-1zM0 3h1v1H0zM12 3h1v1h-1zM1 4h1v1H1zM11 4h1v1h-1z'
      + 'M2 5h2v1H2zM9 5h2v1H9zM4 6h5v1H4zM5 2h3v1H5zM4 3h5v1H4zM5 4h3v1H5z',
    chat: 'M1 1h9v1H1zM0 2h1v5H0zM10 2h1v5h-1zM1 7h2v1H1zM5 7h5v1H5zM2 8h1v3H2zM3 9h1v1H3zM4 8h1v1H4zM2 4h1v1H2zM5 4h1v1H5zM8 4h1v1H8z',
    menu: 'M1 1h9v2H1zM1 5h9v2H1zM1 9h9v2H1z',
  };
  const top = (attrs, icon, label) => '<div class="t" ' + attrs + ' aria-label="' + label + '"><svg viewBox="' + (icon === 'view' ? '0 -3 13 13' : '-1 -1 13 13') + '" '
    + 'shape-rendering="crispEdges"><path d="' + ICONS[icon] + '"/></svg></div>';

  const SHIELD = '<img class="art" src="' + ART + 'joystick_knob.png" alt="" draggable="false">'
    + '<img class="glyph" src="' + ART + 'shield_glyph.png" alt="" draggable="false">';

  const root = document.createElement('div');
  root.id = 'mt';
  root.dataset.scheme = scheme;
  root.innerHTML =
    '<div id="mt-stick" aria-label="Move"><img class="frame" src="' + ART + 'joystick_frame.png" alt="" draggable="false">' +
    '<img class="knob" src="' + ART + 'joystick_knob.png" alt="" draggable="false"></div>' +
    // ---- Joystick & tap to interact: sprint beside the jump / sneak column
    '<div class="scheme joystick">' +
    btn('data-role="jump" data-keys="Space"', { col: 0, row: .5 }, art('jump'), 'Jump') +
    btn('data-role="sneak" data-toggle="ShiftLeft"', { col: 0, row: -.5 }, art('sneak'), 'Sneak') +
    btn('data-role="sprint" data-toggle="ControlLeft"', { col: 1, row: 0 }, art('sprint'), 'Sprint') +
    btn('data-role="shield" data-mouse="2"', { col: 1, row: -1 }, SHIELD, 'Block with the shield') +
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
    btn('data-role="jump" data-keys="Space"', { col: 0, row: 0 }, art('jump'), 'Jump') +
    btn('data-role="shield" data-mouse="2"', { col: 0, row: 1.25 }, SHIELD, 'Block with the shield') +
    '</div>' +
    // ---- Joystick & aim crosshair: attack and interact act on the crosshair
    '<div class="scheme crosshair">' +
    btn('data-role="jump" data-keys="Space"', { col: 0, row: 1 }, art('jump'), 'Jump') +
    btn('data-role="sneak" data-toggle="ShiftLeft"', { col: 0, row: 0 }, art('sneak'), 'Sneak') +
    btn('data-mouse="2"', { col: 0, row: -1 }, art('interact'), 'Interact') +
    btn('data-mouse="0"', { col: 1, row: -.5 }, art('attack'), 'Attack') +
    btn('data-role="sprint" data-toggle="ControlLeft" class="faded"', { col: 1, row: .5 }, art('sprint'), 'Sprint') +
    '</div>' +
    // ---- top bar (Bedrock: emote, chat, menu). Java has no emotes, so the first button
    // switches the camera view (F5); holding the menu button changes the control mode.
    '<div id="mt-top">' +
    top('data-tap="F5"', 'view', 'Camera view') +
    top('data-tap="KeyT"', 'chat', 'Chat') +
    top('id="mt-pause"', 'menu', 'Menu') +
    '</div>' +
    '<div id="mt-inv" data-tap="KeyE" aria-label="Inventory"><img src="' + ART + 'more_dots.png" alt="" draggable="false"></div>' +
    '<div id="mt-act" data-mouse="2" hidden>Interact</div>' +
    '<div id="mt-ring"></div><div id="mt-toast" role="status"></div>';
  const closeBtn = document.createElement('div');
  closeBtn.id = 'mt-x';
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.innerHTML = '<svg viewBox="0 0 9 9" shape-rendering="crispEdges" fill="#1c1c1c">'
    + [0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => '<path d="M' + Math.max(0, i - 1) + ' ' + i + 'h' + (i ? 2 : 1) + 'v1h-' + (i ? 2 : 1) + 'zM' + (8 - i) + ' ' + i + 'h' + (i ? 2 : 1) + 'v1h-' + (i ? 2 : 1) + 'z"/>').join('') + '</svg>';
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

  // The last minute of frame rates while playing; the pause screen shows them.
  const fpsEl = document.createElement('div');
  fpsEl.id = 'mt-fps';
  const rates = [];
  let ratedAt = 0;

  function mount() {
    document.body.appendChild(fpsEl);
    document.body.appendChild(root);
    document.body.appendChild(kbd);
    document.body.appendChild(closeBtn);
    document.body.appendChild(text);
    layout();
  }

  // ---------------------------------------------------------------- layout
  // The hotbar is where Java draws it: 182x22 GUI pixels at the bottom center at the
  // automatic GUI scale; tapping a slot selects it as in Bedrock.
  let laidOut = '';
  let hotbar = { x: 0, y: 0, w: 0, h: 0, slot: 0 };
  function guiScale(fw, fh) {
    let s = 1;
    while (s < 8 && fw / (s + 1) >= 320 && fh / (s + 1) >= 240) s++;
    return s;
  }
  // The game runs in a frame; the page around it knows the notch and the home bar too.
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)';
  // Measuring makes the browser lay both pages out, so it is done once per window size: layout() also runs
  // whenever the render scale changes in the middle of play.
  let safe = null;
  addEventListener('resize', () => { safe = null; });
  addEventListener('orientationchange', () => { safe = null; setTimeout(() => { safe = null; }, 290); });
  function insets() {
    if (safe) return safe;
    const out = [0, 0, 0, 0];
    for (const w of new Set([window, window.parent])) {
      try {
        const el = w === window ? probe : probe.cloneNode(false);
        w.document.body.appendChild(el);
        const c = w.getComputedStyle(el);
        [c.paddingTop, c.paddingRight, c.paddingBottom, c.paddingLeft].forEach((v, i) => { out[i] = Math.max(out[i], parseFloat(v) || 0); });
        el.remove();
      } catch (e) { /* another site's page */ }
    }
    return safe = out;
  }
  function layout() {
    const short = Math.min(innerWidth, innerHeight);
    const [st, sr, sb, sl] = insets();
    for (const el of [root, kbd, closeBtn, fpsEl]) {
      el.style.setProperty('--st', st + 'px');
      el.style.setProperty('--sr', sr + 'px');
      el.style.setProperty('--sb', sb + 'px');
      el.style.setProperty('--sl', sl + 'px');
    }
    root.style.setProperty('--u', (short / 100).toFixed(2) + 'px');
    // Buttons are at least 48 px (a thumb) with a gap of 30% of a button between them.
    const btnSize = Math.round(Math.max(48, Math.min(72, short * 0.158)));
    const step = Math.round(btnSize * 1.3);
    const set = (name, v) => root.style.setProperty(name, Math.round(v) + 'px');
    set('--s', btnSize);
    set('--step', step);
    set('--c', Math.max(step * 1.5 + 6, Math.min(190, short * 0.36)));
    set('--edge', Math.max(14, Math.min(30, short * 0.05)));
    set('--f', btnSize * 2.3);
    set('--d', Math.max(btnSize * 1.1, short * 0.16));
    set('--t', Math.max(40, Math.min(52, short * 0.132)));
    const canvas = sdl() && sdl().canvas;
    const cw = canvas && canvas.clientWidth ? canvas.clientWidth : innerWidth;
    const ch = canvas && canvas.clientHeight ? canvas.clientHeight : innerHeight;
    const fw = canvas && canvas.width ? canvas.width : cw, fh = canvas && canvas.height ? canvas.height : ch;
    laidOut = fw + 'x' + fh;
    const s = guiScale(fw, fh) * (cw / fw);       // CSS px per GUI px
    hotbar = { w: 182 * s, h: 22 * s, slot: 20 * s, x: (cw - 182 * s) / 2, y: ch - 22 * s };
    const inv = root.querySelector('#mt-inv'), act = root.querySelector('#mt-act');
    const size = 22 * s;
    inv.style.width = inv.style.height = size + 'px';
    inv.style.left = Math.min(cw - size, hotbar.x + hotbar.w) + 'px';
    inv.style.top = (ch - size) + 'px';
    act.style.bottom = (innerHeight - ch + 62 * s) + 'px';   // above the hearts and the item name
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
    const act = root.querySelector('#mt-act');
    const friendly = !!(f & F.FRIENDLY) && scheme !== 'crosshair' && !looks.size;
    if (act.hidden === friendly && !act.classList.contains('pressed')) act.hidden = !friendly;
    root.querySelectorAll('[data-role="sprint"]').forEach((el) =>
      el.classList.toggle('lit', !!(f & F.SPRINTING) || el.classList.contains('pressed')));
  }

  // ---------------------------------------------------------------- visibility
  // Controls only in a world with no screen open, so taps on menus, the pause
  // screen and the inventory reach Java as clicks.
  let inWorld = false;
  let expectTyping = 0;   // the chat button opened the phone keyboard; Java's chat screen follows
  // Screens that close themselves or must not be closed.
  const NO_CLOSE = /TitleScreen$|PauseScreen$|DeathScreen$|WinScreen$|Loading|Progress|Receiving|Message|Connect/;
  function sync() {
    const b = bootState();
    const level = b.indexOf('level=true') >= 0, name = screenName(b);
    const world = name === 'null' && level && fingers;
    touchState.tapMode = world && scheme !== 'crosshair';
    closeBtn.classList.toggle('on', fingers && level && !!name && name !== 'null' && !NO_CLOSE.test(name));
    const now = performance.now(), rate = window.__mcFrames && window.__mcFrames.fps;
    if (!world) ratedAt = now;
    else if (now - ratedAt >= 1000) {
      ratedAt = now;
      if (rate > 0 && rates.push(rate) > 60) rates.shift();
    }
    const paused = fingers && level && /PauseScreen$/.test(name) && rates.length >= 5;
    if (paused) {
      fpsEl.textContent = 'FPS ' + Math.round(rates.reduce((a, b) => a + b, 0) / rates.length)
        + ' average, ' + Math.round(Math.min(...rates)) + ' lowest';
    }
    fpsEl.classList.toggle('on', paused);
    const cv = sdl() && sdl().canvas;
    // Entering a world, or the render scale moved the hotbar.
    if (world && (!inWorld || cv && cv.width + 'x' + cv.height !== laidOut)) layout();
    if (world !== inWorld) {
      inWorld = world;
      root.classList.toggle('on', world);
      if (!world) releaseAll();
    }
    const eye = window.__mcEye;
    const f = eye && typeof eye.flags === 'number' && performance.now() - eye.t < 2000 ? eye.flags : 0;
    if (f !== flags || !root.dataset.applied) { root.dataset.applied = '1'; applyState(f); }
    const typing = !!(sdl() && sdl().textInput);
    kbd.classList.toggle('on', !world && typing);
    if (typing) expectTyping = 0;
    if (!typing && document.activeElement === text && performance.now() > expectTyping) text.blur();
    liftForKeyboard(/ChatScreen$/.test(name));
  }
  // Java's chat line is at the bottom of the screen, exactly where the phone keyboard opens.
  function liftForKeyboard(chat) {
    const canvas = sdl() && sdl().canvas;
    if (!canvas) return;
    let hidden = 0;
    if (chat && document.activeElement === text) {
      let w = window;
      try { if (window.parent.document) w = window.parent; } catch (e) { /* another site's page */ }
      const vv = w.visualViewport;
      if (vv) hidden = Math.max(0, w.innerHeight - vv.height - vv.offsetTop);
    }
    const want = hidden > 60 ? 'translateY(' + -Math.round(hidden) + 'px)' : '';
    if (canvas.style.transform !== want) canvas.style.transform = want;
  }
  setInterval(sync, 150);

  // ---------------------------------------------------------------- buttons
  const held = new Map();   // pointerId -> { el, keys, mouse }
  // When the finger really touched or lifted. During a slow frame events wait in a queue, so the
  // clock at handling time made quick taps look like holds.
  let touchedAt = 0;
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
    touchState.tapMode = inWorld && next !== 'crosshair';
    try { localStorage.setItem('mw_touch_layout', next); } catch (e) { /* private mode */ }
  }
  function press(el, id) {
    if (el.id === 'mt-pause') {
      // Holding the menu button cycles the control mode; a tap pauses.
      setPressed(el, true);
      held.set(id, { el, keys: [], mouse: -1, at: touchedAt, pause: true });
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
    if (h.drop) { clearTimeout(h.drop); return; }
    if (h.pause) {
      setPressed(h.el, false);
      if (touchedAt - h.at > 650) {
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
    if (!h || !h.el || !h.el.closest('#mt-dpad')) return;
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
    const x = dx / stick.r, y = -dy / stick.r;
    if (s && s.injectMove) s.injectMove(x, y);
    // Analog: a small dead zone, then speed grows with the distance up to a full walk at 80%.
    const len = Math.hypot(x, y), speed = len < 0.12 ? 0 : Math.min(1, 0.25 + 0.75 * (len - 0.12) / 0.68);
    touchState.moveX = speed ? x / len * speed : 0;
    touchState.moveY = speed ? y / len * speed : 0;
    touchState.stick = true;
    return true;
  }
  function stickEnd(id) {
    if (!stick || (id != null && id !== stick.id)) return;
    stick = null;
    touchState.stick = false;
    touchState.moveX = touchState.moveY = 0;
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
  let aimSerial = 0;
  // The tap modes act on what is under the finger: the game picks along the ray through this point.
  function aimAt(x, y) {
    if (scheme === 'crosshair') return;
    const canvas = sdl() && sdl().canvas;
    const w = canvas && canvas.clientWidth ? canvas.clientWidth : innerWidth, h = canvas && canvas.clientHeight ? canvas.clientHeight : innerHeight;
    touchState.x = Math.max(-1, Math.min(1, 2 * x / w - 1));
    touchState.y = Math.max(-1, Math.min(1, 1 - 2 * y / h));
    touchState.aim = true;
    aimSerial++;
  }
  // The game handles a click on its next tick (50 ms), so the aim outlives the finger a little.
  function dropAim(ms) {
    const serial = ++aimSerial;
    setTimeout(() => { if (serial === aimSerial) touchState.aim = false; }, ms);
  }
  const eyeFlags = () => (window.__mcEye && window.__mcEye.flags) || 0;
  // Runs fn once the game has picked along the finger's ray (or after 150 ms at a very low frame rate).
  function whenPicked(since, fn) {
    const ready = () => (window.__mcEye && window.__mcEye.t > since + 20) || performance.now() - since > 150;
    const poll = () => (ready() ? fn() : setTimeout(poll, 8));
    poll();
  }
  const click = (b) => { button(b, true); setTimeout(() => button(b, false), 60); };
  function beginLook(e) {
    const l = { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, t: touchedAt, moved: false, holding: false, timer: 0, button: -1, again: 0 };
    l.timer = setTimeout(() => {
      if (l.moved) return;
      l.holding = true;
      const f = scheme === 'crosshair' ? 0 : eyeFlags();
      if (f & F.HOLD_USES) { l.button = 2; button(2, true); }                 // eat, draw a bow, block
      else if (f & F.ENTITY) { click(0); l.again = setInterval(() => click(0), 650); }   // keep hitting
      else { l.button = 0; button(0, true); ring.classList.add('hold'); }     // mine
    }, HOLD_MS);
    looks.set(e.pointerId, l);
    aimAt(e.clientX, e.clientY);
    showRing(e.clientX, e.clientY);
  }
  function moveLook(e) {
    const l = looks.get(e.pointerId);
    if (!l) return;
    const dx = e.clientX - l.x, dy = e.clientY - l.y;
    l.x = e.clientX; l.y = e.clientY;
    if (Math.abs(e.clientX - l.sx) + Math.abs(e.clientY - l.sy) > TAP_SLOP) l.moved = true;
    aimAt(e.clientX, e.clientY);
    showRing(e.clientX, e.clientY);
    const s = sdl();
    if (s && s.injectMouse && (dx || dy)) s.injectMouse(Math.round(dx * LOOK_SCALE), Math.round(dy * LOOK_SCALE));
  }
  function endLook(id, cancel) {
    const l = looks.get(id);
    if (!l) return;
    looks.delete(id);
    clearTimeout(l.timer);
    if (!looks.size) ring.classList.remove('on', 'hold');
    if (l.holding) {
      clearInterval(l.again);
      if (l.button >= 0) button(l.button, false);
      dropAim(120);
      return;
    }
    if (!cancel && !l.moved && touchedAt - l.t < TAP_MS) {
      if (scheme === 'crosshair') { click(2); return; }
      const serial = aimSerial;
      whenPicked(l.t, () => {
        click(eyeFlags() & F.ENTITY ? 0 : 2);
        if (serial === aimSerial) dropAim(160);
      });
      return;
    }
    if (!looks.size) dropAim(0);
  }

  root.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    touchedAt = e.timeStamp;
    try { root.setPointerCapture(e.pointerId); } catch (err) { /* old Safari */ }
    if (e.target.closest('#mt-stick')) { stickStart(e); return; }
    const el = e.target.closest('.b, .t, #mt-inv, #mt-act');
    if (el && !el.hidden) { press(el, e.pointerId); return; }
    // Hotbar slots (Java draws them; the page knows where).
    if (e.clientY >= hotbar.y - 4 && e.clientX >= hotbar.x && e.clientX <= hotbar.x + hotbar.w) {
      const slot = Math.max(0, Math.min(8, Math.floor((e.clientX - hotbar.x - hotbar.slot * 0.05) / hotbar.slot)));
      const s = sdl();
      if (s && s.injectSlot) s.injectSlot(slot);
      // Bedrock: holding a slot drops its stack (Ctrl+Q in Java).
      const drop = setTimeout(() => {
        key('ControlLeft', true); key('KeyQ', true);
        setTimeout(() => { key('KeyQ', false); key('ControlLeft', false); }, 60);
      }, 650);
      held.set(e.pointerId, { el: null, keys: [], mouse: -1, drop });
      return;
    }
    beginLook(e);
  }, { passive: false });
  root.addEventListener('pointermove', (e) => {
    if (stickMove(e)) return;
    if (held.has(e.pointerId)) { slideTo(e.pointerId, e.clientX, e.clientY); return; }
    moveLook(e);
  }, { passive: true });
  const up = (e) => { touchedAt = e.timeStamp; stickEnd(e.pointerId); release(e.pointerId); endLook(e.pointerId, e.type === 'pointercancel'); };
  root.addEventListener('pointerup', up, { passive: true });
  root.addEventListener('pointercancel', up, { passive: true });
  root.addEventListener('contextmenu', (e) => e.preventDefault());
  // Safari still selects, zooms and swipes back from the screen edge unless the touch itself is taken.
  root.addEventListener('touchstart', (e) => { if (e.cancelable) e.preventDefault(); }, { passive: false });
  // A phone opens its keyboard only from the end of a tap: the chat button brings it up with the chat.
  root.addEventListener('touchend', (e) => {
    if (e.target.closest('[data-tap="KeyT"]')) { expectTyping = performance.now() + 3000; openKeyboard(); }
  }, { passive: false });
  document.addEventListener('pointerdown', (e) => { if (e.pointerType === 'touch' && !fingers) { fingers = true; sync(); } }, true);
  if (!handheld) {
    const other = (e) => { if (fingers && e.isTrusted && (!e.pointerType || e.pointerType === 'mouse')) { fingers = false; sync(); } };
    document.addEventListener('pointermove', other, true);
    addEventListener('keydown', other, true);
  }

  // ---------------------------------------------------------------- menus: drag to scroll
  // On Java screens a tap is left to the browser, which turns it into the mouse
  // click Java expects. A vertical drag becomes mouse-wheel steps instead, so
  // world lists, resource packs and options scroll with a finger.
  let drag = null;
  document.addEventListener('touchstart', (e) => {
    if (inWorld || e.touches.length !== 1 || e.target.closest('#mt, #mt-kbd, #mt-x, #shaderpacks, button, a, input')) { drag = null; return; }
    const t = e.touches[0];
    const d = drag = { y: t.clientY, x: t.clientX, sy: t.clientY, sx: t.clientX, scrolling: false, acc: 0, long: false };
    // Holding a slot is the right click a mouse would do: take half a stack, put down one item.
    setTimeout(() => {
      const s = sdl();
      if (drag !== d || d.scrolling || inWorld || !s || !s.canvas || bootState().indexOf('level=true') < 0) return;
      const r = s.canvas.getBoundingClientRect();
      d.long = true;
      s.injectMouse(0, 0, d.x - r.left, d.y - r.top);
      click(2);
    }, 420);
  }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (!drag || e.touches.length !== 1) return;
    const t = e.touches[0];
    if (drag.long) { e.preventDefault(); return; }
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
    if (drag && (drag.scrolling || drag.long) && e.cancelable) e.preventDefault();  // no click at the end of a scroll
    drag = null;
  }, { passive: false });
  closeBtn.addEventListener('pointerdown', (e) => { e.preventDefault(); if (document.activeElement === text) text.blur(); tapKey('Escape'); });

  // ---------------------------------------------------------------- on-screen keyboard
  // Java asks for text input (SDL_StartTextInput) when a field is focused, but a
  // phone only opens its keyboard from a tap, so the keyboard button does that.
  // The field always holds a few spaces, so Backspace has something to delete and is reported.
  const PAD = '    ';
  let composed = '';
  function refill() { text.value = PAD; try { text.setSelectionRange(PAD.length, PAD.length); } catch (e) { /* not focused */ } }
  function openKeyboard() {
    composed = '';
    refill();
    try { text.focus({ preventScroll: true }); } catch (err) { text.focus(); }
  }
  kbd.addEventListener('pointerdown', (e) => e.preventDefault());
  kbd.addEventListener('touchend', (e) => { e.preventDefault(); openKeyboard(); }, { passive: false });
  kbd.addEventListener('click', openKeyboard);
  const type = (t) => { const s = sdl(); if (s && s.injectText && t) s.injectText(t); };
  text.addEventListener('beforeinput', (e) => {
    if (e.inputType === 'insertCompositionText') {
      // Android keyboards resend the whole word on every letter and do not let the page cancel it:
      // send only what changed.
      const next = e.data || '';
      let same = 0;
      while (same < composed.length && same < next.length && composed[same] === next[same]) same++;
      for (let i = composed.length; i > same; i--) { key('Backspace', true); key('Backspace', false); }
      type(next.slice(same));
      composed = next;
      return;
    }
    if (e.inputType === 'insertText' || e.inputType === 'insertReplacementText' || e.inputType === 'insertFromPaste') {
      type(e.data || (e.dataTransfer && e.dataTransfer.getData('text')) || '');
    } else if (e.inputType === 'deleteContentBackward') {
      key('Backspace', true); key('Backspace', false);
    } else if (e.inputType === 'insertLineBreak') {
      tapKey('Enter');
    }
    e.preventDefault();
  });
  text.addEventListener('compositionend', () => { composed = ''; setTimeout(refill, 0); });
  text.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); tapKey('Enter'); text.blur(); }
    else if (e.key === 'Escape') { e.preventDefault(); tapKey('Escape'); text.blur(); }
    e.stopPropagation();
  });
  text.addEventListener('keyup', (e) => e.stopPropagation());

  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
  // A controller in use (gamepad.js) clears the thumbs' buttons off the screen; a touch brings them back.
  const controller = (on) => { fingers = !on && (fingers || handheld); sync(); };
  window.__mcTouch = { layout, sync, applyState, controller, get inWorld() { return inWorld; }, get scheme() { return scheme; } };
})();
