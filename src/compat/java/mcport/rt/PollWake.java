package mcport.rt;

/**
 * When the concurrency shims end a polling wait at once (TThread.wakeFromPoll):
 * on while no world is being played (boot, title, menus, world creation and
 * the loading-terrain screen), where hand-off latency was most of the wait;
 * off while a world is on screen with no menu open, where the render loop
 * keeps its share of the single page thread and the old poll timing stays.
 * ChunkBridge updates it once per client frame.
 */
public final class PollWake {
    private static boolean playing;

    private PollWake() {
    }

    public static boolean enabled() {
        return !playing;
    }

    public static void setPlaying(boolean value) {
        playing = value;
    }
}
