package mcport.gpu.webgpu;

import org.teavm.interop.Async;
import org.teavm.interop.AsyncCallback;
import org.teavm.jso.JSBody;
import org.teavm.jso.JSFunctor;
import org.teavm.jso.JSObject;

/**
 * Event-driven wait for a WebGPU fence.
 *
 * <p>{@link WebGpuFence#awaitCompletion} used to poll the fence with
 * {@code Thread.sleep(1)}. In the browser that is a 1 ms timer, which repeated
 * timers clamp to 4 ms, and every sleep also handed the thread to the
 * integrated server and chunk workers for their 5-8 ms slices. A frame that
 * waited on the GPU therefore lost several milliseconds per poll while the
 * page sat idle. This wait suspends the render fiber until
 * {@code queue.onSubmittedWorkDone()} settles and resumes it from a fresh
 * MessageChannel task, the same way {@code FrameLoopAsync} resumes frames
 * (never from inside the Promise callback, which could strand the fiber in
 * TeaVM's monitor machinery).</p>
 */
final class WebGpuFenceAsync {
    private WebGpuFenceAsync() {
    }

    @Async
    static native void waitDone(int id);

    private static void waitDone(int id, AsyncCallback<Void> callback) {
        whenDone(id, () -> callback.complete(null));
    }

    @JSFunctor
    interface Resume extends JSObject {
        void run();
    }

    @JSBody(params = {"id", "resume"}, script = ""
            + "var q = window.__mcFenceWake;"
            + "if (!q) { q = window.__mcFenceWake = { list: [], ch: new MessageChannel() };"
            + " q.ch.port1.onmessage = function() { var l = q.list; q.list = []; for (var i = 0; i < l.length; i++) l[i](); }; }"
            + "var wake = function() { q.list.push(resume); if (q.list.length === 1) q.ch.port2.postMessage(0); };"
            + "var G = window.__mcGPU; var p;"
            + "try { p = G && G.fencePromise ? G.fencePromise(id) : null; } catch (e) { p = null; }"
            + "if (!p || typeof p.then !== 'function') { wake(); return; }"
            + "var t = setTimeout(wake, 1000);"
            + "p.then(function() { clearTimeout(t); wake(); }, function() { clearTimeout(t); wake(); });")
    private static native void whenDone(int id, Resume resume);

    @JSBody(script = "try { return new URLSearchParams(location.search).get('fencewait') === 'poll'; }"
            + " catch (e) { return false; }")
    static native boolean pollRequested();
}
