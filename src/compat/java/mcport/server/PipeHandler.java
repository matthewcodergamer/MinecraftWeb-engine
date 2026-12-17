package mcport.server;

import io.netty.buffer.ByteBuf;
import io.netty.buffer.Unpooled;
import io.netty.channel.ChannelHandlerContext;
import io.netty.channel.ChannelInboundHandlerAdapter;
import io.netty.util.ReferenceCountUtil;

/**
 * End of a local Netty channel whose bytes belong to the other Java instance: everything read
 * here is sent across with {@link Pipe}, batched per read burst (one message per
 * channelReadComplete instead of one per packet).
 */
final class PipeHandler extends ChannelInboundHandlerAdapter {
    private final int id;
    private ByteBuf pending;

    PipeHandler(int id) {
        this.id = id;
    }

    @Override
    public void channelRead(ChannelHandlerContext ctx, Object msg) {
        if (!(msg instanceof ByteBuf)) {
            ReferenceCountUtil.release(msg);
            return;
        }
        ByteBuf buf = (ByteBuf) msg;
        try {
            if (this.pending == null) {
                this.pending = Unpooled.buffer(Math.max(1024, buf.readableBytes()));
            }
            this.pending.writeBytes(buf);
        } finally {
            buf.release();
        }
        // Large bursts (chunk data while a world loads) go out in pieces of at most 1 MiB.
        if (this.pending.readableBytes() >= (1 << 20)) {
            this.flush();
        }
    }

    @Override
    public void channelReadComplete(ChannelHandlerContext ctx) {
        this.flush();
    }

    @Override
    public void channelInactive(ChannelHandlerContext ctx) {
        this.flush();
        Pipe.send("close", this.id);
    }

    @Override
    public void exceptionCaught(ChannelHandlerContext ctx, Throwable cause) {
        ctx.close();
    }

    private void flush() {
        ByteBuf buf = this.pending;
        if (buf == null || !buf.isReadable()) {
            return;
        }
        byte[] bytes = new byte[buf.readableBytes()];
        buf.readBytes(bytes);
        buf.clear();
        Pipe.sendBytes("data", this.id, bytes);
    }
}
