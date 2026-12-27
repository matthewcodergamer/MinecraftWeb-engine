package org.teavm.classlib.java.net;

import java.io.Closeable;
import java.io.IOException;

/** A page can't open a socket. "Open to LAN" asks for a free port with this class and handles that there is none. */
public class TServerSocket implements Closeable {
    public TServerSocket(int port) throws IOException {
        throw new IOException("A browser can't host a server");
    }

    public int getLocalPort() {
        return -1;
    }

    @Override
    public void close() throws IOException {
    }
}
