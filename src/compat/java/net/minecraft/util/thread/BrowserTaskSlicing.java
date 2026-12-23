package net.minecraft.util.thread;

import com.mojang.blaze3d.systems.RenderSystem;
import java.util.function.Consumer;
import net.minecraft.client.Minecraft;
import net.minecraft.client.renderer.block.BlockAndTintGetter;
import net.minecraft.client.renderer.block.BlockQuadOutput;
import net.minecraft.client.renderer.block.FluidRenderer;
import net.minecraft.client.renderer.block.ModelBlockRenderer;
import net.minecraft.client.renderer.block.dispatch.BlockStateModel;
import net.minecraft.core.BlockPos;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.level.NaturalSpawner;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.chunk.LevelChunk;
import net.minecraft.world.level.material.FluidState;
import org.teavm.jso.JSBody;

/**
 * Cooperative time slicing for Minecraft's task loops in the browser.
 *
 * <p>Every Java thread is a TeaVM green thread on the page's single JavaScript
 * thread, and a green thread only gives that thread up when it blocks. The
 * integrated server drains its task queue in {@code runAllTasks()} and in
 * {@code managedBlock(...)} until the next tick is due, so while chunks were
 * streaming in it could hold the page for most of every 50 ms tick and the
 * game would freeze between frames. On the JVM the server thread is simply
 * preempted by the OS scheduler.</p>
 *
 * <p>{@code patches/rules.txt} routes every virtual {@code pollTask()} call to
 * {@link #pollTask}. Before running the next task it checks how long the
 * current browser task has been running and, past {@link #SLICE_MS}, sleeps
 * for zero milliseconds. That is the same suspension a preemption would be:
 * the task order and the work done are unchanged, other fibers and the render
 * loop just get the thread in between. The client's own loop ({@link Minecraft})
 * is never sliced, so a frame is never split in half.</p>
 */
public final class BrowserTaskSlicing {
    /** A slice this long still leaves room for a 30 FPS frame between slices. */
    private static final double SLICE_MS = 8.0;

    private BrowserTaskSlicing() {
    }

    /**
     * Inside a server tick. One tick of a populated survival world (mob AI,
     * natural spawning, random ticks) costs far more than a frame on a laptop
     * CPU, and without these points it ran as one block that every frame had
     * to wait out. Vanilla's server thread runs beside the render thread on the
     * JVM, so suspending between two entities or two chunks is no different
     * from the OS preempting it there.
     */
    private static final double SERVER_SLICE_MS = 5.0;

    /** {@code ServerLevel.tick}: one entity tick, then a preemption point. */
    @SuppressWarnings({"rawtypes", "unchecked"})
    public static void guardEntityTick(ServerLevel level, Consumer tick, Entity entity) {
        level.guardEntityTick(tick, entity);
        yieldIfLong();
    }

    /** {@code ServerChunkCache}: random ticks of one chunk, then a preemption point. */
    public static void tickChunk(ServerLevel level, LevelChunk chunk, int randomTickSpeed) {
        level.tickChunk(chunk, randomTickSpeed);
        yieldIfLong();
    }

    /** {@code NaturalSpawner.createState}: one entity's spawn bookkeeping, then a preemption point. */
    @SuppressWarnings({"rawtypes", "unchecked"})
    public static void query(NaturalSpawner.ChunkGetter getter, long chunkPos, Consumer action) {
        getter.query(chunkPos, action);
        yieldIfLong();
    }

    /** {@code SectionCompiler.compile}: one block's quads, then a preemption point. */
    public static void tesselateBlock(ModelBlockRenderer renderer, BlockQuadOutput output, float x, float y, float z,
            BlockAndTintGetter level, BlockPos pos, BlockState state, BlockStateModel model, long seed) {
        renderer.tesselateBlock(output, x, y, z, level, pos, state, model, seed);
        meshedBlock();
    }

    /** {@code SectionCompiler.compile}: one block of water or lava, then a preemption point. */
    public static void tesselate(FluidRenderer renderer, BlockAndTintGetter level, BlockPos pos, FluidRenderer.Output output,
            BlockState state, FluidState fluid) {
        renderer.tesselate(level, pos, output, state, fluid);
        meshedBlock();
    }

    /** Blocks meshed since the clock was last read; asking it costs a call into JavaScript. */
    private static int meshed;

    /**
     * Building the mesh of one section took up to 135 ms in one piece on a slow phone or laptop, and
     * the frame had to wait for it. Vanilla builds sections on worker threads from a copy of the
     * blocks, so a pause between two blocks is what the OS scheduler does to it on the JVM. The render
     * thread builds a few sections itself while it draws a frame; that is never split.
     */
    private static void meshedBlock() {
        if ((++meshed & 7) == 0 && !RenderSystem.isOnRenderThread()) {
            yieldIfLong();
        }
    }

    /** Gives the thread up when this browser task has already run {@link #SERVER_SLICE_MS}. */
    public static void yieldIfLong() {
        if (taskElapsedMs() >= SERVER_SLICE_MS) {
            try {
                Thread.sleep(0L);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }
    }

    public static boolean pollTask(BlockableEventLoop<?> loop) {
        if (!(loop instanceof Minecraft) && taskElapsedMs() >= SLICE_MS) {
            try {
                Thread.sleep(0L);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }
        return loop.pollTask();
    }

    /**
     * Milliseconds since this browser task first asked. A microtask clears the
     * marker as soon as the task returns to the event loop, so the next task
     * (the next fiber resume) starts a fresh slice.
     */
    @JSBody(script = "var s = globalThis.__mcSlice || (globalThis.__mcSlice = { pending: false, start: 0 });"
            + " var now = performance.now();"
            + " if (!s.pending) { s.pending = true; s.start = now;"
            + " queueMicrotask(function () { s.pending = false; }); }"
            + " return now - s.start;")
    private static native double taskElapsedMs();
}
