package org.teavm.classlib.java.nio.channels;

import java.io.IOException;
import java.util.Set;
import mcport.rt.ClasspathResources;
import mcport.rt.fs.BrowserDisk;
import mcport.rt.fs.SaveDisk;
import org.teavm.classlib.java.nio.TByteBuffer;
import org.teavm.classlib.java.nio.file.TNoSuchFileException;
import org.teavm.classlib.java.nio.file.TOpenOption;
import org.teavm.classlib.java.nio.file.TPath;
import org.teavm.classlib.java.nio.file.TStandardOpenOption;
import org.teavm.classlib.java.nio.file.attribute.TFileAttribute;

/**
 * TeaVM class-library extension for {@code java.nio.channels.FileChannel}.
 *
 * <p>TeaVM 0.16 ships no FileChannel at all. Minecraft's session lock, telemetry log and region
 * files all open channels through {@code FileChannel.open}. A channel works directly on the file in
 * {@link BrowserDisk}, the same one java.io and {@code Files} see, so writes are visible at once and
 * {@code SaveDisk} stores them. A file that is not on the disk is looked up in the client's
 * resource archive, read-only.</p>
 */
public class TFileChannel {
    private final BrowserDisk.Node file;
    /** Contents from the resource archive when there is no file. */
    private final byte[] resource;
    private final boolean writable;
    private final boolean append;
    private int position;
    private boolean open = true;

    protected TFileChannel() {
        this(null, new byte[0], false, false);
    }

    private TFileChannel(BrowserDisk.Node file, byte[] resource, boolean writable, boolean append) {
        this.file = file;
        this.resource = resource;
        this.writable = writable;
        this.append = append;
    }

    // ---- open -----------------------------------------------------------------------------

    public static TFileChannel open(TPath path, TOpenOption... options) throws IOException {
        return open0(path, options);
    }

    public static TFileChannel open(TPath path, Set<? extends TOpenOption> options,
            TFileAttribute<?>... attrs) throws IOException {
        return open0(path, options.toArray(new TOpenOption[0]));
    }

    private static TFileChannel open0(TPath path, TOpenOption[] options) throws IOException {
        String name = path.toString();
        boolean write = false;
        boolean create = false;
        boolean createNew = false;
        boolean append = false;
        boolean truncate = false;
        for (TOpenOption option : options) {
            if (option == TStandardOpenOption.WRITE) {
                write = true;
            } else if (option == TStandardOpenOption.CREATE) {
                create = true;
            } else if (option == TStandardOpenOption.CREATE_NEW) {
                createNew = true;
            } else if (option == TStandardOpenOption.APPEND) {
                write = true;
                append = true;
            } else if (option == TStandardOpenOption.TRUNCATE_EXISTING) {
                truncate = true;
            }
        }
        // As in the JDK, creating and truncating only mean something for a channel that writes.
        create = write && (create || createNew);
        truncate = write && truncate;
        BrowserDisk disk = BrowserDisk.get();
        BrowserDisk.Node file = disk.find(name);
        if (file != null) {
            if (createNew && write) {
                throw new IOException("File already exists: " + name);
            }
            if (file.isDirectory()) {
                throw new IOException(name + " is a directory");
            }
            if (truncate) {
                file.clear();
            } else {
                SaveDisk.ensureLoaded(file);
            }
        } else {
            byte[] resource = resource(name);
            if (resource != null && !write) {
                return new TFileChannel(null, resource, false, false);
            }
            if (!create) {
                throw new TNoSuchFileException(name);
            }
            file = disk.createFile(name);
            if (resource != null && !truncate) {
                file.write(0, resource, 0, resource.length);
            }
        }
        TFileChannel channel = new TFileChannel(file, null, write, append);
        if (append) {
            channel.position = file.size();
        }
        return channel;
    }

    private static byte[] resource(String path) {
        String key = path;
        while (key.startsWith("/")) {
            key = key.substring(1);
        }
        byte[] data = ClasspathResources.bytes(key);
        if (data == null && key.startsWith("minecraft/")) {
            data = ClasspathResources.bytes(key.substring("minecraft/".length()));
        }
        return data;
    }

    // ---- channel API ----------------------------------------------------------------------

    private void check(boolean writing) throws IOException {
        if (!open) {
            throw new TClosedChannelException();
        }
        if (writing && !writable) {
            throw new TNonWritableChannelException();
        }
    }

    public int read(TByteBuffer dst) throws IOException {
        int count = read(dst, position);
        if (count > 0) {
            position += count;
        }
        return count;
    }

    public int read(TByteBuffer dst, long at) throws IOException {
        check(false);
        int size = file != null ? file.size() : resource.length;
        if (at < 0) {
            throw new IllegalArgumentException("Negative position");
        }
        if (at >= size) {
            return dst.hasRemaining() ? -1 : 0;
        }
        int start = (int) at;
        int count = Math.min(dst.remaining(), size - start);
        if (file == null) {
            dst.put(resource, start, count);
            return count;
        }
        if (dst.hasArray()) {
            file.read(start, dst.array(), dst.arrayOffset() + dst.position(), count);
            dst.position(dst.position() + count);
        } else {
            byte[] bytes = new byte[count];
            file.read(start, bytes, 0, count);
            dst.put(bytes, 0, count);
        }
        return count;
    }

    public int write(TByteBuffer src) throws IOException {
        check(true);
        if (append) {
            position = file.size();
        }
        int count = write(src, position);
        position += count;
        return count;
    }

    public int write(TByteBuffer src, long at) throws IOException {
        check(true);
        int count = src.remaining();
        if (at < 0) {
            throw new IllegalArgumentException("Negative position");
        }
        if (at + count > Integer.MAX_VALUE) {
            throw new IOException("File too large");
        }
        if (src.hasArray()) {
            file.write((int) at, src.array(), src.arrayOffset() + src.position(), count);
            src.position(src.position() + count);
        } else {
            byte[] bytes = new byte[count];
            src.get(bytes, 0, count);
            file.write((int) at, bytes, 0, count);
        }
        return count;
    }

    public long position() throws IOException {
        return position;
    }

    public TFileChannel position(long newPosition) throws IOException {
        if (newPosition < 0) {
            throw new IllegalArgumentException("Negative position");
        }
        this.position = (int) Math.min(newPosition, Integer.MAX_VALUE);
        return this;
    }

    public long size() throws IOException {
        check(false);
        return file != null ? file.size() : resource.length;
    }

    public TFileChannel truncate(long newSize) throws IOException {
        check(true);
        if (newSize < 0) {
            throw new IllegalArgumentException("Negative size");
        }
        if (newSize < file.size()) {
            file.resize((int) newSize);
        }
        if (position > newSize) {
            position = (int) newSize;
        }
        return this;
    }

    public void force(boolean metaData) throws IOException {
    }

    public boolean isOpen() {
        return open;
    }

    public void close() throws IOException {
        open = false;
    }

    public TFileLock tryLock() throws IOException {
        return new TFileLock(this, 0, Long.MAX_VALUE, false);
    }

    public TFileLock tryLock(long position, long size, boolean shared) throws IOException {
        return new TFileLock(this, position, size, shared);
    }

    public TFileLock lock() throws IOException {
        return tryLock();
    }

    public TFileLock lock(long position, long size, boolean shared) throws IOException {
        return new TFileLock(this, position, size, shared);
    }
}
