package org.teavm.classlib.java.net;

import java.io.Closeable;
import java.io.IOException;
import java.net.InetAddress;

/**
 * A page can't open a socket. The multiplayer screen looks for games on the local network with this class
 * and goes on without them when it can't be opened, as on a computer without a network.
 */
public class TMulticastSocket implements Closeable {
    public TMulticastSocket(int port) throws IOException {
        throw new IOException("Local network games can't be found from a browser");
    }

    public void setSoTimeout(int timeout) {
    }

    public void joinGroup(InetAddress address) {
    }

    public void leaveGroup(InetAddress address) {
    }

    public void receive(TDatagramPacket packet) throws IOException {
        throw new IOException("Not available in a browser");
    }

    @Override
    public void close() {
    }
}
