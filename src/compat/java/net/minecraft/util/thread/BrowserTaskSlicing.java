package net.minecraft.util.thread;

import net.minecraft.client.Minecraft;
import org.teavm.jso.JSBody;

/**
 * Cooperative time slicing for Minecraft's task loops in the browser.
 *
 * <p>Every Java thread is a TeaVM green thread on the page's single JavaScript
 * thread, and a green thread only gives that thread up when it blocks. The
 * integrated server drains its task queue in {@code runAllTasks()} and in
 * {@code managedBlock(...)} until the next tick is due, so while chunks were
 * streaming in it could hold the page for most of every 50 ms tick and the
 * game would freeze between frames. On the JVM the server thread is simply
 * preempted by the OS scheduler.</p>
 *
 * <p>{@code patches/rules.txt} routes every virtual {@code pollTask()} call to
 * {@link #pollTask}. Before running the next task it checks how long the
 * current browser task has been running and, past {@link #SLICE_MS}, sleeps
 * for zero milliseconds. That is the same suspension a preemption would be:
 * the task order and the work done are unchanged, other fibers and the render
 * loop just get the thread in between. The client's own loop ({@link Minecraft})
 * is never sliced, so a frame is never split in half.</p>
 */
public final class BrowserTaskSlicing {
    /** A slice this long still leaves room for a 30 FPS frame between slices. */
    private static final double SLICE_MS = 8.0;

    private BrowserTaskSlicing() {
    }

    public static boolean pollTask(BlockableEventLoop<?> loop) {
        if (!(loop instanceof Minecraft) && taskElapsedMs() >= SLICE_MS) {
            try {
                Thread.sleep(0L);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }
        return loop.pollTask();
    }

    /**
     * Milliseconds since this browser task first asked. A microtask clears the
     * marker as soon as the task returns to the event loop, so the next task
     * (the next fiber resume) starts a fresh slice.
     */
    @JSBody(script = "var s = globalThis.__mcSlice || (globalThis.__mcSlice = { pending: false, start: 0 });"
            + " var now = performance.now();"
            + " if (!s.pending) { s.pending = true; s.start = now;"
            + " queueMicrotask(function () { s.pending = false; }); }"
            + " return now - s.start;")
    private static native double taskElapsedMs();
}
