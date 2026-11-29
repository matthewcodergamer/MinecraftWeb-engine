package mcport.gpu.webgpu;

import com.mojang.renderpearl.api.commands.GpuFence;
import mcport.rt.FrameProfiler;
import org.teavm.jso.JSBody;

/** Signalled when all GPU work submitted before its creation has completed (queue.onSubmittedWorkDone). */
class WebGpuFence implements GpuFence {
    private final int id;
    private boolean closed;

    WebGpuFence() {
        this.id = WG.createFence();
    }

    @Override
    public void close() {
        if (!closed) {
            closed = true;
            WG.destroyFence(id);
        }
    }

    @Override
    public boolean awaitCompletion(long timeoutNS) {
        if (WG.fenceDone(id)) {
            return true;
        }
        // RenderSystem uses timeoutNS == 0 as a non-blocking poll.
        if (timeoutNS == 0) {
            return false;
        }

        // Do not resume a TeaVM @Async continuation from the WebGPU Promise
        // callback. That path can strand the Render thread inside TeaVM's
        // monitor-notification machinery. Poll the JS-side completion flag
        // while yielding the green thread so the browser event loop can settle
        // queue.onSubmittedWorkDone() and update it.
        long started = System.nanoTime();
        try {
            while (!WG.fenceDone(id)) {
                if (timeoutNS > 0 && System.nanoTime() - started >= timeoutNS) {
                    return false;
                }
                try {
                    Thread.sleep(1L);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return false;
                }
            }
            return true;
        } finally {
            long waited = System.nanoTime() - started;
            FrameProfiler.fenceWait(waited);
            probe(waited / 1.0e6);
        }
    }

    /**
     * Diagnostics: which vanilla call sites block on the GPU and for how long.
     * The wasm name section keeps Java method names in JS stacks, so the top
     * Minecraft frames identify the caller. Logged every 20 s as [FENCE_WAIT].
     */
    @JSBody(params = "ms", script = ""
            + "var p = globalThis.__mcFenceProbe || (globalThis.__mcFenceProbe = {n: 0, ms: 0, stacks: {}, last: 0});"
            + "p.n++; p.ms += ms;"
            + "if (p.n <= 400 || (p.n & 31) === 0) {"
            + " var lim = Error.stackTraceLimit; Error.stackTraceLimit = 40; var st = String(new Error().stack || '');"
            + " Error.stackTraceLimit = lim;"
            + " var key = st.split('\\n').filter(function (l) { return /net\\.minecraft|com\\.mojang/.test(l); })"
            + "  .slice(0, 5).map(function (l) { return l.trim().replace(/^at /, '').replace(/ \\(.*$/, ''); }).join(' <- ');"
            + " var e = p.stacks[key] || (p.stacks[key] = {n: 0, ms: 0}); e.n++; e.ms += ms; }"
            + "var now = performance.now(); if (now - p.last > 20000) { p.last = now;"
            + " var top = Object.keys(p.stacks).map(function (k) { return [Math.round(p.stacks[k].ms), p.stacks[k].n, k]; })"
            + "  .sort(function (a, b) { return b[0] - a[0]; }).slice(0, 4);"
            + " console.log('[FENCE_WAIT] waits=' + p.n + ' totalMs=' + Math.round(p.ms) + ' top=' + JSON.stringify(top)); }")
    private static native void probe(double ms);
}
