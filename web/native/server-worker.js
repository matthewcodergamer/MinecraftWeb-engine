// The server worker (?server=worker): a second instance of the game's WebAssembly module that runs
// only the world (mcport.server.WorkerServerMain), so ticking it no longer takes time from the
// page's frames. Started by native/server-link.js, which sends:
//   init  {module, runtime, scripts, resources}: the compiled module, the TeaVM runtime and the
//         native helpers to load, and the server half of the resource archive;
// then forwards world requests and connection bytes, which wait in __mcPipe for the Java side.
'use strict';
// Java's @JSBody snippets were written for the page and name window.* globals; in a worker those
// live on self. parent === self keeps BrowserRuntime from posting stage messages to a parent frame.
self.window = self;
self.parent = self;
self.__mcServerWorker = true;

const pipe = self.__mcPipe = {
  items: [],
  waiters: [],
  push(m) {
    this.items.push(m);
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  },
  send(m, transfer) {
    self.postMessage(m, transfer || []);
  },
};

// Console output (Java's logger and stage reports write there) goes to the page, which prints it
// with a [SERVER] prefix. __mcLog, the page's second log channel, would only repeat it.
const post = (text) => { try { self.postMessage({ t: 'log', id: 0, s: String(text) }); } catch (e) { /* ignore */ } };
self.__mcLog = () => {};
for (const level of ['log', 'info', 'warn', 'error']) {
  const original = console[level];
  console[level] = function () {
    try { post(Array.prototype.map.call(arguments, (x) => (x && x.stack) ? x.stack : String(x)).join(' ')); } catch (e) { /* ignore */ }
    return original.apply(console, arguments);
  };
}
self.addEventListener('error', (e) => post('worker error: ' + (e.message || e) + ' @' + e.filename + ':' + e.lineno));
self.addEventListener('unhandledrejection', (e) => post('worker rejection: ' + (e.reason && e.reason.stack || e.reason)));

let initialized = false;
self.onmessage = (e) => {
  const m = e.data || {};
  if (m.t === 'init') {
    if (!initialized) {
      initialized = true;
      init(m).catch((error) => {
        self.postMessage({ t: 'error', id: 0, s: 'worker init: ' + (error && error.stack || error) });
      });
    }
    return;
  }
  pipe.push(m);
};

async function init(m) {
  self.__mcVerbose = !!m.verbose;
  if (m.resources) {
    self.__mcResources = m.resources;
  }
  for (const url of m.scripts || []) importScripts(url);
  // The worlds in the browser's storage: Java opens them as soon as it runs.
  const storage = self.__mcSaves ? self.__mcSaves.start() : null;
  importScripts(m.runtime);
  // TeaVM.wasmGC.load compiles what it is given; hand it the page's already compiled module.
  const compile = WebAssembly.compile;
  WebAssembly.compile = function (source, options) {
    if (source && source.__mcModule) return Promise.resolve(source.__mcModule);
    return compile.apply(this, arguments);
  };
  if (m.split) self.__mcSplit.install(m.split);
  const teavm = await TeaVM.wasmGC.load({ __mcModule: m.module }, {
    installImports(imports) {
      imports.mcHeap = {
        heapView(addr, len) {
          const heap = globalThis.__mcHeap;
          if (!heap || !heap.buffer) throw new Error('mcHeap buffer is not initialized');
          return new Int8Array(heap.buffer, addr, len);
        },
        isHeapView(view) {
          const heap = globalThis.__mcHeap;
          return !!(heap && heap.buffer && view && view.buffer === heap.buffer);
        },
      };
    },
  });
  WebAssembly.compile = compile;
  self.__mcTeaVM = teavm;
  self.postMessage({ t: 'stage', id: 0, s: 'worker-module-instantiated' });
  // The worker's own JavaScript heap (Chrome exposes performance.memory in workers too).
  if (performance.memory) {
    setInterval(() => {
      const m = performance.memory;
      post('worker heap ' + Math.round(m.usedJSHeapSize / 1048576) + ' MB used, '
        + Math.round(m.totalJSHeapSize / 1048576) + ' MB total');
    }, 30000);
  }
  await storage;
  teavm.exports.main(['server-worker']);
}
