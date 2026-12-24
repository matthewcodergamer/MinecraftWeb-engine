// Temporary: where the time between two pictures goes when the world runs on the page.
(function () {
  if (!/play\.html/.test(location.pathname)) return;
  const now = () => performance.now();
  const T = { frames: [], cur: null, ended: 0, tasks: 0, taskMs: 0, long: 0, client: false, stacks: new Map(), order: [] };
  globalThis.__fw = T;
  const fr = { count: 0, last: now(), fps: 0, frameMs: 0 };
  let resumeAt = 0;
  const box = (extra) => Object.assign({ tasks: 0, taskMs: 0, long: 0, client: 0 }, extra);
  let gap = box({ at: now() });
  const clientOn = () => { T.client = true; queueMicrotask(() => { T.client = false; }); };
  Object.defineProperty(fr, 'resumeAt', { enumerable: true, get: () => resumeAt, set: (v) => {
    resumeAt = v; const t = now();
    if (v) { gap.ms = t - gap.at; gap.pacing = ''; T.before = gap; gap = box({ at: t, inFrame: true }); clientOn(); }
    else { gap.ms = t - gap.at; if (T.before) T.frames.push([T.before, gap, fr.pacing]); gap = box({ at: t }); }
  } });
  globalThis.__mcFrames = fr;
  const stack = (what) => {
    if (T.stacks.size > 400) return;
    const lines = String(new Error().stack).split('\n').map((l) => (l.match(/at ([^ ]+)/) || [])[1] || '').filter((n) => /[.:]/.test(n) && !/^http|runtime\.Fiber|EventQueue|js-to|^Object\.|framewait|@caller/.test(n));
    const key = what + ' ' + lines.slice(0, 14).map((n) => n.split('.').slice(-1)[0]).join(' < ');
    T.stacks.set(key, (T.stacks.get(key) || 0) + 1);
  };
  let imm;
  Object.defineProperty(globalThis, '__mcImmediate', { configurable: true, get: () => imm, set: (v) => {
    const post = v.post.bind(v);
    imm = { cancel: v.cancel.bind(v), size: v.size.bind(v), post(fn, high) {
      const mine = T.client && gap.inFrame, asked = now();
      if (mine) { gap.client++; stack('post'); }
      return post(() => {
        const s = now();
        if (mine) { gap.waited = (gap.waited || 0) + s - asked; clientOn(); }
        fn();
        const d = now() - s; gap.tasks++; gap.taskMs += d; if (d > gap.long) gap.long = d;
      }, high);
    } };
  } });
  const st = globalThis.setTimeout.bind(globalThis);
  globalThis.setTimeout = function (f, ms, ...rest) {
    if (T.client && gap.inFrame) { gap.client++; stack('timer ' + Math.round(ms)); }
    if (typeof f !== 'function') return st(f, ms, ...rest);
    return st(function () { const s = now(); f.apply(this, arguments); const d = now() - s; gap.tasks++; gap.taskMs += d; if (d > gap.long) gap.long = d; }, ms, ...rest);
  };
  const r = (x) => Math.round(x || 0);
  st(function tick() {
    const world = / level=true/.test(' ' + ((globalThis.__mc && globalThis.__mc['boot-state']) || ''));
    const list = T.frames.splice(0);
    if (world && list.length) {
      const sum = (i, k) => r(list.reduce((s, f) => s + (f[i][k] || 0), 0));
      const max = (i, k) => r(Math.max(...list.map((f) => f[i][k] || 0)));
      console.warn(`FRAMEWAIT 5s frames=${list.length} | between: ${sum(0, 'ms')} ms, longest ${max(0, 'ms')}, tasks ${sum(0, 'tasks')} (${sum(0, 'taskMs')} ms, longest ${max(0, 'long')})`
        + ` | in frame: ${sum(1, 'ms')} ms, longest ${max(1, 'ms')}, other tasks ${sum(1, 'tasks')} (${sum(1, 'taskMs')} ms, longest ${max(1, 'long')}), own waits ${sum(1, 'client')} (${sum(1, 'waited')} ms)`);
      const worst = list.slice().sort((a, b) => b[0].ms + b[1].ms - a[0].ms - a[1].ms).slice(0, 3);
      for (const [a, b, p] of worst) if (a.ms + b.ms > 300) console.warn(`FRAMEWAIT   gap ${r(a.ms + b.ms)}: between ${r(a.ms)} (${a.tasks} tasks, ${r(a.taskMs)} ms, longest ${r(a.long)}) ${p}; in frame ${r(b.ms)} (${b.tasks} other tasks, ${r(b.taskMs)} ms, longest ${r(b.long)}, own waits ${b.client} ${r(b.waited)} ms)`);
      for (const [k, n] of [...T.stacks].sort((a, b) => b[1] - a[1]).slice(0, 4)) console.warn(`FRAMEWAIT   stack x${n} ${k}`);
      T.stacks.clear();
    }
    st(tick, 5000);
  }, 5000);
})();
