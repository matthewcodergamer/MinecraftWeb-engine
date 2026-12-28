// Which files of the archive the game reads, and when (temporary).
(() => {
  const reads = [[], [], []]; let phase = 0, r = null;
  Object.defineProperty(window, '__mcResources', {
    configurable: true, get: () => r,
    set(v) {
      const index = v.index;
      r = { data: v.data, index: new Proxy(index, { get(t, k) { const e = t[k]; if (!e || e.seen) return e; const at = e[0]; e.seen = 1; Object.defineProperty(e, 0, { get() { reads[phase].push(k); return at; }, enumerable: true }); return e; } }) };
      const top = (n) => n.split('/').slice(0, n.startsWith('assets/minecraft/') || n.startsWith('data/minecraft/') ? 3 : 2).join('/');
      const sum = (names) => { const o = {}; for (const n of names) { const e = index[n], g = o[top(n)] = o[top(n)] || [0, 0]; g[0]++; g[1] += e[1]; } return Object.entries(o).sort((a, b) => b[1][1] - a[1][1]).slice(0, 26).map(([k, v]) => k + ' ' + v[0] + ' files ' + (v[1] / 1048576).toFixed(2) + ' MB').join(' | '); };
      console.log('[READS] archive: ' + sum(Object.keys(index)));
      let ready = 0;
      const timer = setInterval(() => {
        const stage = (parent.__mc || {}).javaStage || (window.__mc || {}).javaStage;
        if (!phase && /TitleScreen/.test(String((window.__mc || {})['boot-state']))) phase = 1;
        if (phase < 2 && stage === 'world-level-and-player-ready') { phase = 2; ready = performance.now(); }
        if (ready && performance.now() - ready > 30000) {
          clearInterval(timer);
          ['while loading', 'title to world', 'in the world'].forEach((n, i) => console.log('[READS] ' + n + ' (' + reads[i].length + ' reads): ' + sum(new Set(reads[i]))));
          const early = new Set(reads[0]), late = new Set([...reads[1], ...reads[2]]);
          console.log('[READS] assets read after loading: ' + [...late].filter((n) => n.startsWith('assets/')).slice(0, 60).join(' '));
          console.log('[READS] icu files read: ' + [...early, ...late].filter((n) => n.startsWith('com/')).map((n) => n.replace('com/ibm/icu/impl/data/', '') + ' ' + index[n][1]).join(', '));
          console.log('[READS] realms: ' + Object.keys(index).filter((n) => n.startsWith('assets/realms') || n.startsWith('assets/indexes')).map((n) => n + ' ' + index[n][1] + (early.has(n) || late.has(n) ? ' READ' : '')).join(', '));
          console.log('[READS] icu kinds: ' + JSON.stringify(Object.keys(index).filter((n) => n.startsWith('com/ibm')).reduce((o, n) => { const k = n.split('/').slice(5, -1).join('/') + '/*.' + n.split('.').pop(); (o[k] = o[k] || [0, 0])[0]++; o[k][1] += index[n][1]; return o; }, {})));
          console.log('[READS] never read: ' + sum(Object.keys(index).filter((n) => !early.has(n) && !late.has(n))));
        }
      }, 50);
    } });
})();
try { sessionStorage.setItem('mw_play_pass', String(Date.now())); } catch (e) {}
