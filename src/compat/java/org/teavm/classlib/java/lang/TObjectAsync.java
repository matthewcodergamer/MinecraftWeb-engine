package org.teavm.classlib.java.lang;

import org.teavm.interop.Async;
import org.teavm.interop.AsyncCallback;

/**
 * Entering a contended monitor. The async pair lives outside java.lang.Object because Wasm GC lowers
 * that class specially; for the same reason only TObject itself may read {@code TObject.monitor}.
 */
final class TObjectAsync {
    private TObjectAsync() {
    }

    @Async
    static native void monitorEnterWait(TObject object, int count);

    static void monitorEnterWait(TObject object, int count, AsyncCallback<Void> callback) {
        TObject.monitorEnterWait(object, count, callback);
    }
}
