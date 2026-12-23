package mcport.rt.fs;

import java.io.IOException;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import mcport.rt.BrowserRuntime;
import org.teavm.jso.JSObject;
import org.teavm.jso.typedarrays.Int8Array;

/**
 * Keeps worlds and settings across visits. {@link BrowserDisk} stays the working copy; this class
 * writes its changed blocks to IndexedDB (web/native/saves.js) every few seconds, when the game
 * saves, and when the page goes to the background, and reads them back.
 *
 * <p>A world is played either on the page or in the server worker, which are two Java instances
 * with a disk each. {@link #claim} takes a world: it waits until the other side (or another tab)
 * has let go of it and loads its files, except region files, which hold nearly all of a world:
 * those are loaded when the game opens one. {@link #release} writes the last changes, drops the
 * contents from memory and lets go. The page always knows every world's file names and what the
 * world list shows (level.dat, icon.png).</p>
 */
public final class SaveDisk {
    private static final String GAME = "/minecraft/";
    private static final String SAVES = GAME + "saves/";
    /** Time between writes while playing: changes to one region file are written together. */
    private static final int INTERVAL_MS = 5000;
    private static final int RETRY_MS = 20_000;
    /** Contents are loaded in groups of about this size. */
    private static final int LOAD_GROUP = 4 * 1024 * 1024;
    /** A transaction ends after the file that takes it past this size. */
    private static final int COMMIT_GROUP = 8 * 1024 * 1024;

    private static BrowserDisk disk;
    private static boolean persistent;
    private static boolean worker;
    private static boolean settingsRestored;
    /** What to do once each time the page goes to the background: save the game. */
    private static Runnable onHidden;
    private static boolean wasHidden;
    private static long soonUntil;
    private static long retryAt;
    private static final Set<String> CLAIMED = new HashSet<>();
    /** Worlds whose region files the next claim loads too. */
    private static final Set<String> WHOLE = new HashSet<>();
    /** Worlds with a file that could not be read: nothing of them is written any more. */
    private static final Set<String> BROKEN = new HashSet<>();
    /** Files whose contents are being read right now. */
    private static final Set<BrowserDisk.Node> LOADING = new HashSet<>();

    private SaveDisk() {
    }

    /** First thing in main(): puts the disk in place and, on the page, the stored files in it. */
    public static void install(boolean inWorker) {
        disk = BrowserDisk.get();
        worker = inWorker;
        if (!SaveStore.available()) {
            BrowserRuntime.report("save-disk", "no browser storage: worlds last until the page closes");
            return;
        }
        if (!inWorker) {
            JSObject records = SaveStore.takeBooted();
            if (records == null) {
                // Without knowing what is stored, new worlds could be mixed with old ones.
                BrowserRuntime.report("save-disk", "stored files could not be listed: nothing will be saved");
                return;
            }
            try {
                mountAll(records);
                BrowserRuntime.report("save-disk", SaveStore.count(records) + " stored files");
            } catch (IOException e) {
                BrowserRuntime.report("save-disk", "stored files could not be read: " + e.getMessage());
                return;
            }
            settingsRestored = disk.find(GAME + "options.txt") != null;
        }
        persistent = true;
        disk.setFilter(SaveDisk::isStored);
        Thread writer = new Thread(SaveDisk::run, "Save writer");
        writer.setDaemon(true);
        writer.start();
    }

    private static boolean isStored(String path) {
        if (path.startsWith(SAVES)) {
            return !path.endsWith("/session.lock") && (BROKEN.isEmpty() || !BROKEN.contains(worldOf(path)));
        }
        return !worker && (path.equals(GAME + "options.txt") || path.equals(GAME + "servers.dat")
                || path.equals(GAME + "options.web") || path.equals(GAME + "servers.dat_old") || path.equals(GAME + "hotbar.nbt")
                || path.equals(GAME + "command_history.txt"));
    }

    /** The world folder a file belongs to. */
    private static String worldOf(String path) {
        int end = path.indexOf('/', SAVES.length());
        return end < 0 ? "" : path.substring(SAVES.length(), end);
    }

    /** Whether worlds outlive the page (and can be handed from the page to the worker). */
    public static boolean persistent() {
        return persistent;
    }

    /** Whether the player's options came back from an earlier visit. */
    public static boolean settingsRestored() {
        return settingsRestored;
    }

    /** The world folder a path names, or null when it is not directly inside saves. */
    public static String folderOf(String path) {
        String rest = path.endsWith("/") ? path.substring(0, path.length() - 1) : path;
        if (!rest.startsWith(SAVES)) {
            return null;
        }
        rest = rest.substring(SAVES.length());
        return rest.isEmpty() || rest.indexOf('/') >= 0 ? null : rest;
    }

    /**
     * Takes a world and loads its files.
     *
     * @return false when another tab (or the other side of this one) has it open
     * @throws IOException when its files cannot be read; opening it then would damage it
     */
    public static boolean claim(String folder) throws IOException {
        if (!persistent || CLAIMED.contains(folder)) {
            return true;
        }
        if (!SaveStore.lock(folder, worker ? 15_000 : 4_000)) {
            return false;
        }
        try {
            // A write that failed leaves the newest copy in memory: keep that one.
            if (!disk.hasChanges(SAVES + folder + "/")) {
                load(folder);
            }
        } catch (IOException e) {
            SaveStore.unlock(folder);
            throw e;
        }
        CLAIMED.add(folder);
        return true;
    }

    /** Has the next claim of a world load all of it, for changes that move region files. */
    public static void loadWhole(String folder) {
        WHOLE.add(folder);
    }

    /** Loads the region files of a claimed world that nothing has opened yet. */
    public static void loadRest(String folder) throws IOException {
        for (BrowserDisk.Node file : disk.filesUnder(SAVES + folder)) {
            ensureLoaded(file);
        }
    }

    /**
     * Loads a file's contents if only its size is known. If that fails for good, the world is not
     * written any more: vanilla generates chunks it cannot read again, and those must not replace
     * the stored ones.
     */
    public static void ensureLoaded(BrowserDisk.Node file) throws IOException {
        while (!file.loaded()) {
            String path = file.path();
            String world = worldOf(path);
            if (BROKEN.contains(world) || !CLAIMED.contains(world)) {
                throw new IOException(path + " cannot be loaded");
            }
            if (!LOADING.add(file)) {
                pause(5);
                continue;
            }
            try {
                JSObject record = SaveStore.record(path, file.size());
                boolean read = false;
                for (int attempt = 0; attempt < 4 && !read; attempt++) {
                    if (attempt > 0) {
                        pause(500 * attempt);
                    }
                    read = SaveStore.fill(record, 0, 1);
                }
                if (!read) {
                    if (BROKEN.add(world)) {
                        SaveStore.tell("Part of the world could not be read, so nothing more is saved. Please reload the page.");
                    }
                    throw new IOException(path + " could not be read from the browser's storage");
                }
                if (!file.loaded()) {
                    file.load(blocks(record, 0));
                }
            } finally {
                LOADING.remove(file);
            }
        }
    }

    private static void pause(int ms) throws IOException {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IOException("interrupted");
        }
    }

    /** Whether a world can be opened now: no other tab has it. */
    public static boolean isFree(String folder) {
        if (!persistent || CLAIMED.contains(folder)) {
            return true;
        }
        if (!SaveStore.lock(folder, 1500)) {
            return false;
        }
        SaveStore.unlock(folder);
        return true;
    }

    /** Writes a world's last changes and lets go of it. False when they could not be written. */
    public static boolean release(String folder) {
        if (!persistent || !CLAIMED.remove(folder)) {
            return persistent;
        }
        String prefix = SAVES + folder + "/";
        boolean saved = write(prefix, true) || write(prefix, true);
        BROKEN.remove(folder);
        if (saved) {
            if (worker) {
                disk.unmount(SAVES + folder);
            } else {
                for (BrowserDisk.Node file : disk.filesUnder(SAVES + folder)) {
                    if (file.storedBlocks() >= 0 && !isListed(file.path())) {
                        file.unload();
                    }
                }
            }
        }
        SaveStore.unlock(folder);
        return saved;
    }

    /** Whether everything of a world is in the browser's storage. */
    public static boolean isSaved(String folder) {
        return persistent && !disk.hasChanges(SAVES + folder + "/");
    }

    /** Page: looks again at a world the worker has just closed. */
    public static void refresh(String folder) {
        if (!persistent || CLAIMED.contains(folder) || disk.hasChanges(SAVES + folder + "/")) {
            return;
        }
        JSObject records = SaveStore.list(SAVES + folder + "/", true);
        if (records == null) {
            return;
        }
        disk.unmount(SAVES + folder);
        try {
            mountAll(records);
        } catch (IOException e) {
            BrowserRuntime.report("save-disk", folder + ": " + e.getMessage());
        }
    }

    /** The game is saving: write now and often for a few seconds instead of waiting for the next round. */
    public static void soon() {
        if (persistent) {
            soonUntil = System.currentTimeMillis() + 5000L;
            SaveStore.wake();
        }
    }

    /** What the world list reads without opening a world; saves.js has the same list. */
    private static boolean isListed(String path) {
        return path.endsWith("/level.dat") || path.endsWith("/level.dat_old") || path.endsWith("/icon.png");
    }

    public static void setOnHidden(Runnable action) {
        onHidden = action;
    }

    private static void run() {
        for (;;) {
            SaveStore.idle(System.currentTimeMillis() < soonUntil ? 250 : INTERVAL_MS);
            boolean hidden = SaveStore.hidden();
            if (hidden && !wasHidden && onHidden != null) {
                try {
                    onHidden.run();
                } catch (Throwable t) {
                    BrowserRuntime.report("save-disk", "saving in the background: " + BrowserRuntime.describe(t));
                }
            }
            wasHidden = hidden;
            if (System.currentTimeMillis() < retryAt) {
                continue;
            }
            if (disk.hasChanges("") && !write("", false)) {
                retryAt = System.currentTimeMillis() + RETRY_MS;
            }
        }
    }

    /** Stores the changes under a prefix; returns once the browser has them and all earlier ones. */
    private static boolean write(String prefix, boolean strict) {
        do {
            // From here to commit nothing suspends, so every file is stored as it is at one moment.
            JSObject batch = SaveStore.batch();
            List<String> removed = disk.takeRemoved(prefix);
            for (String path : removed) {
                SaveStore.remove(batch, path);
            }
            List<BrowserDisk.Node> written = new ArrayList<>();
            int bytes = 0;
            for (BrowserDisk.Node file : disk.changedFiles(prefix)) {
                if (bytes > COMMIT_GROUP) {
                    break;
                }
                String path = file.path();
                int count = file.blockCount();
                for (int i = 0; i < count; i++) {
                    if (file.blockChanged(i)) {
                        byte[] data = file.blockCopy(i);
                        SaveStore.putBlock(batch, path, i, Int8Array.copyFromJavaArray(data));
                        bytes += data.length;
                    }
                }
                if (file.storedBlocks() > count) {
                    SaveStore.trim(batch, path, count);
                }
                SaveStore.putFile(batch, path, file.size(), file.modified());
                disk.markClean(file);
                written.add(file);
            }
            if (!SaveStore.commit(batch, strict)) {
                disk.markFailed(written, removed);
                return false;
            }
        } while (disk.hasChanges(prefix) && !prefix.isEmpty());
        return !prefix.isEmpty() ? !disk.hasChanges(prefix) : true;
    }

    private static void load(String folder) throws IOException {
        JSObject records = SaveStore.list(SAVES + folder + "/", false);
        if (records == null) {
            throw new IOException("The files of " + folder + " could not be listed");
        }
        boolean whole = WHOLE.remove(folder);
        disk.unmount(SAVES + folder);
        int count = SaveStore.count(records);
        int from = 0;
        while (from < count) {
            int to = from;
            long bytes = 0;
            boolean region = !whole && SaveStore.path(records, from).endsWith(".mca");
            while (to < count && (to == from || bytes + SaveStore.size(records, to) <= LOAD_GROUP)
                    && region == (!whole && SaveStore.path(records, to).endsWith(".mca"))) {
                bytes += SaveStore.size(records, to);
                to++;
            }
            if (!region && !SaveStore.fill(records, from, to)) {
                throw new IOException("The files of " + folder + " could not be read");
            }
            for (int i = from; i < to; i++) {
                mount(records, i);
                SaveStore.drop(records, i);
            }
            from = to;
        }
    }

    private static void mountAll(JSObject records) throws IOException {
        int count = SaveStore.count(records);
        for (int i = 0; i < count; i++) {
            mount(records, i);
            SaveStore.drop(records, i);
        }
    }

    private static void mount(JSObject records, int i) throws IOException {
        disk.mount(SaveStore.path(records, i), SaveStore.size(records, i), (long) SaveStore.modified(records, i),
                SaveStore.hasBlocks(records, i) ? blocks(records, i) : null);
    }

    private static byte[][] blocks(JSObject records, int i) {
        byte[][] blocks = new byte[(SaveStore.size(records, i) + BrowserDisk.BLOCK - 1) / BrowserDisk.BLOCK][];
        for (int k = 0; k < blocks.length; k++) {
            Int8Array data = SaveStore.block(records, i, k);
            if (data == null) {
                BrowserRuntime.report("save-disk", SaveStore.path(records, i) + ": block " + k + " is missing");
            } else {
                blocks[k] = data.copyToJavaArray();
            }
        }
        return blocks;
    }
}
