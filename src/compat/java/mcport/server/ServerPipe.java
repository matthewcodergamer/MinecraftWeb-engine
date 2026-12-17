package mcport.server;

import io.netty.bootstrap.Bootstrap;
import io.netty.bootstrap.ServerBootstrap;
import io.netty.buffer.Unpooled;
import io.netty.channel.Channel;
import io.netty.channel.ChannelFuture;
import io.netty.channel.ChannelInitializer;
import io.netty.channel.ChannelPipeline;
import io.netty.channel.local.LocalAddress;
import io.netty.channel.local.LocalChannel;
import io.netty.channel.local.LocalServerChannel;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import net.minecraft.network.Connection;
import net.minecraft.network.protocol.PacketFlow;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.network.EventLoopGroupHolder;
import net.minecraft.server.network.ServerHandshakePacketListenerImpl;

/**
 * Worker end of the client connections. The server listens on a local Netty channel with the same
 * pipeline as its TCP listener (serialized packets, ServerHandshakePacketListenerImpl), and each
 * connection the page opens is a local channel into that listener whose other end is the page.
 */
final class ServerPipe {
    private static LocalAddress address;
    private static Channel listener;
    private static final Map<Integer, Channel> PIPES = new HashMap<>();

    private ServerPipe() {
    }

    static void log(String text) {
        Pipe.sendText("log", 0, text);
    }

    static void listen(MinecraftServer server) {
        ChannelFuture bound = new ServerBootstrap()
                .channel(LocalServerChannel.class)
                .childHandler(new ChannelInitializer<Channel>() {
                    @Override
                    protected void initChannel(Channel channel) {
                        ChannelPipeline pipeline = channel.pipeline();
                        Connection.configureSerialization(pipeline, PacketFlow.SERVERBOUND, false, null);
                        Connection connection = new Connection(PacketFlow.SERVERBOUND);
                        connection.configurePacketHandler(pipeline);
                        connection.setListenerForServerboundHandshake(new ServerHandshakePacketListenerImpl(server, connection));
                        List<Connection> connections = server.getConnection().getConnections();
                        synchronized (connections) {
                            connections.add(connection);
                        }
                    }
                })
                .group(EventLoopGroupHolder.local().eventLoopGroup())
                .localAddress(LocalAddress.ANY)
                .bind()
                .syncUninterruptibly();
        listener = bound.channel();
        address = (LocalAddress) listener.localAddress();
    }

    static boolean listening() {
        return address != null;
    }

    static void open(int id) {
        if (address == null) {
            Pipe.send("close", id);
            return;
        }
        // A named local address, so the server's end of this connection is not taken for an
        // in-process memory connection (WorkerLink.isMemoryConnection).
        Channel channel = new Bootstrap()
                .group(EventLoopGroupHolder.local().eventLoopGroup())
                .channel(LocalChannel.class)
                .handler(new PipeHandler(id))
                .localAddress(new LocalAddress(WorkerLink.PIPE_PREFIX + "-" + id))
                .connect(address)
                .syncUninterruptibly()
                .channel();
        PIPES.put(id, channel);
    }

    static void data(int id, byte[] bytes) {
        Channel channel = PIPES.get(id);
        if (channel != null && bytes != null) {
            channel.writeAndFlush(Unpooled.wrappedBuffer(bytes));
        }
    }

    static void close(int id) {
        Channel channel = PIPES.remove(id);
        if (channel != null) {
            channel.close();
        }
    }

    /** Closes every connection and the listener (before the server stops or another world starts). */
    static void reset() {
        for (Channel channel : PIPES.values()) {
            channel.close();
        }
        PIPES.clear();
        if (listener != null) {
            listener.close();
            listener = null;
        }
        address = null;
    }
}
