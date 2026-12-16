package mcport.server;

import org.teavm.interop.Async;
import org.teavm.interop.AsyncCallback;
import org.teavm.jso.JSBody;
import org.teavm.jso.JSFunctor;
import org.teavm.jso.JSObject;
import org.teavm.jso.typedarrays.Int8Array;

/**
 * Messages between the page's Java instance and the worker's (?server=worker).
 *
 * <p>Each side's JavaScript glue (web/native/server-link.js on the page, web/native/server-worker.js
 * in the worker) queues incoming messages in {@code globalThis.__mcPipe} and sends outgoing ones
 * with {@code __mcPipe.send}. A message is {@code {t: type, id: connection, buf: bytes, ...}}. Java
 * reads the queue from one fiber per side, which sleeps in {@link #await} while it is empty.</p>
 */
public final class Pipe {
    private Pipe() {
    }

    @JSFunctor
    interface Resume extends JSObject {
        void run();
    }

    /** Suspends the calling fiber until a message is queued or {@code timeoutMs} passes. */
    @Async
    public static native void await(int timeoutMs);

    private static void await(int timeoutMs, AsyncCallback<Void> callback) {
        schedule(timeoutMs, () -> callback.complete(null));
    }

    @JSBody(params = {"ms", "resume"}, script = ""
            + "var p = globalThis.__mcPipe; var done = false, timer = 0;"
            + "var fire = function() { if (done) return; done = true; if (timer) clearTimeout(timer); resume(); };"
            + "if (!p || p.items.length) { Promise.resolve().then(fire); return; }"
            + "p.waiters.push(fire); timer = setTimeout(fire, ms);")
    private static native void schedule(int ms, Resume resume);

    /** The next queued message, or null. */
    @JSBody(script = "var p = globalThis.__mcPipe; return p && p.items.length ? p.items.shift() : null;")
    public static native JSObject take();

    @JSBody(params = "m", script = "return String(m.t || '');")
    public static native String type(JSObject m);

    @JSBody(params = "m", script = "return m.id | 0;")
    public static native int id(JSObject m);

    @JSBody(params = "m", script = "return !!m.v;")
    public static native boolean flag(JSObject m);

    @JSBody(params = {"m", "k"}, script = "return m[k] | 0;")
    public static native int intField(JSObject m, String k);

    @JSBody(params = {"m", "k"}, script = "var v = m[k]; return v == null ? '' : String(v);")
    public static native String field(JSObject m, String k);

    @JSBody(params = {"m", "k"}, script = "var w = m.world; var v = w ? w[k] : undefined; return v == null ? '' : String(v);")
    public static native String worldField(JSObject m, String k);

    /** The message's bytes, copied into a Java array (null when it has none). */
    public static byte[] bytes(JSObject m) {
        Int8Array view = buffer(m);
        return view == null ? null : view.copyToJavaArray();
    }

    @JSBody(params = "m", script = "return m.buf ? new Int8Array(m.buf) : null;")
    private static native Int8Array buffer(JSObject m);

    /** Sends a message without bytes. */
    @JSBody(params = {"t", "id"}, script = "var p = globalThis.__mcPipe; if (p) p.send({t: t, id: id});")
    public static native void send(String type, int id);

    /** Sends a message with a flag value. */
    @JSBody(params = {"t", "id", "v"}, script = "var p = globalThis.__mcPipe; if (p) p.send({t: t, id: id, v: v});")
    public static native void sendFlag(String type, int id, boolean value);

    /** Sends a message with a text value. */
    @JSBody(params = {"t", "id", "s"}, script = "var p = globalThis.__mcPipe; if (p) p.send({t: t, id: id, s: s});")
    public static native void sendText(String type, int id, String text);

    /** Sends bytes; the array's copy is transferred, not cloned. */
    public static void sendBytes(String type, int id, byte[] bytes) {
        sendBuffer(type, id, Int8Array.copyFromJavaArray(bytes));
    }

    @JSBody(params = {"t", "id", "b"}, script = "var p = globalThis.__mcPipe; if (!p) return;"
            + "if (b.byteOffset !== 0 || b.byteLength !== b.buffer.byteLength || b.buffer.resizable) b = b.slice();"
            + "p.send({t: t, id: id, buf: b.buffer}, [b.buffer]);")
    private static native void sendBuffer(String type, int id, Int8Array bytes);

    /** Whether this Java instance runs in the server worker. */
    @JSBody(script = "return !!globalThis.__mcServerWorker;")
    public static native boolean inWorker();
}
