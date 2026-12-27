// Frame-aware scheduler for the Java green threads' zero-delay wake-ups.
//
// Every Java thread in the TeaVM build is a fiber on this one JavaScript thread.
// The integrated server, the chunk workers and the client take turns; a fiber
// that yields with no delay is resumed through globalThis.__mcImmediate (the
// patched TeaVM runtime uses this object when it exists, see
// scripts/patch_teavm_wasm_runtime.py). The stock version posts each wake-up as
// a MessageChannel task straight away. While the world loads or the player
// walks, the background fibers always have work, the task queue never drains,
// and Chrome keeps putting off the next animation frame: on an M2 Pro the frame
// itself took 8 ms and the GPU 7 ms, yet frames arrived every 55-80 ms.
//
// This version gives background work a budget after each presented frame. When
// the budget is spent, queued wake-ups wait until the next frame starts, so the
// event loop goes idle and the browser runs the frame on time. With the default 30 FPS target and an 8 ms
// frame, the background still gets about 22 ms of every 33 ms (two thirds of the
// thread). Pausing never happens mid-frame (a frame may wait on background work)
// or in a hidden tab, and work is held at most one frame period: when frames are
// not flowing (a world loading, the client waiting on the server) nothing is held.
//
// ?sched=off restores the stock behaviour. ?fps=N sets the target (default 30).
(function () {
  'use strict';
  // ?pacing=unlocked: frames never wait for the display refresh, like the game's own
  // VSync OFF. FrameLoopAsync relocks to requestAnimationFrame whenever a frame's work
  // falls under 12 ms; here the flag it uses can only be set, never cleared. On the
  // headless virtual Macs used for recordings the browser composites without a real
  // display, and a vsync-locked frame waited ~32 ms with the CPU 79% idle.
  try {
    if (new URLSearchParams(location.search).get('pacing') === 'unlocked' && !globalThis.__mcFrames) {
      const fr = { count: 0, last: performance.now(), fps: 0, frameMs: 0 };
      Object.defineProperty(fr, 'unlocked', { enumerable: true, get: function () { return true; }, set: function () {} });
      globalThis.__mcFrames = fr;
      globalThis.__mcPacing = 'unlocked';
    }
  } catch (e) { /* no URL: keep the default pacing */ }
  if (globalThis.__mcImmediate || typeof MessageChannel !== 'function') return;
  let params;
  try { params = new URLSearchParams(location.search); } catch (e) { params = new URLSearchParams(''); }
  // Off by default: on an M2 Pro it made walking slower (41 -> 72 ms); ?sched=on to test.
  const off = params.get('sched') !== 'on';
  const target = Math.max(10, Math.min(120, Number(params.get('fps')) || 30));
  const period = 1000 / target;

  const queue = new Map();
  // The next frame, when it waits for a moment while others work (FrameLoopAsync). Its timer alone
  // is not enough: while background work is always queued, the browser may run many of these tasks
  // before a timer that is already due. So the first task after that moment is the frame.
  let due = null;
  let seq = 0;
  let posted = false;
  const ch = new MessageChannel();
  const S = globalThis.__mcSched = {
    off, target, inFrame: false, lastPresent: 0, paused: false, pausedAt: 0,
    pauses: 0, pausedMs: 0, ran: 0, dueRan: 0, fallback: 0,
  };

  function now() { return performance.now(); }

  function budgetMs() {
    const f = globalThis.__mcFrames || {};
    const work = Number(f.workAvg) || 0;
    // Room left in the frame period after the frame's own work and a 3 ms margin,
    // but never less than a third of the frame's work (a slow machine's server
    // must keep running) or 3 ms.
    return Math.max(3, 0.35 * work, period - work - 3);
  }

  function shouldPause() {
    if (off || S.inFrame || !S.lastPresent) return false;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
    // Hold work back only while frames are flowing: from the end of the budget
    // until one frame period later. If no frame has come by then, the client is
    // busy with something else (loading a world, waiting on the server) and
    // holding the queue would only slow that down.
    const elapsed = now() - S.lastPresent;
    const budget = budgetMs();
    return elapsed > budget && elapsed < budget + period;
  }

  function holdLeftMs() {
    return Math.max(1, S.lastPresent + budgetMs() + period - now());
  }

  function kick() {
    if (posted || !queue.size) return;
    posted = true;
    ch.port2.postMessage(0);
  }

  function resume() {
    if (!S.paused) return;
    S.paused = false;
    S.pausedMs += now() - S.pausedAt;
    if (S.fallback) { clearTimeout(S.fallback); S.fallback = 0; }
    kick();
  }

  ch.port1.onmessage = function () {
    posted = false;
    if (due && now() >= due.at) {
      const run = due.run;
      due = null;
      S.dueRan++;
      kick();
      run();
      return;
    }
    if (!queue.size) return;
    if (shouldPause()) {
      if (!S.paused) {
        S.paused = true;
        S.pausedAt = now();
        S.pauses++;
        S.fallback = setTimeout(function () { S.fallback = 0; resume(); }, holdLeftMs());
      }
      return;
    }
    const it = queue.entries().next().value;
    queue.delete(it[0]);
    S.ran++;
    kick();
    it[1]();
  };

  globalThis.__mcImmediate = {
    post: function (fn) {
      const id = -(++seq);
      queue.set(id, fn);
      if (!S.paused) kick();
      return id;
    },
    cancel: function (id) { queue.delete(id); },
    /** Runs fn after ms, between two queued tasks. The caller sets a timer too: with nothing queued this never runs. */
    at: function (ms, fn) { due = { at: now() + ms, run: fn }; },
    size: function () { return queue.size; },
  };

  // Frame boundaries come from the Java frame loop itself: FrameLoopAsync sets
  // __mcFrames.resumeAt when it resumes the client for a new frame (whatever the
  // pacing: animation frame, timer or message), and FrameLoop.frameStats clears
  // it when the frame ends. The object is created here, with the fields
  // FrameLoop would create, so those writes can be observed.
  if (!off && !globalThis.__mcFrames) {
    let resumeAt = 0;
    const frames = { count: 0, last: now(), fps: 0, frameMs: 0 };
    Object.defineProperty(frames, 'resumeAt', {
      enumerable: true,
      get: function () { return resumeAt; },
      set: function (v) {
        resumeAt = v;
        if (v) { S.inFrame = true; resume(); } else { S.inFrame = false; }
      },
    });
    globalThis.__mcFrames = frames;
  }

  /** Called by the WebGPU layer once per presented frame. */
  S.onPresent = function () {
    S.inFrame = false;
    S.lastPresent = now();
  };
})();
