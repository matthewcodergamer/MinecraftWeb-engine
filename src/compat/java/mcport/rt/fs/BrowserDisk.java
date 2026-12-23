package mcport.rt.fs;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.teavm.runtime.fs.VirtualFile;
import org.teavm.runtime.fs.VirtualFileAccessor;
import org.teavm.runtime.fs.VirtualFileSystem;
import org.teavm.runtime.fs.VirtualFileSystemProvider;

/**
 * The game's disk: one in-memory file tree behind java.io.File, java.nio.file.Files and
 * FileChannel (org.teavm.classlib.java.nio.channels.TFileChannel).
 *
 * <p>TeaVM's own in-memory file system keeps each file in one growing array and knows nothing of
 * channels, so region files used to live in a second map that Files.size, Files.exists and
 * Files.delete never saw. Here a file is a list of {@link #BLOCK}-sized blocks, which lets
 * {@link SaveDisk} write only the blocks that changed to the browser's storage.</p>
 */
public final class BrowserDisk implements VirtualFileSystem {
    /** Bytes per block, also the unit in which files are stored (web/native/saves.js). */
    public static final int BLOCK = 32 * 1024;

    /** Which paths are written to the browser's storage. */
    interface Filter {
        boolean stored(String path);
    }

    private static final byte[][] NO_BLOCKS = new byte[0][];
    private static BrowserDisk instance;

    private final Node root = new Node("", true);
    private Filter filter;
    /** Files with changes that are not in the browser's storage yet. */
    private final Set<Node> dirty = new LinkedHashSet<>();
    /** Stored files that were deleted or replaced since the last write. */
    private final Set<String> removed = new LinkedHashSet<>();

    private BrowserDisk() {
    }

    /** The disk; the first call makes it the file system of the Java class library. */
    public static BrowserDisk get() {
        if (instance == null) {
            instance = new BrowserDisk();
            VirtualFileSystemProvider.setInstance(instance);
        }
        return instance;
    }

    // ---- VirtualFileSystem ----------------------------------------------------------------

    @Override
    public String getUserDir() {
        return "/";
    }

    @Override
    public VirtualFile getFile(String path) {
        return new Entry(this, path);
    }

    @Override
    public boolean isWindows() {
        return false;
    }

    @Override
    public String canonicalize(String path) {
        return path;
    }

    @Override
    public String[] getRoots() {
        return new String[] {""};
    }

    // ---- tree -----------------------------------------------------------------------------

    /** The file or directory at a path, or null. */
    public Node find(String path) {
        Node node = root;
        int i = 0;
        int length = path.length();
        while (i < length) {
            int next = path.indexOf('/', i);
            if (next < 0) {
                next = length;
            }
            if (next > i) {
                if (node.children == null) {
                    return null;
                }
                String name = path.substring(i, next);
                if (name.equals("..")) {
                    node = node.parent == null ? node : node.parent;
                } else if (!name.equals(".")) {
                    node = node.children.get(name);
                    if (node == null) {
                        return null;
                    }
                }
            }
            i = next + 1;
        }
        return node;
    }

    /** The regular file at a path, created with its directories when missing. */
    public Node createFile(String path) throws IOException {
        Node existing = find(path);
        if (existing != null) {
            if (existing.children != null) {
                throw new IOException(path + " is a directory");
            }
            return existing;
        }
        int slash = path.lastIndexOf('/');
        Node directory = directory(slash < 0 ? "" : path.substring(0, slash));
        Node file = new Node(path.substring(slash + 1), false);
        attach(directory, file);
        return file;
    }

    private Node directory(String path) throws IOException {
        Node node = root;
        for (String name : path.split("/")) {
            if (name.isEmpty()) {
                continue;
            }
            Node child = node.children.get(name);
            if (child == null) {
                child = new Node(name, true);
                attach(node, child);
            } else if (child.children == null) {
                throw new IOException(child.path() + " is not a directory");
            }
            node = child;
        }
        return node;
    }

    private void attach(Node directory, Node node) {
        node.parent = directory;
        directory.children.put(node.name, node);
        directory.modified = System.currentTimeMillis();
        touchAll(node);
    }

    private boolean delete(Node node) {
        if (node.parent == null || node.parent.readOnly || (node.children != null && !node.children.isEmpty())) {
            return false;
        }
        forget(node);
        node.parent.children.remove(node.name);
        node.parent.modified = System.currentTimeMillis();
        node.parent = null;
        return true;
    }

    /** Moves a node into a directory under a new name, replacing a file of that name. */
    private boolean move(Node node, Node directory, String name) {
        if (node.parent == null || node.parent.readOnly || directory.readOnly || directory.children == null) {
            return false;
        }
        for (Node up = directory; up != null; up = up.parent) {
            if (up == node) {
                return false;
            }
        }
        Node replaced = directory.children.get(name);
        if (replaced == node) {
            return true;
        }
        if (!allLoaded(node)) {
            // Its contents would have to be stored again under the new name.
            return false;
        }
        if (replaced != null) {
            if (!delete(replaced)) {
                return false;
            }
        }
        forget(node);
        node.parent.children.remove(node.name);
        node.name = name;
        attach(directory, node);
        return true;
    }

    private static boolean allLoaded(Node node) {
        if (node.children == null) {
            return node.loaded;
        }
        for (Node child : node.children.values()) {
            if (!allLoaded(child)) {
                return false;
            }
        }
        return true;
    }

    /** The node's files leave their paths: their stored copies have to go. */
    private void forget(Node node) {
        if (node.children != null) {
            for (Node child : node.children.values()) {
                forget(child);
            }
            return;
        }
        dirty.remove(node);
        if (node.storedBlocks >= 0) {
            removed.add(node.path());
            node.storedBlocks = -1;
        }
    }

    /** The node's files are new at their paths: all of their contents have to be stored. */
    private void touchAll(Node node) {
        if (node.children != null) {
            for (Node child : node.children.values()) {
                touchAll(child);
            }
            return;
        }
        node.changed = null;
        node.allChanged = true;
        changed(node);
    }

    private void changed(Node node) {
        node.modified = System.currentTimeMillis();
        if (filter != null && node.parent != null && filter.stored(node.path())) {
            dirty.add(node);
        }
    }

    // ---- storage (SaveDisk) ---------------------------------------------------------------

    void setFilter(Filter filter) {
        this.filter = filter;
    }

    /** Whether something under a path prefix still has to be written. */
    boolean hasChanges(String prefix) {
        if (prefix.isEmpty()) {
            return !dirty.isEmpty() || !removed.isEmpty();
        }
        for (Node node : dirty) {
            if (node.path().startsWith(prefix)) {
                return true;
            }
        }
        for (String path : removed) {
            if (path.startsWith(prefix)) {
                return true;
            }
        }
        return false;
    }

    /** The changed files under a prefix; {@link #markClean} each after copying its changes. */
    List<Node> changedFiles(String prefix) {
        List<Node> files = new ArrayList<>();
        for (Node node : dirty) {
            if (prefix.isEmpty() || node.path().startsWith(prefix)) {
                files.add(node);
            }
        }
        return files;
    }

    /** Takes the stored paths under a prefix that no longer exist. */
    List<String> takeRemoved(String prefix) {
        List<String> paths = new ArrayList<>();
        for (String path : removed) {
            if (path.startsWith(prefix)) {
                paths.add(path);
            }
        }
        removed.removeAll(paths);
        return paths;
    }

    void markClean(Node node) {
        dirty.remove(node);
        node.changed = null;
        node.allChanged = false;
        node.storedBlocks = node.blockCount();
    }

    /** A write failed: everything it carried has to be written again. */
    void markFailed(Collection<Node> files, Collection<String> paths) {
        for (Node node : files) {
            if (node.parent != null) {
                // Its stored copy may still be longer than the file: clear it first next time.
                removed.add(node.path());
                node.allChanged = true;
                node.changed = null;
                dirty.add(node);
            }
        }
        removed.addAll(paths);
    }

    /**
     * Puts a stored file into the tree, replacing what is there. Without {@code blocks} only its
     * size and date are known, and reading it fails until its contents are loaded.
     */
    void mount(String path, int size, long modified, byte[][] blocks) throws IOException {
        int slash = path.lastIndexOf('/');
        Node directory = directory(path.substring(0, slash));
        String name = path.substring(slash + 1);
        Node node = directory.children.get(name);
        if (node == null || node.children != null) {
            node = new Node(name, false);
            node.parent = directory;
            directory.children.put(name, node);
        }
        dirty.remove(node);
        node.size = size;
        node.modified = modified;
        node.loaded = blocks != null;
        node.blocks = blocks == null ? NO_BLOCKS : blocks;
        node.changed = null;
        node.allChanged = false;
        node.storedBlocks = node.blockCount();
    }

    /** Takes a directory out of the tree without touching what is stored. */
    void unmount(String path) {
        Node node = find(path);
        if (node == null || node.parent == null) {
            return;
        }
        String prefix = path + "/";
        for (Node file : changedFiles(prefix)) {
            dirty.remove(file);
        }
        takeRemoved(prefix);
        node.parent.children.remove(node.name);
        node.parent = null;
    }

    /** All regular files under a directory. */
    List<Node> filesUnder(String path) {
        List<Node> files = new ArrayList<>();
        Node node = find(path);
        if (node != null) {
            collect(node, files);
        }
        return files;
    }

    private static void collect(Node node, List<Node> files) {
        if (node.children == null) {
            files.add(node);
            return;
        }
        for (Node child : node.children.values()) {
            collect(child, files);
        }
    }

    // ---- nodes ----------------------------------------------------------------------------

    /** A file or directory. */
    public static final class Node {
        private String name;
        private Node parent;
        /** Directories only. */
        private final Map<String, Node> children;
        private byte[][] blocks = NO_BLOCKS;
        private int size;
        private long modified = System.currentTimeMillis();
        private boolean readOnly;
        /** False while only the file's size and date are known (see {@link BrowserDisk#mount}). */
        private boolean loaded = true;
        /** Blocks changed since the file was last stored; with allChanged every block is. */
        private boolean[] changed;
        private boolean allChanged = true;
        /** Number of blocks in the browser's storage, or -1 when the file is not there. */
        private int storedBlocks = -1;

        private Node(String name, boolean directory) {
            this.name = name;
            this.children = directory ? new LinkedHashMap<>() : null;
        }

        public String path() {
            if (parent == null) {
                return name;
            }
            StringBuilder path = new StringBuilder();
            append(path);
            return path.toString();
        }

        private void append(StringBuilder path) {
            if (parent != null) {
                parent.append(path);
                path.append('/').append(name);
            }
        }

        public boolean isDirectory() {
            return children != null;
        }

        /** Whether the file is still in the tree. */
        public boolean attached() {
            return parent != null;
        }

        public int size() {
            return size;
        }

        long modified() {
            return modified;
        }

        boolean loaded() {
            return loaded;
        }

        int storedBlocks() {
            return storedBlocks;
        }

        int blockCount() {
            return (size + BLOCK - 1) / BLOCK;
        }

        boolean blockChanged(int index) {
            return allChanged || (changed != null && index < changed.length && changed[index]);
        }

        /** The file's bytes of one block, exactly as long as the file reaches into it. */
        byte[] blockCopy(int index) {
            int length = Math.min(BLOCK, size - index * BLOCK);
            byte[] block = index < blocks.length ? blocks[index] : null;
            return block == null ? new byte[length] : Arrays.copyOf(block, length);
        }

        /** Drops the contents of a stored file; SaveDisk loads them again when they are needed. */
        void unload() {
            blocks = NO_BLOCKS;
            loaded = false;
        }

        /** The stored contents of a file whose size and date were already known. */
        void load(byte[][] contents) {
            blocks = contents;
            loaded = true;
        }

        /** Empties a file without loading it first. */
        public void clear() throws IOException {
            if (!loaded) {
                blocks = NO_BLOCKS;
                loaded = true;
                allChanged = true;
            }
            resize(0);
        }

        private void checkLoaded() throws IOException {
            if (!loaded) {
                throw new IOException(path() + " is not loaded from the browser's storage");
            }
        }

        /** Copies up to {@code length} bytes at {@code position}; returns the count, 0 at the end. */
        public int read(int position, byte[] target, int offset, int length) throws IOException {
            checkLoaded();
            int total = Math.max(0, Math.min(length, size - position));
            int left = total;
            while (left > 0) {
                int index = position / BLOCK;
                int start = position - index * BLOCK;
                int count = Math.min(left, BLOCK - start);
                byte[] block = index < blocks.length ? blocks[index] : null;
                int held = block == null ? 0 : Math.max(0, Math.min(count, block.length - start));
                if (held > 0) {
                    System.arraycopy(block, start, target, offset, held);
                }
                if (held < count) {
                    Arrays.fill(target, offset + held, offset + count, (byte) 0);
                }
                position += count;
                offset += count;
                left -= count;
            }
            return total;
        }

        public void write(int position, byte[] source, int offset, int length) throws IOException {
            checkLoaded();
            if (length <= 0) {
                return;
            }
            int end = position + length;
            if (position < 0 || end < 0) {
                throw new IOException(path() + ": file too large");
            }
            int left = length;
            while (left > 0) {
                int index = position / BLOCK;
                int start = position - index * BLOCK;
                int count = Math.min(left, BLOCK - start);
                System.arraycopy(source, offset, writable(index, start + count), start, count);
                markChanged(index);
                position += count;
                offset += count;
                left -= count;
            }
            if (end > size) {
                size = end;
            }
            instance.changed(this);
        }

        public void resize(int newSize) throws IOException {
            checkLoaded();
            if (newSize == size) {
                return;
            }
            if (newSize < size) {
                // Bytes past the end must read as zero if the file grows again.
                int keep = (newSize + BLOCK - 1) / BLOCK;
                for (int i = keep; i < blocks.length; i++) {
                    blocks[i] = null;
                }
                int tail = newSize - (keep - 1) * BLOCK;
                if (keep > 0 && keep <= blocks.length && blocks[keep - 1] != null && tail < blocks[keep - 1].length) {
                    Arrays.fill(blocks[keep - 1], tail, blocks[keep - 1].length, (byte) 0);
                }
            }
            int first = Math.min(size, newSize) / BLOCK;
            size = newSize;
            for (int i = first; i < blockCount(); i++) {
                markChanged(i);
            }
            instance.changed(this);
        }

        private byte[] writable(int index, int length) {
            if (index >= blocks.length) {
                blocks = Arrays.copyOf(blocks, Math.max(index + 1, blocks.length * 2));
            }
            byte[] block = blocks[index];
            if (block == null) {
                // Most files are far smaller than a block; region files fill theirs.
                block = new byte[index > 0 || length > BLOCK / 4 ? BLOCK : Math.max(256, length)];
                blocks[index] = block;
            } else if (block.length < length) {
                block = Arrays.copyOf(block, Math.min(BLOCK, Math.max(length, block.length * 2)));
                blocks[index] = block;
            }
            return block;
        }

        private void markChanged(int index) {
            if (allChanged) {
                return;
            }
            if (changed == null) {
                changed = new boolean[Math.max(index + 1, blockCount())];
            } else if (index >= changed.length) {
                changed = Arrays.copyOf(changed, Math.max(index + 1, changed.length * 2));
            }
            changed[index] = true;
        }
    }

    /** What TeaVM's File and Files classes see: a path that is looked up at every call. */
    private static final class Entry implements VirtualFile {
        private final BrowserDisk disk;
        private final String path;

        Entry(BrowserDisk disk, String path) {
            this.disk = disk;
            this.path = path;
        }

        @Override
        public String getName() {
            return path.substring(path.lastIndexOf('/') + 1);
        }

        @Override
        public boolean isDirectory() {
            Node node = disk.find(path);
            return node != null && node.children != null;
        }

        @Override
        public boolean isFile() {
            Node node = disk.find(path);
            return node != null && node.children == null;
        }

        @Override
        public String[] listFiles() {
            Node node = disk.find(path);
            return node == null || node.children == null ? null : node.children.keySet().toArray(new String[0]);
        }

        @Override
        public VirtualFileAccessor createAccessor(boolean readable, boolean writable, boolean append) {
            Node node = disk.find(path);
            if (node == null || node.children != null || (writable && node.readOnly)) {
                return null;
            }
            if (!node.loaded && (append || !writable)) {
                return null;
            }
            return new Accessor(node, writable, append);
        }

        @Override
        public boolean createFile(String fileName) throws IOException {
            Node node = disk.find(path);
            if (node == null || node.children == null) {
                throw new IOException("Can't create " + fileName + ": " + path + " is not a directory");
            }
            if (node.readOnly) {
                throw new IOException("Directory is read-only");
            }
            if (node.children.containsKey(fileName)) {
                return false;
            }
            disk.attach(node, new Node(fileName, false));
            return true;
        }

        @Override
        public boolean createDirectory(String fileName) {
            Node node = disk.find(path);
            if (node == null || node.children == null || node.readOnly || node.children.containsKey(fileName)
                    || fileName.isEmpty() || fileName.equals(".") || fileName.equals("..")) {
                return false;
            }
            disk.attach(node, new Node(fileName, true));
            return true;
        }

        @Override
        public boolean delete() {
            Node node = disk.find(path);
            return node != null && disk.delete(node);
        }

        @Override
        public boolean adopt(VirtualFile file, String fileName) {
            Node directory = disk.find(path);
            Node node = disk.find(((Entry) file).path);
            return directory != null && node != null && disk.move(node, directory, fileName);
        }

        @Override
        public boolean canRead() {
            return disk.find(path) != null;
        }

        @Override
        public boolean canWrite() {
            Node node = disk.find(path);
            return node != null && !node.readOnly;
        }

        @Override
        public long lastModified() {
            Node node = disk.find(path);
            return node == null ? 0L : node.modified;
        }

        @Override
        public boolean setLastModified(long lastModified) {
            Node node = disk.find(path);
            if (node == null || node.readOnly) {
                return false;
            }
            node.modified = lastModified;
            return true;
        }

        @Override
        public boolean setReadOnly(boolean readOnly) {
            Node node = disk.find(path);
            if (node == null) {
                return false;
            }
            node.readOnly = readOnly;
            return true;
        }

        @Override
        public int length() {
            Node node = disk.find(path);
            return node == null ? 0 : node.size;
        }
    }

    /** An open file for java.io streams and RandomAccessFile. */
    private static final class Accessor implements VirtualFileAccessor {
        private final Node node;
        private int position;

        Accessor(Node node, boolean writable, boolean append) {
            this.node = node;
            if (append) {
                position = node.size;
            } else if (writable && node.size > 0) {
                try {
                    node.clear();
                } catch (IOException e) {
                    throw new IllegalStateException(e);
                }
            }
        }

        @Override
        public int read(byte[] buffer, int offset, int limit) throws IOException {
            int count = node.read(position, buffer, offset, limit);
            position += count;
            return count;
        }

        @Override
        public void write(byte[] buffer, int offset, int limit) throws IOException {
            node.write(position, buffer, offset, limit);
            position += limit;
        }

        @Override
        public int tell() {
            return position;
        }

        @Override
        public void seek(int target) {
            position = target;
        }

        @Override
        public void skip(int amount) {
            position += amount;
        }

        @Override
        public int size() {
            return node.size;
        }

        @Override
        public void resize(int size) throws IOException {
            node.resize(size);
        }

        @Override
        public void close() {
        }

        @Override
        public void flush() {
        }
    }
}
