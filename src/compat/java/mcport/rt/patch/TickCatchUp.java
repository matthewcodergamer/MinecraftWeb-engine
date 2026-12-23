package mcport.rt.patch;

import net.minecraft.client.DeltaTracker;

/**
 * Spreads the client ticks missed during a long frame over the next frames.
 *
 * <p>The game runs every missed tick (up to ten) in the frame after a pause. On a slow device
 * that frame is long as well, the one after it has ticks to catch up again, and one hitch turns
 * into a row of them. Here a frame runs at most two ticks, or as many as became due in both this
 * frame and the one before it, so a device that constantly needs more per frame keeps up. The
 * rest follows in the next frames. As in the game, no more than ten ticks are ever caught up.</p>
 */
public final class TickCatchUp {
    private static final int MOST = 10;
    private static int waiting;
    private static int dueBefore;

    private TickCatchUp() {
    }

    /** Stands in for the call in Minecraft.runTick. */
    public static int advanceGameTime(DeltaTracker.Timer timer, long millis) {
        return spread(timer.advanceGameTime(millis));
    }

    static int spread(int due) {
        waiting = Math.min(MOST, waiting + due);
        int now = Math.min(waiting, Math.max(2, Math.min(due, dueBefore)));
        dueBefore = due;
        waiting -= now;
        return now;
    }
}
