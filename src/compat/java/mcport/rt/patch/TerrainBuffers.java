package mcport.rt.patch;

import com.mojang.blaze3d.vertex.StagingBuffer;
import com.mojang.renderpearl.api.buffers.GpuBuffer;
import com.mojang.renderpearl.api.commands.CommandEncoder;
import com.mojang.renderpearl.api.device.GpuDevice;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.List;
import net.minecraft.client.renderer.chunk.ChunkSectionLayer;
import org.lwjgl.system.MemoryUtil;
import org.teavm.jso.JSBody;

/**
 * Memory for terrain meshes, taken as it is needed.
 *
 * <p>The game reserves for the most it could ever need: 98 MB to pass finished meshes to the graphics
 * chip, 8.75 MB for each of five mesh builders, and for every kind of block layer 128 MB of vertices
 * and 32 MB of indices on the graphics chip. Safari closes a page on an iPhone 11 that uses about
 * 1.4 GB. What the game draws is the same with every size here: all of these grow on demand.</p>
 */
public final class TerrainBuffers {
    private static final int MB = 1 << 20;
    private static final boolean PHONE = phone();

    private TerrainBuffers() {
    }

    @JSBody(script = "return !!(globalThis.__mcDevice && globalThis.__mcDevice.mobile);")
    private static native boolean phone();

    /** One block of vertices on the graphics chip; the game adds another one when it is full. */
    public static int vertexHeapSize() {
        return PHONE ? 32 * MB : 128 * MB;
    }

    /** One block of indices on the graphics chip. */
    public static int indexHeapSize() {
        return PHONE ? 8 * MB : 32 * MB;
    }

    /** First size of a mesh builder's buffer. It doubles up to 2 MB, then grows by 2 MB at a time. */
    public static int builderSize(ChunkSectionLayer layer) {
        return layer.translucent() ? MB / 8 : MB / 2;
    }

    /** Stands in for StagingBuffer.create, which only the terrain uses. */
    public static StagingBuffer createStaging(String name, GpuDevice device, int size) {
        return new Pieces();
    }

    /**
     * Finished meshes on their way to the graphics chip, in pieces of 4 MB. A piece that was not
     * needed for ten seconds is given back. It is never full: the game would then wait for the render
     * thread in a loop, and here that thread could not run in the meantime.
     */
    static final class Pieces extends StagingBuffer {
        private static final int PIECE = 4 * MB;
        private static final long KEEP_MILLIS = 10_000;

        private static final class Piece {
            final ByteBuffer data;
            /** Where this piece begins, counting all pieces before it. */
            final int start;
            long usedAt;

            Piece(int start, int size) {
                this.start = start;
                this.data = MemoryUtil.memAlloc(size);
            }
        }

        private final List<Piece> pieces = new ArrayList<>();
        private int current;
        private int offset;
        private int waiting;

        @Override
        public BufferHandle tryAppend(ByteBuffer buffer) {
            int size = buffer.remaining();
            while (current < pieces.size() && size > pieces.get(current).data.capacity() - offset) {
                current++;
                offset = 0;
            }
            if (current == pieces.size()) {
                Piece last = pieces.isEmpty() ? null : pieces.get(current - 1);
                pieces.add(new Piece(last == null ? 0 : last.start + last.data.capacity(), Math.max(PIECE, size)));
            }
            Piece piece = pieces.get(current);
            piece.data.position(offset);
            MemoryUtil.memCopy(buffer, piece.data);
            piece.data.position(0);
            BufferHandle handle = new Handle(piece.start + offset, size);
            offset += size;
            waiting++;
            return handle;
        }

        @Override
        protected ByteBuffer getWriteBuffer() {
            throw new IllegalStateException("Written through tryAppend only");
        }

        @Override
        protected void copyTo(CommandEncoder encoder, GpuBuffer target, long targetOffset, long from, long size) {
            int i = pieces.size() - 1;
            while (pieces.get(i).start > from) {
                i--;
            }
            Piece piece = pieces.get(i);
            encoder.writeToBuffer(target.slice(targetOffset, size), piece.data.slice((int) (from - piece.start), (int) size));
        }

        @Override
        public Uploader startUploading(CommandEncoder encoder) {
            return new Uploader(encoder) {
                @Override
                public void close() {
                    super.close();
                    if (waiting == 0) {
                        startOver(System.currentTimeMillis());
                    }
                }
            };
        }

        /** Everything has been handed over: write from the front again. */
        void startOver(long now) {
            if (offset > 0 || current > 0) {
                for (int i = 0; i <= current && i < pieces.size(); i++) {
                    pieces.get(i).usedAt = now;
                }
                current = 0;
                offset = 0;
            }
            while (pieces.size() > 1 && now - pieces.get(pieces.size() - 1).usedAt > KEEP_MILLIS) {
                MemoryUtil.memFree(pieces.remove(pieces.size() - 1).data);
            }
        }

        @Override
        public void close() {
            for (Piece piece : pieces) {
                MemoryUtil.memFree(piece.data);
            }
            pieces.clear();
            current = 0;
            offset = 0;
        }

        private final class Handle extends BufferHandle {
            private boolean done;

            Handle(int offset, int size) {
                super(offset, size);
            }

            @Override
            public void close() {
                if (!done) {
                    done = true;
                    waiting--;
                }
            }
        }
    }
}
