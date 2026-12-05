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
// the client is locked to requestAnimationFrame and the budget is spent, queued
// wake-ups wait until the next frame starts, so the event loop goes idle and the
// browser runs the frame on time. With the default 30 FPS target and an 8 ms
// frame, the background still gets about 22 ms of every 33 ms (two thirds of the
// thread). Pausing never happens mid-frame (a frame may wait on background work),
// in unlocked pacing, or in a hidden tab, and a fallback timer resumes the queue
// after 40 ms whatever happens.
//
// ?sched=off restores the stock behaviour. ?fps=N sets the target (default 30).
(function () {
  'use strict';
  if (globalThis.__mcImmediate || typeof MessageChannel !== 'function') return;
  let params;
  try { params = new URLSearchParams(location.search); } catch (e) { params = new URLSearchParams(''); }
  const off = params.get('sched') === 'off';
  const target = Math.max(10, Math.min(120, Number(params.get('fps')) || 30));
  const period = 1000 / target;

  const queue = new Map();
  let seq = 0;
  let posted = false;
  const ch = new MessageChannel();
  const S = globalThis.__mcSched = {
    off, target, inFrame: false, lastPresent: 0, paused: false, pausedAt: 0,
    pauses: 0, pausedMs: 0, ran: 0, fallback: 0,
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
    const f = globalThis.__mcFrames || {};
    if (f.pacing !== 'raf') return false;
    return now() - S.lastPresent > budgetMs();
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
    if (!queue.size) return;
    if (shouldPause()) {
      if (!S.paused) {
        S.paused = true;
        S.pausedAt = now();
        S.pauses++;
        S.fallback = setTimeout(function () { S.fallback = 0; resume(); }, 40);
      }
      return;
    }
    const it = queue.entries().next().value;
    queue.delete(it[0]);
    S.ran++;
    if (queue.size) kick();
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
    size: function () { return queue.size; },
  };

  // A frame starts in an animation-frame callback when the client is locked to
  // vsync; from there until it presents, background work is never held back.
  if (!off && typeof requestAnimationFrame === 'function') {
    const raf = requestAnimationFrame.bind(globalThis);
    globalThis.requestAnimationFrame = function (cb) {
      return raf(function (t) {
        S.inFrame = true;
        resume();
        return cb(t);
      });
    };
  }

  /** Called by the WebGPU layer once per presented frame. */
  S.onPresent = function () {
    S.inFrame = false;
    S.lastPresent = now();
  };
})();
