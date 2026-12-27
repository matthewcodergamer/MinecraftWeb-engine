package org.teavm.classlib.java.net;

import java.io.InterruptedIOException;

/**
 * java.net.SocketTimeoutException. Nothing here throws it, but the search for local games catches it, and
 * Chrome rejects the whole module when a caught class is missing (see TSignatureException).
 */
public class TSocketTimeoutException extends InterruptedIOException {
    public TSocketTimeoutException() {
    }

    public TSocketTimeoutException(String msg) {
        super(msg);
    }
}
