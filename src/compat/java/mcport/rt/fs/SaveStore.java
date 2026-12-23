package mcport.rt.fs;

import org.teavm.interop.Async;
import org.teavm.interop.AsyncCallback;
import org.teavm.jso.JSBody;
import org.teavm.jso.JSFunctor;
import org.teavm.jso.JSObject;
import org.teavm.jso.typedarrays.Int8Array;

/** Java's side of web/native/saves.js, which keeps files in the browser's IndexedDB. */
final class SaveStore {
    private SaveStore() {
    }

    @JSFunctor
    interface Done extends JSObject {
        void call(JSObject result);
    }

    @JSFunctor
    interface Finished extends JSObject {
        void call(boolean ok);
    }

    /** Whether the browser's storage could be opened. */
    @JSBody(script = "var s = globalThis.__mcSaves; return !!(s && s.ok);")
    static native boolean available();

    /** The files saves.js read while the page was loading (once), or null. */
    @JSBody(script = "var s = globalThis.__mcSaves; if (!s) return null; var b = s.booted; s.booted = null; return b || null;")
    static native JSObject takeBooted();

    /** The stored files under a prefix; {@code listing}: with the contents the world list shows. */
    @Async
    static native JSObject list(String prefix, boolean listing);

    private static void list(String prefix, boolean listing, AsyncCallback<JSObject> callback) {
        listLater(prefix, listing, callback::complete);
    }

    @JSBody(params = {"prefix", "listing", "done"}, script = "globalThis.__mcSaves.list(prefix, listing)"
            + ".then(done, function (e) { globalThis.__mcSaves.failed('read', e); done(null); });")
    private static native void listLater(String prefix, boolean listing, Done done);

    /** Contents of records {@code from..to} of a list; fills in their blocks. False if that failed. */
    @Async
    static native boolean fill(JSObject records, int from, int to);

    private static void fill(JSObject records, int from, int to, AsyncCallback<Boolean> callback) {
        fillLater(records, from, to, callback::complete);
    }

    @JSBody(params = {"records", "from", "to", "done"}, script = "globalThis.__mcSaves.fill(records.slice(from, to))"
            + ".then(function () { done(true); }, function (e) { globalThis.__mcSaves.failed('read', e); done(false); });")
    private static native void fillLater(JSObject records, int from, int to, Finished done);

    /** A list of one file whose size is already known, for {@link #fill}. */
    @JSBody(params = {"path", "size"}, script = "return [{p: path, s: size, m: 0}];")
    static native JSObject record(String path, int size);

    @JSBody(params = "text", script = "globalThis.__mcSaves.tell(text);")
    static native void tell(String text);

    @JSBody(params = "records", script = "return records.length;")
    static native int count(JSObject records);

    @JSBody(params = {"records", "i"}, script = "return records[i].p;")
    static native String path(JSObject records, int i);

    @JSBody(params = {"records", "i"}, script = "return records[i].s | 0;")
    static native int size(JSObject records, int i);

    @JSBody(params = {"records", "i"}, script = "return +records[i].m || 0;")
    static native double modified(JSObject records, int i);

    @JSBody(params = {"records", "i"}, script = "return !!records[i].b;")
    static native boolean hasBlocks(JSObject records, int i);

    @JSBody(params = {"records", "i", "k"}, script = "var b = records[i].b[k]; return b ? new Int8Array(b.buffer || b, b.byteOffset || 0, b.byteLength) : null;")
    static native Int8Array block(JSObject records, int i, int k);

    /** Lets go of a record's contents once Java has its own copy. */
    @JSBody(params = {"records", "i"}, script = "records[i].b = null;")
    static native void drop(JSObject records, int i);

    // ---- writing: one batch is one database transaction ------------------------------------

    @JSBody(script = "return {remove: [], blocks: [], trim: [], files: []};")
    static native JSObject batch();

    @JSBody(params = {"batch", "path"}, script = "batch.remove.push(path);")
    static native void remove(JSObject batch, String path);

    @JSBody(params = {"batch", "path", "i", "data"}, script = "batch.blocks.push([path, i, data]);")
    static native void putBlock(JSObject batch, String path, int index, Int8Array data);

    /** Blocks from {@code count} on are no longer part of the file. */
    @JSBody(params = {"batch", "path", "count"}, script = "batch.trim.push([path, count]);")
    static native void trim(JSObject batch, String path, int count);

    @JSBody(params = {"batch", "path", "size", "modified"}, script = "batch.files.push({p: path, s: size, m: modified});")
    static native void putFile(JSObject batch, String path, int size, double modified);

    /** Writes the batch after all earlier ones; true once the browser has it. */
    @Async
    static native boolean commit(JSObject batch, boolean strict);

    private static void commit(JSObject batch, boolean strict, AsyncCallback<Boolean> callback) {
        commitLater(batch, strict, callback::complete);
    }

    @JSBody(params = {"batch", "strict", "done"}, script = "globalThis.__mcSaves.commit(batch, strict)"
            + ".then(function () { done(true); }, function (e) { globalThis.__mcSaves.failed('write', e); done(false); });")
    private static native void commitLater(JSObject batch, boolean strict, Finished done);

    // ---- one tab per world -----------------------------------------------------------------

    /** Claims a world for this side (page or worker) of this tab. */
    @Async
    static native boolean lock(String folder, int waitMs);

    private static void lock(String folder, int waitMs, AsyncCallback<Boolean> callback) {
        lockLater(folder, waitMs, callback::complete);
    }

    @JSBody(params = {"folder", "ms", "done"}, script = "globalThis.__mcSaves.lock(folder, ms).then(done);")
    private static native void lockLater(String folder, int waitMs, Finished done);

    @JSBody(params = "folder", script = "globalThis.__mcSaves.unlock(folder);")
    static native void unlock(String folder);

    @JSBody(script = "return typeof document !== 'undefined' && document.hidden;")
    static native boolean hidden();

    /** Ends the sleep of {@link #idle} now. */
    @JSBody(script = "globalThis.__mcSaves.wake();")
    static native void wake();

    /** Sleeps, but wakes early when the page goes to the background. */
    @Async
    static native void idle(int ms);

    private static void idle(int ms, AsyncCallback<Void> callback) {
        idleLater(ms, ok -> callback.complete(null));
    }

    @JSBody(params = {"ms", "done"}, script = "globalThis.__mcSaves.idle(ms).then(function () { done(true); });")
    private static native void idleLater(int ms, Finished done);
}
