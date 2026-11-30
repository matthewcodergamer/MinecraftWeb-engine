package mcport.rt.patch;

import java.util.Set;
import java.util.concurrent.CompletableFuture;

/**
 * Skips DataFixers.optimize at start-up.
 *
 * <p>Vanilla's Main starts it for the level-list types and then joins it
 * before constructing Minecraft. On the JVM it runs on its own thread next to
 * Bootstrap; here every thread shares the page thread, so the join made the
 * whole rewrite-rule precomputation part of the boot (the largest single
 * Java phase in the boot CPU profile, ~14% of the first 25 s on the MacBook
 * profile, still running past the title screen) and kept its caches on the
 * heap. Optimization only warms DataFixerUpper caches; fixing old data still
 * works, building rules lazily on first use. New and current worlds need no
 * fixing at all.
 */
public final class DataFixerPatches {
    private DataFixerPatches() {
    }

    public static CompletableFuture<?> optimize(Set<?> types) {
        return CompletableFuture.completedFuture(null);
    }
}
