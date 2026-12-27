package org.teavm.classlib.java.net;

import java.net.InetAddress;

/** java.net.DatagramPacket. No socket ever fills or sends one. */
public final class TDatagramPacket {
    private final byte[] data;
    private final int length;
    private final InetAddress address;

    public TDatagramPacket(byte[] data, int length) {
        this(data, length, null, 0);
    }

    public TDatagramPacket(byte[] data, int length, InetAddress address, int port) {
        this.data = data;
        this.length = length;
        this.address = address;
    }

    public byte[] getData() {
        return data;
    }

    public int getOffset() {
        return 0;
    }

    public int getLength() {
        return length;
    }

    public InetAddress getAddress() {
        return address;
    }
}
