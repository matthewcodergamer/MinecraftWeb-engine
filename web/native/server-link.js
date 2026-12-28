// Page side of the server worker (?server=worker).
//
// The integrated server normally runs as green threads on the page's one JavaScript thread, next
// to the client: a third to half of every frame went to ticking the world. With the server worker
// (default on desktops; ?server=page / ?server=worker choose) the world runs in a Web Worker instead, in a second instance of the same WebAssembly module
// (mcport.server.WorkerServerMain), and the client joins it over a connection
// (mcport.server.WorkerLink). This script starts that worker and carries the messages:
//   * __mcPipe: the page's message queue, read by WorkerLink's pipe thread; send() posts to the worker.
//   * __mcServerLink.start(): asks the worker for a world (starts the worker on first use).
// The worker gets the compiled module (no second download or compile), the server half of the
// resource archive (data packs, no textures or sounds), and the native helpers it needs.
'use strict';
(function () {
  let params;
  try { params = new URLSearchParams(location.search); } catch (e) { params = new URLSearchParams(''); }
  // On by default (?server=page turns it off, ?server=worker forces it). On phones it gives more
  // FPS, but the second instance needs hundreds of MB, and iOS kills a tab that uses too much:
  // Safari then reloads the page with no error. So iPhones and iPads run the world on the page
  // (1), other phones start with the worker (0), and each steps down after such a reload:
  // 1 = the world on the page, 2 = also render distance 2.
  // (heap.js's device profile decides what a phone is: a laptop with a touch screen is not one.)
  const mode = params.get('server');
  const phone = !!(globalThis.__mcDevice && globalThis.__mcDevice.mobile);
  const level = phone && mode !== 'worker' && mode !== 'page' ? phoneLevel() : 0;
  const enabled = mode === 'worker' || (mode !== 'page' && level === 0 && typeof Worker === 'function');

  /** The step this phone is on, one further when the last visit was cut off while loading or in a world. */
  function phoneLevel() {
    const RUN = 'mw_phone_run', LEVEL = 'mw_phone_level', WEEK = 7 * 86400e3;
    let at = globalThis.__mcDevice.ios ? 1 : 0, cutOff = 0;
    try {
      const saved = JSON.parse(localStorage.getItem(LEVEL) || 'null');
      if (saved && Date.now() - saved.t < WEEK) at = Math.max(at, Math.min(2, saved.level | 0));
      const run = JSON.parse(localStorage.getItem(RUN) || 'null');
      localStorage.removeItem(RUN);
      // A visit that ends normally clears its record, and one sent to the background marks it, so a
      // record that still says "in a world, on screen" belongs to a tab the browser killed.
      if (run && (run.world || run.loading) && run.visible && Date.now() - run.t < 120e3) {
        at = Math.max(at, Math.min(2, (run.level | 0) + 1));
        cutOff = run.loading ? (run.cutOff | 0) + 1 : 0;
        localStorage.setItem(LEVEL, JSON.stringify({ level: at, t: Date.now() }));
        console.warn('[SERVER] the last game was cut off (out of memory?); phone level ' + at);
      }
    } catch (e) { return at; /* no storage: always start from the top */ }
    phoneLevel.cutOff = cutOff;
    const boot = () => ' ' + ((globalThis.__mc && globalThis.__mc['boot-state']) || '');
    let world = false, loading = true, marked = false;
    const mark = () => {
      const link = globalThis.__mcServerLink;
      world = world || link.requested || / level=true/.test(boot());
      // Loading ends with the first screen of the game's own, or with an error message.
      loading = loading && !world && !(/ overlay=null /.test(boot()) && /screens\./.test(boot()))
        && !(globalThis.__mc && globalThis.__mc.failedShown);
      if (!world && !loading && !link.warming) {
        if (marked) { marked = false; try { localStorage.removeItem(RUN); } catch (e) { /* gone */ } }
        return;
      }
      marked = true;
      try { localStorage.setItem(RUN, JSON.stringify({ level: at, world: !loading, loading, cutOff, visible: !document.hidden, t: Date.now() })); } catch (e) { /* full */ }
    };
    phoneLevel.mark = mark;
    const timer = setInterval(mark, 2000);
    document.addEventListener('visibilitychange', mark);
    addEventListener('pagehide', () => { clearInterval(timer); try { localStorage.removeItem(RUN); } catch (e) { /* gone */ } });
    addEventListener('pageshow', (e) => { if (e.persisted) setInterval(mark, 2000); });
    if (at >= 2) {
      try {
        const u = new URL(location.href);
        u.searchParams.set('rd', '2');
        history.replaceState(history.state, '', u.href);
        params = u.searchParams;
      } catch (e) { /* keep the default distance */ }
    }
    return at;
  }
  const pipe = globalThis.__mcPipe = {
    items: [],
    waiters: [],
    push(m) {
      this.items.push(m);
      const w = this.waiters;
      this.waiters = [];
      for (const f of w) f();
    },
    send(m, transfer) {
      if (!worker) { pending.push([m, transfer]); return; }
      worker.postMessage(m, transfer || []);
    },
  };
  let worker = null;
  let pending = [];
  const L = globalThis.__mcServerLink = {
    enabled,
    stats: '',
    stage: '',
    ready: false,
    loadingCutOff: phoneLevel.cutOff | 0,   // visits in a row that the browser killed while loading
    requested: false,   // a world was asked for at least once
    warming: false,     // started early from the title screen and still loading
    lastMessageAt: 0,
    /** Stops the worker for good (the page then runs worlds itself). */
    terminate() {
      if (worker) { try { worker.terminate(); } catch (e) { /* already gone */ } }
      worker = null;
      L.enabled = false;
      L.ready = false;
    },
    /** menu: a world from the game's own menus. Its settings are in its files, not in the page's request. */
    start(folder, user, uuid, view, sim, menu) {
      L.requested = true;
      L.warming = false;
      ensureWorker();
      // WorkerLink gives a worker up after two silent minutes; the time it sat idle does not count.
      L.lastMessageAt = performance.now();
      const world = menu ? { folder, menu: true } : Object.assign({}, globalThis.__mcWorldRequested || {}, { folder });
      // Same rule as ChunkBridge.settingMobs: mobs only when asked for (?mobs=1, which game.html adds).
      world.mobs = params.get('mobs') === '1' || !!world.mobs;
      pipe.send({ t: 'start', id: 0, world, user, uuid, view, sim });
    },
  };

  function log(text) {
    console.log('[SERVER] ' + text);
  }

  /** The archive entries the server reads: everything but the client's assets/ (keeps the language file). */
  function serverResources() {
    const r = globalThis.__mcResources;
    if (!r) return null;
    const keep = [];
    let total = 0;
    for (const name in r.index) {
      if (name.startsWith('assets/') && !name.startsWith('assets/minecraft/lang/') && name.indexOf('.mcassetsroot') < 0) continue;
      const e = r.index[name];
      keep.push(name);
      total += e[1];
    }
    const data = new Uint8Array(total);
    const src = new Uint8Array(r.data);
    const index = {};
    let at = 0;
    for (const name of keep) {
      const e = r.index[name];
      data.set(src.subarray(e[0], e[0] + e[1]), at);
      index[name] = [at, e[1]];
      at += e[1];
    }
    return { index, data: data.buffer };
  }

  /**
   * Starts the worker while the player is still on the title screen. Starting Java and loading the
   * data packs takes most of the wait for a world and needs nothing from the world itself. A player
   * who joins a server instead has no use for the worker, so it is dropped then.
   */
  function warmUp() {
    if (!enabled || params.get('warm') === '0') return;
    let idle = 0;
    const timer = setInterval(() => {
      if (!L.enabled || L.requested) { clearInterval(timer); return; }
      const boot = ' ' + ((globalThis.__mc && globalThis.__mc['boot-state']) || '');
      if (!worker) {
        idle = / overlay=null /.test(boot) && /screens\.TitleScreen/.test(boot) ? idle + 1 : 0;
        if (idle < 3) return;
        try {
          L.warming = true;
          ensureWorker();
          log('worker started ahead of the first world');
        } catch (e) {
          L.warming = false;
          clearInterval(timer);
        }
      } else if (/ level=true/.test(boot)) {
        clearInterval(timer);
        log('playing without a local world; worker stopped');
        worker.terminate();
        worker = null;
        L.warming = false;
        L.stage = '';
      }
    }, 500);
  }

  function ensureWorker() {
    if (worker) return;
    const teavm = globalThis.__mcTeaVM;
    const module = (teavm && teavm.module) || globalThis.__mcWasmModule;
    if (!module) throw new Error('server worker: the WebAssembly module is not loaded');
    const base = new URL('native/', location.href);
    worker = new Worker(new URL('server-worker.js' + location.search, base).href);
    L.lastMessageAt = performance.now();
    worker.onmessage = (e) => {
      const m = e.data || {};
      L.lastMessageAt = performance.now();
      switch (m.t) {
        case 'log': log(m.s); break;
        case 'stage':
          L.stage = m.s;
          if (m.s === 'worker-prepared') L.warming = false;
          log('stage ' + m.s);
          if (globalThis.__mcLog) globalThis.__mcLog('REPORT', 'server-stage = ' + m.s);
          break;
        case 'stats':
          L.stats = m.s;
          log(m.s);
          break;
        case 'booted': log('Java started in the worker'); break;
        case 'error':
          console.error('[SERVER] ' + m.s);
          pipe.push(m);
          break;
        case 'ready':
          L.ready = true;
          log('world ready: ' + m.s);
          pipe.push(m);
          break;
        case 'stopped':
          L.ready = false;
          pipe.push(m);
          break;
        case 'save-error':
          if (globalThis.__mcSaves) globalThis.__mcSaves.tell(m.s);
          break;
        default:
          pipe.push(m);
      }
    };
    worker.onerror = (e) => console.error('[SERVER] worker error: ' + (e.message || e));
    const resources = serverResources();
    const runtime = globalThis.__mcRuntimeUrl
      ? new URL(globalThis.__mcRuntimeUrl, location.href).href
      : new URL('minecraft-java-edition-v26.3.wasm-runtime.js', location.href).href;
    // The same copies (and cache-busting versions) of the helpers the page loaded.
    const scripts = ['sched.js', 'heap.js', 'natives.js', 'saves.js', 'split.js'].map((name) => {
      const tag = document.querySelector('script[src*="native/' + name + '"]');
      return tag ? tag.src : new URL(name, base).href;
    });
    const serverDataMiB = resources ? Math.round(resources.data.byteLength / 1048576) : 0;
    worker.postMessage({
      t: 'init',
      module,
      split: globalThis.__mcSplitCode || null,
      runtime,
      scripts,
      resources,
      verbose: !!globalThis.__mcVerbose,
    }, resources ? [resources.data] : []);
    log('worker started (' + serverDataMiB + ' MiB of server data)');
    const queued = pending;
    pending = [];
    for (const [m, transfer] of queued) worker.postMessage(m, transfer || []);
  }

  // A phone may close a page that was left without another word: save the world as it goes.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && worker && L.ready) worker.postMessage({ t: 'save', id: 0 });
  });

  if (phoneLevel.mark) phoneLevel.mark();
  warmUp();
})();
