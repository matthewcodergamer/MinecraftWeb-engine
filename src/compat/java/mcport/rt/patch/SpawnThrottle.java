package mcport.rt.patch;

import java.util.List;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.level.NaturalSpawner;
import net.minecraft.world.level.chunk.LevelChunk;
import org.teavm.jso.JSBody;

/**
 * Spreads natural mob spawning over ticks.
 *
 * <p>{@code ServerChunkCache.tickSpawningChunk} calls
 * {@code NaturalSpawner.spawnForChunk} for every spawning chunk on every server
 * tick. Each call makes several spawn attempts, and each attempt resolves the
 * biome at a random position ({@code mobsAt} -> {@code BiomeManager.getBiome},
 * which hashes eight neighbouring biome cells). In the browser the integrated
 * server shares the page's single thread with the frame: on an M2 Pro, standing
 * in a fresh world, spawning was 12.6% of all main-thread time
 * ({@code BiomeManager.getBiome} alone 8.3% self time).</p>
 *
 * <p>Each chunk now spawns on one tick in {@link #EVERY}, staggered by its
 * position so every tick still serves a quarter of the chunks. Per-chunk spawn
 * attempts happen at a quarter of the rate, so mob caps fill over a longer time;
 * the caps themselves, mob types, light and biome rules are unchanged.
 * {@code ?spawnEvery=1} restores vanilla behaviour, {@code ?spawnEvery=N}
 * (1..20) picks another interval.</p>
 */
public final class SpawnThrottle {
    private SpawnThrottle() {
    }

    private static final int EVERY = readEvery();

    private static int readEvery() {
        int n = 4;
        try {
            int q = requestedEvery();
            if (q > 0) {
                n = Math.max(1, Math.min(20, q));
            }
        } catch (Throwable ignored) {
            // URL unavailable: keep the default.
        }
        return n;
    }

    @JSBody(script = "try { return Number(new URLSearchParams(location.search).get('spawnEvery')) || 0; }"
            + " catch (e) { return 0; }")
    private static native int requestedEvery();

    /** Replacement call site for {@code NaturalSpawner.spawnForChunk} in {@code ServerChunkCache}. */
    public static void spawnForChunk(ServerLevel level, LevelChunk chunk, NaturalSpawner.SpawnState state,
            List categories) {
        if (EVERY > 1) {
            long phase = level.getGameTime() + (chunk.getPos().hashCode() & 0x7fffffff);
            if (phase % EVERY != 0) {
                return;
            }
        }
        NaturalSpawner.spawnForChunk(level, chunk, state, categories);
    }
}
