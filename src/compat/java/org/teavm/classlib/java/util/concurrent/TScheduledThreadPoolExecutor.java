package org.teavm.classlib.java.util.concurrent;

import java.util.concurrent.Callable;
import java.util.concurrent.Delayed;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.LinkedBlockingDeque;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/**
 * The game's server list keeps its ping threads in one of these. Work goes through the thread pool;
 * a delayed or repeated task occupies a pool thread that sleeps until the task is due.
 */
public class TScheduledThreadPoolExecutor extends ThreadPoolExecutor implements ScheduledExecutorService {
    public TScheduledThreadPoolExecutor(int corePoolSize) {
        this(corePoolSize, Thread::new);
    }

    public TScheduledThreadPoolExecutor(int corePoolSize, ThreadFactory threadFactory) {
        super(Math.max(1, corePoolSize), Integer.MAX_VALUE, 0L, TimeUnit.NANOSECONDS, new LinkedBlockingDeque<>(),
                threadFactory);
    }

    private <V> ScheduledFuture<V> start(Callable<V> callable, long delay, long period, boolean fixedRate, TimeUnit unit) {
        if (isShutdown()) {
            throw new RejectedExecutionException();
        }
        Task<V> task = new Task<>(callable, System.nanoTime() + unit.toNanos(Math.max(0, delay)), unit.toNanos(period), fixedRate);
        execute(task);
        return task;
    }

    @Override
    public ScheduledFuture<?> schedule(Runnable command, long delay, TimeUnit unit) {
        return start(() -> {
            command.run();
            return null;
        }, delay, 0, false, unit);
    }

    @Override
    public <V> ScheduledFuture<V> schedule(Callable<V> callable, long delay, TimeUnit unit) {
        return start(callable, delay, 0, false, unit);
    }

    @Override
    public ScheduledFuture<?> scheduleAtFixedRate(Runnable command, long initialDelay, long period, TimeUnit unit) {
        return start(() -> {
            command.run();
            return null;
        }, initialDelay, period, true, unit);
    }

    @Override
    public ScheduledFuture<?> scheduleWithFixedDelay(Runnable command, long initialDelay, long delay, TimeUnit unit) {
        return start(() -> {
            command.run();
            return null;
        }, initialDelay, delay, false, unit);
    }

    private final class Task<V> implements ScheduledFuture<V>, Runnable {
        private final Callable<V> callable;
        private final FutureTask<V> result;
        private final long period;
        private final boolean fixedRate;
        private volatile long due;

        Task(Callable<V> callable, long due, long period, boolean fixedRate) {
            this.callable = callable;
            this.result = new FutureTask<>(callable);
            this.due = due;
            this.period = period;
            this.fixedRate = fixedRate;
        }

        @Override
        public void run() {
            try {
                while (!result.isCancelled()) {
                    long wait = due - System.nanoTime();
                    if (wait > 0) {
                        Thread.sleep((wait + 999999L) / 1000000L);
                        continue;
                    }
                    if (period <= 0) {
                        result.run();
                        return;
                    }
                    if (isShutdown()) {
                        result.cancel(false);
                        return;
                    }
                    try {
                        callable.call();
                    } catch (Throwable t) {
                        // As in the JDK, a task that throws is not run again and its future reports the error.
                        failed = t;
                        result.cancel(false);
                        return;
                    }
                    due = (fixedRate ? due : System.nanoTime()) + period;
                }
            } catch (InterruptedException e) {
                result.cancel(false);
            }
        }

        private volatile Throwable failed;

        @Override
        public long getDelay(TimeUnit unit) {
            return unit.convert(due - System.nanoTime(), TimeUnit.NANOSECONDS);
        }

        @Override
        public int compareTo(Delayed other) {
            return Long.compare(getDelay(TimeUnit.NANOSECONDS), other.getDelay(TimeUnit.NANOSECONDS));
        }

        @Override
        public boolean cancel(boolean mayInterruptIfRunning) {
            return result.cancel(mayInterruptIfRunning);
        }

        @Override
        public boolean isCancelled() {
            return failed == null && result.isCancelled();
        }

        @Override
        public boolean isDone() {
            return result.isDone();
        }

        @Override
        public V get() throws InterruptedException, ExecutionException {
            try {
                return result.get();
            } catch (java.util.concurrent.CancellationException e) {
                if (failed != null) {
                    throw new ExecutionException(failed);
                }
                throw e;
            }
        }

        @Override
        public V get(long timeout, TimeUnit unit) throws InterruptedException, ExecutionException, TimeoutException {
            try {
                return result.get(timeout, unit);
            } catch (java.util.concurrent.CancellationException e) {
                if (failed != null) {
                    throw new ExecutionException(failed);
                }
                throw e;
            }
        }
    }
}
