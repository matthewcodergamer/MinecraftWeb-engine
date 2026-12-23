package mcport.server;

import java.io.IOException;
import java.nio.file.Path;
import java.util.IdentityHashMap;
import java.util.Map;
import mcport.rt.fs.SaveDisk;
import net.minecraft.util.DirectoryLock;
import net.minecraft.world.level.storage.LevelStorageSource.LevelStorageAccess;

/**
 * Loads and stores worlds as the game opens and closes them.
 *
 * <p>Everything in the client that touches a world's files (playing, editing, renaming, deleting,
 * re-creating) first takes the folder's session lock and closes it afterwards. patches/rules.txt
 * sends both calls here: taking the lock also claims the world in the browser's storage and loads
 * its files, closing it writes the last changes.</p>
 */
public final class WorldFolders {
    private static final Map<DirectoryLock, String> OPEN = new IdentityHashMap<>();

    private WorldFolders() {
    }

    /** {@code DirectoryLock.create(Path)}. */
    public static DirectoryLock create(Path directory) throws IOException {
        String folder = SaveDisk.folderOf(directory.toString());
        if (folder == null) {
            return DirectoryLock.create(directory);
        }
        if (!Pipe.inWorker()) {
            WorkerLink.releaseWorld();
        }
        if (!SaveDisk.claim(folder)) {
            throw DirectoryLock.LockException.alreadyLocked(directory.resolve(DirectoryLock.LOCK_FILE));
        }
        DirectoryLock lock;
        try {
            lock = DirectoryLock.create(directory);
        } catch (IOException e) {
            SaveDisk.release(folder);
            throw e;
        }
        OPEN.put(lock, folder);
        return lock;
    }

    /** {@code LevelStorageAccess.makeWorldBackup()}: copies every file of the world. */
    public static long makeWorldBackup(LevelStorageAccess access) throws IOException {
        SaveDisk.loadRest(access.getLevelId());
        return access.makeWorldBackup();
    }

    /** {@code DirectoryLock.close()}. */
    public static void close(DirectoryLock lock) throws IOException {
        lock.close();
        String folder = OPEN.remove(lock);
        if (folder != null) {
            SaveDisk.release(folder);
        }
    }
}
