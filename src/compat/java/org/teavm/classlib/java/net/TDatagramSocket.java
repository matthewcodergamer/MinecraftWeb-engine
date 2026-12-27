package org.teavm.classlib.java.net;

import java.io.Closeable;
import java.io.IOException;

/** A page can't open a socket. The game announces a world opened to the local network with this class. */
public class TDatagramSocket implements Closeable {
    public TDatagramSocket() throws TSocketException {
        throw new TSocketException("Local network games can't be announced from a browser");
    }

    public void send(TDatagramPacket packet) throws IOException {
        throw new IOException("Not available in a browser");
    }

    @Override
    public void close() {
    }
}
