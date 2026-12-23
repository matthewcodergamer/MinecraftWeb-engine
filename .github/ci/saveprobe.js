// Temporary: appended to native/saves.js, logs every storage call and whether Java hears back.
(function () {
  const S = globalThis.__mcSaves, t0 = performance.now();
  const L = (x) => console.log('[SAVEPROBE] ' + Math.round(performance.now() - t0) + ' ' + x);
  L('installed in ' + (globalThis.__mcServerWorker ? 'worker' : 'page'));
  let tx = 0, call = 0;
  const transaction = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (stores, mode) {
    const n = ++tx, at = performance.now();
    const t = transaction.apply(this, arguments);
    if (this.name === 'mc-saves') {
      L('tx' + n + ' ' + mode + ' ' + stores);
      for (const type of ['complete', 'abort', 'error']) t.addEventListener(type, () => L('tx' + n + ' ' + type + ' after ' + Math.round(performance.now() - at)));
    }
    return t;
  };
  for (const name of ['commit', 'list', 'fill', 'lock', 'idle']) {
    const original = S[name];
    S[name] = function () {
      const n = name + ++call;
      if (name !== 'idle' || call < 40) L(n + ' called ' + (name === 'commit' ? 'files ' + arguments[0].files.map((f) => f.p + ':' + f.s) + ' removed ' + arguments[0].remove : [].slice.call(arguments, 0, 2).join(' ').slice(0, 80)));
      const p = original.apply(S, arguments);
      p.then(() => L(n + ' settled'), (e) => L(n + ' failed ' + e));
      const then = p.then;
      p.then = function (ok, bad) {
        return then.call(p, ok && function (v) {
          try { const r = ok(v); L(n + ' heard'); return r; } catch (e) { L(n + ' threw ' + (e && e.stack || e)); throw e; }
        }, bad);
      };
      return p;
    };
  }
  setInterval(() => L('alive, last error "' + S.lastError + '" commits ' + S.commits), 10000);
})();
