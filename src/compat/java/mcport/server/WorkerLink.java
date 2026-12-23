package mcport.server;

import io.netty.bootstrap.Bootstrap;
import io.netty.bootstrap.ServerBootstrap;
import io.netty.buffer.Unpooled;
import io.netty.channel.Channel;
import io.netty.channel.ChannelFuture;
import io.netty.channel.ChannelInitializer;
import io.netty.channel.local.LocalAddress;
import io.netty.channel.local.LocalChannel;
import io.netty.channel.local.LocalServerChannel;
import java.util.HashMap;
import java.util.Map;
import mcport.rt.BrowserRuntime;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.screens.GenericMessageScreen;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.client.multiplayer.ClientHandshakePacketListenerImpl;
import net.minecraft.client.multiplayer.LevelLoadTracker;
import net.minecraft.network.Connection;
import net.minecraft.network.chat.Component;
import net.minecraft.network.protocol.PacketFlow;
import net.minecraft.network.protocol.login.ServerboundHelloPacket;
import net.minecraft.server.network.EventLoopGroupHolder;
import org.teavm.jso.JSBody;
import org.teavm.jso.JSObject;

/**
 * Page side of the server worker (?server=worker). Instead of starting an IntegratedServer on the
 * page's thread, a world request goes to the worker (web/native/server-link.js starts it); once the
 * worker reports the world ready, the client connects to it like to a remote server, through a
 * local Netty channel whose other end is the worker. To the rest of the client this looks like a
 * singleplayer world ({@link #isLocalServer}), so quitting saves and returns to the title screen.
 */
public final class WorkerLink {
    private static boolean pumpStarted;
    private static volatile boolean serverReady;
    private static volatile String serverError;
    private static volatile boolean serverStopped;
    /** The world the worker was asked for and has not closed yet, or null. */
    private static String worldFolder;
    private static boolean worldFromMenu;
    private static LocalAddress pipeAddress;
    private static final Map<Integer, Channel> CHILDREN = new HashMap<>();
    private static int nextId = 1;
    private static int pendingChildId;
    private static Connection connection;
    private static boolean lastPaused;
    private static int lastView = -1;
    private static int lastSimulation = -1;

    private WorkerLink() {
    }

    /** Whether worlds run in the server worker (?server=worker and the glue script is loaded). */
    @JSBody(script = "return !!(globalThis.__mcServerLink && globalThis.__mcServerLink.enabled);")
    public static native boolean enabled();

    /** Local Netty addresses of the worker pipes start with this (see {@link #isMemoryConnection}). */
    static final String PIPE_PREFIX = "mc-worker-pipe";

    /**
     * Body of {@code Connection.isMemoryConnection()} (patches/rules.txt). Vanilla answers
     * {@code channel instanceof LocalChannel || channel instanceof LocalServerChannel}; the channel
     * field is set together with the remote address (channelActive), so for every other connection
     * "the remote address is a LocalAddress" is the same answer. The worker pipes are local Netty
     * channels too, but they carry a real serialized connection between two Java instances: the
     * client must load registries and tags from the packets, as from a remote server, instead of
     * expecting to share an integrated server's static registries.
     */
    public static boolean isMemoryConnection(Connection connection) {
        java.net.SocketAddress address = connection.getRemoteAddress();
        if (!(address instanceof LocalAddress)) {
            return false;
        }
        return !((LocalAddress) address).id().startsWith(PIPE_PREFIX);
    }

    /** Body of {@code Minecraft.isLocalServer()} (patches/rules.txt): true for a worker world too. */
    public static boolean isLocalServer(Minecraft minecraft) {
        return minecraft.getSingleplayerServer() != null || (connection != null && connection.isConnected());
    }

    /**
     * Asks the worker for the world and shows a screen that connects once it is ready.
     *
     * @param menu a world from the game's own menus: its settings are already in its folder
     */
    public static void startWorld(Minecraft minecraft, String folder, boolean newWorld, boolean menu) {
        startPump();
        releaseWorld();
        serverReady = false;
        serverError = null;
        worldFolder = folder;
        worldFromMenu = menu;
        lastPaused = false;
        int view = minecraft.options.renderDistance().get();
        int simulation = minecraft.options.simulationDistance().get();
        lastView = view;
        lastSimulation = simulation;
        requestWorld(folder, minecraft.getUser().getName(), String.valueOf(minecraft.getUser().getProfileId()), view, simulation, menu);
        BrowserRuntime.report("stage", "worker-world-requested");
        minecraft.gui.setScreen(new ConnectingScreen(minecraft, newWorld));
    }

    @JSBody(params = {"folder", "user", "uuid", "view", "sim", "menu"},
            script = "globalThis.__mcServerLink.start(folder, user, uuid, view, sim, menu);")
    private static native void requestWorld(String folder, String user, String uuid, int view, int simulation, boolean menu);

    /**
     * Has the worker save and close its world and waits for it, so that the page (world list, edit,
     * delete) or the next visit finds all of it in the browser's storage.
     */
    public static void releaseWorld() {
        String folder = worldFolder;
        if (folder == null) {
            return;
        }
        worldFolder = null;
        if (enabled()) {
            serverStopped = false;
            Pipe.send("stop", 0);
            long started = System.currentTimeMillis();
            while (!serverStopped) {
                try {
                    Thread.sleep(20L);
                } catch (InterruptedException e) {
                    break;
                }
                // The worker reports its progress every second or so while it saves.
                if (System.currentTimeMillis() - started > SAVE_SILENCE_MS && silentMs() > SAVE_SILENCE_MS) {
                    BrowserRuntime.report("error", "worker-world: no answer while saving " + folder);
                    stopWorker();
                    mcport.bridge.ChunkBridge.onWorkerFailed(false);
                    break;
                }
            }
            BrowserRuntime.report("worker-world-closed", folder + " in " + (System.currentTimeMillis() - started) + " ms");
        }
        mcport.rt.fs.SaveDisk.refresh(folder);
    }

    /** The worker did not get the world running: the page takes over, with the same world. */
    private static void fallBack(Minecraft minecraft) {
        String folder = worldFolder;
        worldFolder = null;
        // Ending the worker also frees its claim on the world.
        stopWorker();
        mcport.rt.fs.SaveDisk.refresh(folder);
        minecraft.gui.setScreen(new TitleScreen());
        mcport.bridge.ChunkBridge.onWorkerFailed(!worldFromMenu);
        if (worldFromMenu) {
            WorldStart.openOnPage(folder);
        }
    }

    /** Called every client tick (ChunkBridge.pump): pause and distance changes go to the worker. */
    public static void tick(Minecraft minecraft) {
        if (connection == null || !connection.isConnected()) {
            return;
        }
        boolean paused = minecraft.gui.isPausing();
        if (paused != lastPaused) {
            lastPaused = paused;
            Pipe.sendFlag("pause", 0, paused);
        }
        int view = minecraft.options.renderDistance().get();
        int simulation = minecraft.options.simulationDistance().get();
        if (view != lastView || simulation != lastSimulation) {
            lastView = view;
            lastSimulation = simulation;
            sendDistances(view, simulation);
        }
    }

    private static final long WORKER_SILENCE_MS = 120_000L;
    private static final long SAVE_SILENCE_MS = 30_000L;

    /** Milliseconds since the worker last sent anything (0 before it was started). */
    @JSBody(script = "var l = globalThis.__mcServerLink; return l && l.lastMessageAt ? performance.now() - l.lastMessageAt : 0;")
    private static native double silentMs();

    @JSBody(script = "var l = globalThis.__mcServerLink; if (l && l.terminate) l.terminate();")
    private static native void stopWorker();

    @JSBody(params = {"view", "sim"}, script = "var p = globalThis.__mcPipe; if (p) p.send({t: 'dist', id: 0, view: view, sim: sim});")
    private static native void sendDistances(int view, int simulation);

    private static void startPump() {
        if (pumpStarted) {
            return;
        }
        pumpStarted = true;
        Thread pump = new Thread(WorkerLink::pump, "Server worker pipe");
        pump.setDaemon(true);
        pump.start();
    }

    private static void pump() {
        for (;;) {
            Pipe.await(1000);
            JSObject message;
            while ((message = Pipe.take()) != null) {
                String type = Pipe.type(message);
                try {
                    switch (type) {
                        case "ready":
                            serverReady = true;
                            break;
                        case "error":
                            serverError = Pipe.field(message, "s");
                            break;
                        case "data": {
                            Channel child = CHILDREN.get(Pipe.id(message));
                            byte[] bytes = Pipe.bytes(message);
                            if (child != null && bytes != null) {
                                child.writeAndFlush(Unpooled.wrappedBuffer(bytes));
                            }
                            break;
                        }
                        case "close": {
                            Channel child = CHILDREN.remove(Pipe.id(message));
                            if (child != null) {
                                child.close();
                            }
                            break;
                        }
                        case "generator":
                            mcport.bridge.ChunkBridge.reportGenerator(Pipe.field(message, "s"));
                            break;
                        case "stopped":
                            serverReady = false;
                            serverStopped = true;
                            break;
                        default:
                            break;
                    }
                } catch (Throwable t) {
                    BrowserRuntime.report("error", "worker-pipe " + type + ": " + BrowserRuntime.describe(t));
                }
            }
        }
    }

    private static void listen() {
        if (pipeAddress != null) {
            return;
        }
        ChannelFuture bound = new ServerBootstrap()
                .channel(LocalServerChannel.class)
                .childHandler(new ChannelInitializer<Channel>() {
                    @Override
                    protected void initChannel(Channel channel) {
                        int id = pendingChildId;
                        CHILDREN.put(id, channel);
                        channel.pipeline().addLast(new PipeHandler(id));
                    }
                })
                .group(EventLoopGroupHolder.local().eventLoopGroup())
                .localAddress(new LocalAddress(PIPE_PREFIX + "-page"))
                .bind()
                .syncUninterruptibly();
        pipeAddress = (LocalAddress) bound.channel().localAddress();
    }

    /** Opens a serialized client connection whose bytes go to the worker. */
    private static Connection connect() {
        listen();
        int id = nextId++;
        pendingChildId = id;
        Pipe.send("open", id);
        Connection pending = new Connection(PacketFlow.CLIENTBOUND);
        new Bootstrap()
                .group(EventLoopGroupHolder.local().eventLoopGroup())
                .handler(new ChannelInitializer<Channel>() {
                    @Override
                    protected void initChannel(Channel channel) {
                        Connection.configureSerialization(channel.pipeline(), PacketFlow.CLIENTBOUND, false, null);
                        pending.configurePacketHandler(channel.pipeline());
                    }
                })
                .channel(LocalChannel.class)
                .connect(pipeAddress)
                .syncUninterruptibly();
        return pending;
    }

    /**
     * Static fields of server-side interfaces the client reads. With an integrated server on the page,
     * the server's own startup initialized them before the client ever looked; without one, the first
     * read came from ClientPacketListener's constructor and found PermissionSet.NO_PERMISSIONS null
     * (a WebAssembly null trap the first time a command was checked). Reading them here, from code
     * that runs first, makes TeaVM run their initializers.
     */
    private static void initServerSideStatics() {
        Object[] values = {
                net.minecraft.server.permissions.PermissionSet.NO_PERMISSIONS,
                net.minecraft.server.permissions.PermissionSet.ALL_PERMISSIONS,
                net.minecraft.server.permissions.LevelBasedPermissionSet.ALL,
                net.minecraft.server.permissions.LevelBasedPermissionSet.OWNER,
        };
        int missing = 0;
        for (Object value : values) {
            if (value == null) {
                missing++;
            }
        }
        BrowserRuntime.report("worker-statics", missing == 0 ? "ok" : missing + " still null");
    }

    /**
     * "Loading world" screen while the worker prepares the world; it then connects and, like
     * ConnectScreen, ticks the connection through login and configuration until the client's own
     * level loading screen replaces it.
     */
    static final class ConnectingScreen extends GenericMessageScreen {
        private final Minecraft client;
        private final boolean newWorld;
        private Connection pending;
        private boolean failed;

        ConnectingScreen(Minecraft client, boolean newWorld) {
            super(Component.translatable(newWorld ? "createWorld.preparing" : "selectWorld.data_read"));
            this.client = client;
            this.newWorld = newWorld;
        }

        @Override
        public void tick() {
            if (this.failed) {
                return;
            }
            if (this.pending == null) {
                if (serverError != null) {
                    this.failed = true;
                    BrowserRuntime.report("error", "worker-world: " + serverError);
                    BrowserRuntime.report("stage", "worker-world-failed");
                    fallBack(this.client);
                    return;
                }
                if (!serverReady) {
                    // The worker reports every stage of loading; minutes of silence mean it died
                    // (a crashed or killed worker posts nothing). Run the world on the page instead.
                    if (silentMs() > WORKER_SILENCE_MS) {
                        this.failed = true;
                        BrowserRuntime.report("error", "worker-world: no message from the server worker for "
                                + (WORKER_SILENCE_MS / 1000) + " s");
                        fallBack(this.client);
                    }
                    return;
                }
                try {
                    BrowserRuntime.report("stage", "worker-connect-enter");
                    initServerSideStatics();
                    this.pending = connect();
                    connection = this.pending;
                    this.pending.initiateServerboundPlayConnection("worker", 0,
                            new ClientHandshakePacketListenerImpl(this.pending, this.client, null, new TitleScreen(), this.newWorld,
                                    null, status -> { }, new LevelLoadTracker(), null));
                    this.pending.send(new ServerboundHelloPacket(this.client.getUser().getName(), this.client.getUser().getProfileId()));
                    BrowserRuntime.report("stage", "worker-login-sent");
                } catch (Throwable t) {
                    this.failed = true;
                    BrowserRuntime.report("error", "worker-connect: " + BrowserRuntime.describe(t));
                    fallBack(this.client);
                }
                return;
            }
            if (this.pending.isConnected()) {
                this.pending.tick();
            } else {
                this.pending.handleDisconnection();
            }
        }
    }
}
