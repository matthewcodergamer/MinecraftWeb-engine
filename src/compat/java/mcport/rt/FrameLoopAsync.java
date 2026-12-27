package mcport.rt;

import org.teavm.interop.Async;
import org.teavm.interop.AsyncCallback;
import org.teavm.jso.JSBody;
import org.teavm.jso.JSFunctor;
import org.teavm.jso.JSObject;

/**
 * Isolates the TeaVM async transformation for the browser frame wait from FrameLoop.
 * The callback implementation must be entered by TeaVM before any browser timer can
 * resume the render fiber.
 */
public final class FrameLoopAsync {
    private FrameLoopAsync() {
    }

    @Async
    public static native void waitForNextFrame(boolean vsync);

    private static void waitForNextFrame(boolean vsync, AsyncCallback<Void> callback) {
        boolean trace = BrowserRuntime.verbose();
        if (trace) {
            BrowserRuntime.report("trace", "frame-loop-schedule-requested");
        }
        schedule(vsync, () -> {
            if (trace) {
                BrowserRuntime.report("trace", "frame-loop-resume-callback");
            }
            callback.complete(null);
        });
    }

    @JSFunctor
    interface Resume extends JSObject {
        void run();
    }

    /**
     * Schedules the next Java frame.
     *
     * <p>Fast frames stay locked to {@code requestAnimationFrame}. A frame that
     * already uses most of a 60 Hz interval cannot make the next vsync, and
     * waiting for it only added the rest of that interval: a 20 ms frame was
     * shown every 33 ms and a 34 ms frame every 50 ms, which is what pinned a
     * CPU-bound laptop to 20 FPS instead of ~30. Slow frames therefore start
     * the next one straight away (a MessageChannel task, which the browser
     * interleaves with rendering and with the worker fibers' timers) and the
     * compositor shows each canvas update at its next vblank. Hysteresis
     * (unlock above 15 ms, relock below 12 ms) keeps the mode from flapping.
     * {@code ?pacing=vsync} restores the old always-RAF behaviour for A/B runs.
     * The RAF stall fallback timer is now cleared once the frame resumes.</p>
     *
     * <p>An unlocked frame that starts straight away still has to share the
     * thread: the integrated server and the chunk workers run in time slices
     * between frames. When any of them is waiting to run, the next frame starts
     * after a gap of half the last frame's work (2-20 ms), so a busy server
     * keeps about a third of the thread instead of one slice per frame; when
     * nothing is waiting the frame starts immediately. The queue of those slices
     * (web/native/sched.js) starts the frame itself once the gap is over, because
     * the browser can leave a due timer behind many queued slices.</p>
     */
    @JSBody(params = {"vsync", "resume"}, script = ""
            + "var done = false, timer = 0; var finish = function(source) { if (done) return; done = true;"
            + " if (timer) { clearTimeout(timer); timer = 0; }"
            + " if (source === 'raf-fallback') console.warn('[FRAME_LOOP] RAF stalled; resumed via fallback');"
            + " var f = window.__mcFrames; if (f) { f.resumeAt = performance.now(); f.pacing = source; }"
            + " resume(); };"
            + "var mode = window.__mcPacing;"
            + "if (mode === undefined) { try { mode = new URLSearchParams(location.search).get('pacing') || 'auto'; }"
            + " catch (e) { mode = 'auto'; } window.__mcPacing = mode; }"
            + "var fs = window.__mcFrames || {}; var work = fs.workAvg || 0;"
            + "if (mode === 'vsync') fs.unlocked = false;"
            + "else if (fs.unlocked) { if (work < 12) fs.unlocked = false; }"
            + "else if (work > 15) fs.unlocked = true;"
            + "if (document.hidden || (vsync && !fs.unlocked)) {"
            + " try { requestAnimationFrame(function() { finish('raf'); }); }"
            + " catch (e) { console.warn('[FRAME_LOOP] RAF unavailable', e); }"
            + " timer = setTimeout(function() { finish('raf-fallback'); }, 250); return; }"
            + "var imm = globalThis.__mcImmediate;"
            + "if (vsync && imm && imm.size && imm.size() > 0) {"
            + " var gap = Math.min(20, Math.max(2, work * 0.5));"
            + " timer = setTimeout(function() { timer = 0; finish('unlocked-shared'); }, gap);"
            + " if (imm.at) imm.at(gap, function() { finish('unlocked-shared'); }); return; }"
            + "var ch = window.__mcFrameChannel || (window.__mcFrameChannel = new MessageChannel());"
            + "ch.port1.onmessage = function() { finish(vsync ? 'unlocked' : 'message-channel'); };"
            + " ch.port2.postMessage(0);")
    private static native void schedule(boolean vsync, Resume resume);
}
