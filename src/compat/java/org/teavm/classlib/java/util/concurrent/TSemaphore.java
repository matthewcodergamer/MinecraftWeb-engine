package org.teavm.classlib.java.util.concurrent;

import java.util.concurrent.TimeUnit;

/**
 * Counting semaphore for TeaVM green threads. TeaVM's classlib has no
 * java.util.concurrent.Semaphore; the integrated server's chunk loading
 * (ChunkMap.createEmptyChunk) throws NoClassDefFoundError without it.
 *
 * <p>Java threads here share one JavaScript thread and change over only where one sleeps, so plain
 * fields are enough: nothing can run between reading {@code permits} and writing it back.
 */
public class TSemaphore {
    private int permits;
    private int waiters;
    private final boolean fair;

    public TSemaphore(int permits) {
        this(permits, false);
    }

    public TSemaphore(int permits, boolean fair) {
        this.permits = permits;
        this.fair = fair;
    }

    public void acquire() throws InterruptedException {
        acquire(1);
    }

    private static long pollDelay(int emptyPolls) {
        return Math.min(1L << Math.min(emptyPolls, 3), 8L);
    }

    public void acquire(int count) throws InterruptedException {
        checkCount(count);
        waiters++;
        int emptyPolls = 0;
        try {
            while (true) {
                if (permits >= count) {
                    permits -= count;
                    return;
                }
                Thread.sleep(pollDelay(emptyPolls++));
            }
        } finally {
            waiters--;
        }
    }

    public void acquireUninterruptibly() {
        acquireUninterruptibly(1);
    }

    public void acquireUninterruptibly(int count) {
        boolean interrupted = false;
        while (true) {
            try {
                acquire(count);
                break;
            } catch (InterruptedException e) {
                interrupted = true;
            }
        }
        if (interrupted) {
            Thread.currentThread().interrupt();
        }
    }

    public boolean tryAcquire() {
        return tryAcquire(1);
    }

    public boolean tryAcquire(int count) {
        checkCount(count);
        if (permits >= count) {
            permits -= count;
            return true;
        }
        return false;
    }

    public boolean tryAcquire(long timeout, TimeUnit unit) throws InterruptedException {
        return tryAcquire(1, timeout, unit);
    }

    public boolean tryAcquire(int count, long timeout, TimeUnit unit) throws InterruptedException {
        checkCount(count);
        long deadline = System.currentTimeMillis() + Math.max(0L, unit.toMillis(timeout));
        waiters++;
        int emptyPolls = 0;
        try {
            while (true) {
                if (permits >= count) {
                    permits -= count;
                    return true;
                }
                long remaining = deadline - System.currentTimeMillis();
                if (remaining <= 0) {
                    return false;
                }
                Thread.sleep(Math.min(remaining, pollDelay(emptyPolls++)));
            }
        } finally {
            waiters--;
        }
    }

    public void release() {
        release(1);
    }

    public void release(int count) {
        checkCount(count);
        permits += count;
    }

    public int availablePermits() {
        return permits;
    }

    public int drainPermits() {
        int drained = permits;
        permits = 0;
        return drained;
    }

    protected void reducePermits(int reduction) {
        if (reduction < 0) {
            throw new IllegalArgumentException();
        }
        permits -= reduction;
    }

    public boolean isFair() {
        return fair;
    }

    public final boolean hasQueuedThreads() {
        return waiters > 0;
    }

    public final int getQueueLength() {
        return waiters;
    }

    @Override
    public String toString() {
        return super.toString() + "[Permits = " + availablePermits() + "]";
    }

    private static void checkCount(int count) {
        if (count < 0) {
            throw new IllegalArgumentException();
        }
    }
}
