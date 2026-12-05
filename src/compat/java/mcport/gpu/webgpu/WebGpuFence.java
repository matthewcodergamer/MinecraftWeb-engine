package mcport.gpu.webgpu;

import com.mojang.renderpearl.api.commands.GpuFence;

/** Signalled when all GPU work submitted before its creation has completed (queue.onSubmittedWorkDone). */
class WebGpuFence implements GpuFence {
    /** ?fencewait=poll restores the old 1 ms polling wait (A/B runs). */
    private static final boolean POLL_ONLY = WebGpuFenceAsync.pollRequested();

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

        // Waits of 2 ms or longer (the frame-in-flight limit) suspend until the GPU signals
        // completion instead of polling on clamped 1 ms timers. A wake-up that
        // finds the fence still pending (or the 1 s safety timer) falls through to
        // the polling loop below.
        if ((timeoutNS < 0 || timeoutNS >= 2_000_000L) && !POLL_ONLY) {
            for (int i = 0; i < 4 && !WG.fenceDone(id); i++) {
                WebGpuFenceAsync.waitDone(id);
            }
            if (WG.fenceDone(id)) {
                return true;
            }
        }

        // Do not resume a TeaVM @Async continuation from the WebGPU Promise
        // callback. That path can strand the Render thread inside TeaVM's
        // monitor-notification machinery. Poll the JS-side completion flag
        // while yielding the green thread so the browser event loop can settle
        // queue.onSubmittedWorkDone() and update it.
        long started = System.nanoTime();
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
    }
}
