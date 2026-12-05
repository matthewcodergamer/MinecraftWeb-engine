package mcport.rt.patch;

import java.util.List;
import java.util.function.Consumer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.Mob;
import net.minecraft.world.level.Level;
import org.teavm.jso.JSBody;

/**
 * Entity activation range for the integrated server.
 *
 * <p>Server entity ticking was 18.9% of main-thread time on an M2 Pro in a fresh
 * world, and the integrated server shares the page's one thread with the frame.
 * Mobs that no player is near (more than {@link #RANGE} blocks from every player)
 * now tick on every other server tick, staggered by entity id, the same idea as
 * the "entity activation range" multiplayer servers use. Players, items,
 * projectiles, vehicles, passengers and every mob within range tick every tick
 * as before. {@code ?entityRange=0} restores vanilla behaviour,
 * {@code ?entityRange=N} sets the range in blocks.</p>
 */
public final class EntityActivation {
    private EntityActivation() {
    }

    private static final double RANGE = readRange();
    private static final double RANGE_SQ = RANGE * RANGE;

    private static double readRange() {
        try {
            String q = requestedRange();
            if (q != null && !q.isEmpty()) {
                double v = Double.parseDouble(q);
                return v <= 0 ? 0 : Math.min(256, v);
            }
        } catch (Throwable ignored) {
            // URL unavailable or not a number: keep the default.
        }
        return 32;
    }

    @JSBody(script = "try { return new URLSearchParams(location.search).get('entityRange') || ''; }"
            + " catch (e) { return ''; }")
    private static native String requestedRange();

    /** Replacement call site for {@code ServerLevel.guardEntityTick} in {@code ServerLevel.tick}. */
    @SuppressWarnings({"rawtypes", "unchecked"})
    public static void guardEntityTick(ServerLevel level, Consumer consumer, Entity entity) {
        if (RANGE > 0 && entity instanceof Mob && !entity.isPassenger() && !entity.isVehicle()
                && ((level.getGameTime() + entity.getId()) & 1L) != 0 && !nearPlayer(level, entity)) {
            return;
        }
        // Called through Level, not ServerLevel: the redirect rule matches call sites
        // whose owner is ServerLevel, so this call reaches the original method instead
        // of coming back here (the first build recursed until the stack overflowed).
        ((Level) level).guardEntityTick(consumer, entity);
    }

    private static boolean nearPlayer(ServerLevel level, Entity entity) {
        List<ServerPlayer> players = level.players();
        for (int i = 0, n = players.size(); i < n; i++) {
            if (players.get(i).distanceToSqr(entity) < RANGE_SQ) {
                return true;
            }
        }
        return false;
    }
}
