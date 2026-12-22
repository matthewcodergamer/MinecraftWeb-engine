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
  // On by default on desktops (?server=page turns it off, ?server=worker forces it). Phones keep
  // the world on the page until the second WebAssembly instance is measured on them.
  const mode = params.get('server');
  // (heap.js's device profile: a Windows laptop with a touch screen is not a phone)
  const phone = !!(globalThis.__mcDevice && globalThis.__mcDevice.mobile);
  const enabled = mode === 'worker' || (mode !== 'page' && !phone && typeof Worker === 'function');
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
    lastMessageAt: 0,
    /** Stops the worker for good (the page then runs worlds itself). */
    terminate() {
      if (worker) { try { worker.terminate(); } catch (e) { /* already gone */ } }
      worker = null;
      L.enabled = false;
      L.ready = false;
    },
    start(folder, user, uuid, view, sim) {
      ensureWorker();
      const world = Object.assign({}, globalThis.__mcWorldRequested || {}, { folder });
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
    const scripts = ['sched.js', 'heap.js', 'natives.js'].map((name) => {
      const tag = document.querySelector('script[src*="native/' + name + '"]');
      return tag ? tag.src : new URL(name, base).href;
    });
    const serverDataMiB = resources ? Math.round(resources.data.byteLength / 1048576) : 0;
    worker.postMessage({
      t: 'init',
      module,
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
})();
