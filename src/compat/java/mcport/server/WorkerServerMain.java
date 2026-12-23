package mcport.server;

import com.mojang.authlib.GameProfile;
import com.mojang.serialization.Dynamic;
import java.net.Proxy;
import java.nio.file.Path;
import java.util.List;
import java.util.UUID;
import net.minecraft.SharedConstants;
import net.minecraft.commands.Commands;
import net.minecraft.core.HolderLookup;
import net.minecraft.core.LayeredRegistryAccess;
import net.minecraft.core.Registry;
import net.minecraft.core.registries.Registries;
import net.minecraft.nbt.NbtUtils;
import net.minecraft.resources.ResourceKey;
import net.minecraft.server.Bootstrap;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.RegistryLayer;
import net.minecraft.server.ReloadableServerResources;
import net.minecraft.server.Services;
import net.minecraft.server.WorldLoader;
import net.minecraft.server.WorldStem;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.progress.LoggingLevelLoadListener;
import net.minecraft.server.packs.repository.PackRepository;
import net.minecraft.server.packs.repository.ServerPacksSource;
import net.minecraft.server.packs.resources.CloseableResourceManager;
import net.minecraft.server.permissions.LevelBasedPermissionSet;
import net.minecraft.util.Util;
import net.minecraft.util.datafix.DataFixers;
import net.minecraft.util.worldupdate.UpgradeProgress;
import net.minecraft.world.Difficulty;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.level.GameType;
import net.minecraft.world.level.LevelSettings;
import net.minecraft.world.level.WorldDataConfiguration;
import net.minecraft.world.level.dimension.LevelStem;
import net.minecraft.world.level.entity.EntityTypeTest;
import net.minecraft.world.level.gamerules.GameRules;
import net.minecraft.world.level.levelgen.WorldDimensions;
import net.minecraft.world.level.levelgen.WorldGenSettings;
import net.minecraft.world.level.levelgen.WorldOptions;
import net.minecraft.world.level.levelgen.presets.WorldPreset;
import net.minecraft.world.level.levelgen.presets.WorldPresets;
import net.minecraft.world.level.storage.LevelDataAndDimensions;
import net.minecraft.world.level.storage.LevelDataAndDimensions.WorldDataAndGenSettings;
import net.minecraft.world.level.storage.LevelStorageSource;
import net.minecraft.world.level.storage.LevelStorageSource.LevelStorageAccess;
import net.minecraft.world.level.storage.LevelSummary;
import net.minecraft.world.level.storage.PrimaryLevelData;
import org.teavm.jso.JSObject;

/**
 * Entry point of the server worker (?server=worker): the same WebAssembly module as the page,
 * started with {@code main(["server-worker"])} inside a Web Worker. It waits for the page to ask
 * for a world, creates or opens it with the same flow as WorldOpenFlows, runs a {@link WorkerServer}
 * and carries the page's connection to it. The integrated server used to share the page's single
 * JavaScript thread with rendering; here it has a thread of its own.
 *
 * <p>Messages from the page: start {world:{...}, user, uuid, view, sim}, open/data/close {id},
 * pause {v}, dist {view, sim}, save, stop. Messages to the page: booted, stage {s}, ready {s: folder}, generator {s},
 * data/close {id}, stats {s}, saving, error {s}, stopped, log {s}.</p>
 */
public final class WorkerServerMain {
    private static final Path GAME_DIR = Path.of("/minecraft");
    private static WorkerServer server;
    private static String folder;
    private static boolean announceReady;
    private static JSObject rules;
    private static Prepared prepared;
    /** No world is loaded and the data packs for the next one are not either. */
    private static boolean mayPrepare = true;

    private WorkerServerMain() {
    }

    public static void run() {
        stage("worker-java-enter");
        try {
            SharedConstants.tryDetectVersion();
            Bootstrap.bootStrap();
        } catch (Throwable t) {
            Pipe.sendText("error", 0, "bootstrap: " + describe(t));
            return;
        }
        stage("worker-bootstrap-done");
        Pipe.send("booted", 0);
        // Opening any world needs the data fixer; build it now, while no world is waiting for it
        // when the page starts this worker from the title screen (server-link.js).
        DataFixers.getDataFixer();
        long lastStats = System.currentTimeMillis();
        int lastTicks = 0;
        for (;;) {
            Pipe.await(announceReady ? 20 : mayPrepare ? 1 : 1000);
            JSObject message;
            while ((message = Pipe.take()) != null) {
                try {
                    handle(message);
                } catch (Throwable t) {
                    Pipe.sendText("error", 0, Pipe.type(message) + ": " + describe(t));
                }
            }
            WorkerServer current = server;
            if (mayPrepare) {
                mayPrepare = false;
                if (current == null && prepared == null) {
                    prepare();
                }
            }
            if (current == null) {
                continue;
            }
            if (announceReady && current.isReady()) {
                announceReady = false;
                try {
                    applyRules(current);
                    ServerPipe.listen(current);
                    Pipe.sendText("generator", 0, current.overworld().getChunkSource().getGenerator().getClass().getName());
                    Pipe.sendText("ready", 0, folder);
                } catch (Throwable t) {
                    Pipe.sendText("error", 0, "listen: " + describe(t));
                }
            }
            // Not isStopped(): vanilla sets that before it saves the world, isShutdown() after.
            if (current.isShutdown()) {
                ServerPipe.reset();
                if (announceReady) {
                    announceReady = false;
                    Pipe.sendText("error", 0, "world: the server stopped while it was loading");
                }
                server = null;
                folder = null;
                mayPrepare = true;
                Pipe.send("stopped", 0);
                continue;
            }
            long now = System.currentTimeMillis();
            if (now - lastStats >= 5000L) {
                int ticks = current.getTickCount();
                double tps = (ticks - lastTicks) * 1000.0 / (now - lastStats);
                Pipe.sendText("stats", 0, "tps=" + Math.round(tps * 10) / 10.0
                        + " mspt=" + Math.round(current.getAverageTickTimeNanos() / 100000L) / 10.0
                        + " players=" + current.getPlayerCount()
                        + " paused=" + current.isPaused());
                lastStats = now;
                lastTicks = ticks;
            }
        }
    }

    private static void handle(JSObject message) {
        String type = Pipe.type(message);
        switch (type) {
            case "start":
                start(message);
                break;
            case "open":
                ServerPipe.open(Pipe.id(message));
                break;
            case "data":
                ServerPipe.data(Pipe.id(message), Pipe.bytes(message));
                break;
            case "close":
                ServerPipe.close(Pipe.id(message));
                break;
            case "pause":
                if (server != null) {
                    server.setClientPaused(Pipe.flag(message));
                }
                break;
            case "dist":
                if (server != null) {
                    server.setRequestedDistances(Pipe.intField(message, "view"), Pipe.intField(message, "sim"));
                }
                break;
            case "save":
                if (server != null) {
                    server.requestSave();
                }
                break;
            case "stop":
                stopServer();
                Pipe.send("stopped", 0);
                break;
            default:
                break;
        }
    }

    private static void start(JSObject message) {
        // The game's menus name folders like the desktop game ("New World (1)").
        String requested = isMenuWorld(message) ? Pipe.worldField(message, "folder")
                : sanitizeFolder(nonEmpty(Pipe.worldField(message, "folder"), nonEmpty(Pipe.worldField(message, "name"), "World")));
        if (server != null && requested.equals(folder) && !server.isStopped()) {
            server.setRequestedDistances(Pipe.intField(message, "view"), Pipe.intField(message, "sim"));
            if (!announceReady) {
                Pipe.sendText("ready", 0, folder);
            }
            return;
        }
        stopServer();
        rules = message;
        stage("worker-world-load-enter");
        try {
            server = createServer(message, requested);
            folder = requested;
            server.setRequestedDistances(Pipe.intField(message, "view"), Pipe.intField(message, "sim"));
            announceReady = true;
            stage("worker-server-spun");
        } catch (Throwable t) {
            server = null;
            folder = null;
            Pipe.sendText("error", 0, "world: " + describe(t));
        }
    }

    private static boolean isMenuWorld(JSObject message) {
        return "true".equals(Pipe.worldField(message, "menu"));
    }

    /** Saves and closes the world; returns when all of it is in the browser's storage. */
    private static void stopServer() {
        WorkerServer current = server;
        if (current == null) {
            return;
        }
        ServerPipe.reset();
        announceReady = false;
        try {
            // halt(true) would Thread.join the server thread, and a join (Object.wait) can strand a
            // TeaVM fiber; poll until the server thread has saved and ended instead.
            current.halt(false);
            long reported = System.currentTimeMillis();
            long deadline = reported + 300_000L;
            while (!current.isShutdown() && System.currentTimeMillis() < deadline) {
                Thread.sleep(20L);
                if (System.currentTimeMillis() - reported > 1000L) {
                    reported = System.currentTimeMillis();
                    Pipe.send("saving", 0);
                }
            }
        } catch (Throwable t) {
            Pipe.sendText("error", 0, "halt: " + describe(t));
        }
        server = null;
        folder = null;
        mayPrepare = true;
    }

    /** The vanilla data packs, loaded before any world asked for them. */
    private static final class Prepared {
        final List<String> packs;
        final WorldLoader.DataLoadContext context;
        final CloseableResourceManager resources;
        final ReloadableServerResources managers;
        final LayeredRegistryAccess<RegistryLayer> layers;

        Prepared(List<String> packs, WorldLoader.DataLoadContext context, CloseableResourceManager resources,
                ReloadableServerResources managers, LayeredRegistryAccess<RegistryLayer> layers) {
            this.packs = packs;
            this.context = context;
            this.resources = resources;
            this.managers = managers;
            this.layers = layers;
        }
    }

    /**
     * Loads the data packs of a world without any packs of its own, which is nearly every world,
     * while the player is still in the menus. {@link #loadStem} uses the result once, if it fits.
     */
    private static void prepare() {
        try {
            PackRepository packs = ServerPacksSource.createVanillaTrustedRepository();
            prepared = Util.<Prepared>blockUntilDone(executor -> WorldLoader.<WorldLoader.DataLoadContext, Prepared>load(
                    initConfig(new WorldLoader.PackConfig(packs, WorldDataConfiguration.DEFAULT, false, false)), context -> {
                        WorldDimensions.Complete complete = WorldPresets.createNormalWorldDimensions(context.datapackWorldRegistries())
                                .bake(context.datapackDimensions().lookupOrThrow(Registries.LEVEL_STEM));
                        return new WorldLoader.DataLoadOutput<>(context, complete.dimensionsRegistryAccess());
                    }, (resources, managers, layers, context) -> new Prepared(List.copyOf(packs.getSelectedIds()), context,
                            resources, managers, layers),
                    Util.backgroundExecutor(), executor)).get();
        } catch (Throwable t) {
            // The world request does the same work again and reports what is wrong.
            prepared = null;
        }
        stage("worker-prepared");
    }

    private static WorldLoader.InitConfig initConfig(WorldLoader.PackConfig packConfig) {
        return new WorldLoader.InitConfig(packConfig, Commands.CommandSelection.INTEGRATED, LevelBasedPermissionSet.GAMEMASTER);
    }

    /**
     * WorldLoader.load for a world, or the prepared result when the world selects the same packs and
     * features. Only the world's settings and dimensions depend on the world; they are made here.
     */
    private static WorldStem loadStem(WorldLoader.PackConfig packConfig,
            WorldLoader.WorldDataSupplier<WorldDataAndGenSettings> supplier) throws Exception {
        Prepared ready = prepared;
        prepared = null;
        if (ready != null) {
            PackRepository packs = packConfig.packRepository();
            WorldDataConfiguration config = MinecraftServer.configurePackRepository(packs, packConfig.initialDataConfig(),
                    packConfig.initMode(), packConfig.safeMode());
            if (List.copyOf(packs.getSelectedIds()).equals(ready.packs)
                    && config.enabledFeatures().equals(ready.context.dataConfiguration().enabledFeatures())) {
                WorldLoader.DataLoadOutput<WorldDataAndGenSettings> output = supplier.get(new WorldLoader.DataLoadContext(
                        ready.resources, config, ready.context.datapackWorldRegistries(), ready.context.datapackDimensions()));
                stage("worker-prepared-used");
                return new WorldStem(ready.resources, ready.managers,
                        ready.layers.replaceFrom(RegistryLayer.DIMENSIONS, output.finalDimensions()), output.cookie());
            }
            ready.resources.close();
        }
        return Util.<WorldStem>blockUntilDone(executor -> WorldLoader.load(initConfig(packConfig), supplier, WorldStem::new,
                Util.backgroundExecutor(), executor)).get();
    }

    private static WorkerServer createServer(JSObject message, String levelId) throws Exception {
        LevelStorageSource source = LevelStorageSource.createDefault(GAME_DIR.resolve("saves"));
        LevelStorageAccess access = source.validateAndCreateAccess(levelId);
        try {
            return loadServer(message, access);
        } catch (Throwable t) {
            // The page runs the world itself then, and needs the folder for it.
            access.safeClose();
            throw t;
        }
    }

    private static WorkerServer loadServer(JSObject message, LevelStorageAccess access) throws Exception {
        PackRepository packs = ServerPacksSource.createPackRepository(access);
        WorldStem stem;
        if (access.hasWorldData()) {
            stage("worker-existing-world");
            Dynamic<?> unfixed = access.getUnfixedDataTag(false);
            LevelSummary summary = access.fixAndGetSummaryFromTag(unfixed);
            if (!summary.isCompatible()) {
                throw new IllegalStateException("world was made by an incompatible version: " + summary.getWorldVersionName());
            }
            Dynamic<?> levelDataTag = DataFixers.getFileFixer().fix(access, unfixed, new UpgradeProgress());
            WorldLoader.PackConfig packConfig = LevelStorageSource.getPackConfig(levelDataTag, packs, false);
            stem = loadStem(packConfig, context -> {
                Registry<LevelStem> datapackDimensions = context.datapackDimensions().lookupOrThrow(Registries.LEVEL_STEM);
                LevelDataAndDimensions data = LevelStorageSource.getLevelDataAndDimensions(access, levelDataTag,
                        context.dataConfiguration(), datapackDimensions, context.datapackWorldRegistries());
                return new WorldLoader.DataLoadOutput<>(data.worldDataAndGenSettings(), data.dimensions().dimensionsRegistryAccess());
            });
        } else if (isMenuWorld(message)) {
            throw new IllegalStateException("no world in " + access.getLevelId());
        } else {
            stage("worker-fresh-world");
            String mode = Pipe.worldField(message, "mode");
            boolean hardcore = "hardcore".equals(mode);
            LevelSettings settings = new LevelSettings(nonEmpty(Pipe.worldField(message, "name"), "World"), gameType(mode),
                    new LevelSettings.DifficultySettings(hardcore ? Difficulty.HARD : difficulty(Pipe.worldField(message, "difficulty")),
                            hardcore, hardcore),
                    "true".equals(Pipe.worldField(message, "commands")), WorldDataConfiguration.DEFAULT);
            long seed;
            String seedText = Pipe.worldField(message, "seed");
            if (seedText.isBlank()) {
                seed = WorldOptions.randomSeed();
            } else {
                java.util.OptionalLong parsed = WorldOptions.parseSeed(seedText);
                seed = parsed.isPresent() ? parsed.getAsLong() : WorldOptions.randomSeed();
            }
            WorldOptions options = new WorldOptions(seed, !"false".equals(Pipe.worldField(message, "structures")),
                    "true".equals(Pipe.worldField(message, "bonus")));
            ResourceKey<WorldPreset> preset = worldPreset(Pipe.worldField(message, "type"));
            WorldLoader.PackConfig packConfig = new WorldLoader.PackConfig(packs, settings.dataConfiguration(), false, false);
            stem = loadStem(packConfig, context -> {
                WorldDimensions dimensions = presetDimensions(context.datapackWorldRegistries(), preset);
                WorldDimensions.Complete complete = dimensions.bake(context.datapackDimensions().lookupOrThrow(Registries.LEVEL_STEM));
                return new WorldLoader.DataLoadOutput<>(
                        new WorldDataAndGenSettings(
                                new PrimaryLevelData(settings, complete.specialWorldProperty(), complete.lifecycle()),
                                new WorldGenSettings(options, dimensions)),
                        complete.dimensionsRegistryAccess());
            });
        }
        stage("worker-world-stem-ready");
        access.saveDataTag(stem.worldDataAndGenSettings().data());
        Services services = Services.create(mcport.rt.patch.AuthPatches.createOffline(Proxy.NO_PROXY), GAME_DIR.toFile());
        GameProfile owner = new GameProfile(ownerId(message), nonEmpty(Pipe.field(message, "user"), "Player"));
        WorldStem worldStem = stem;
        return MinecraftServer.spin(thread -> new WorkerServer(thread, access, packs, worldStem, services,
                LoggingLevelLoadListener.forSingleplayer(), owner));
    }

    /** The host's game rule toggles, as ChunkBridge applied them to the integrated server. */
    private static void applyRules(WorkerServer current) {
        JSObject message = rules;
        if (message == null) {
            return;
        }
        // A world from the game's menus keeps the rules chosen there.
        boolean menu = isMenuWorld(message);
        // Same keys and defaults as ChunkBridge's setting readers (server-link.js resolves mobs).
        boolean keepInventory = "true".equals(Pipe.worldField(message, "keepInv"));
        boolean daylight = !"false".equals(Pipe.worldField(message, "daylight"));
        boolean mobs = "true".equals(Pipe.worldField(message, "mobs"));
        current.execute(() -> {
            ServerLevel level = current.overworld();
            if (level == null) {
                return;
            }
            GameRules gameRules = level.getGameRules();
            if (!menu) {
                gameRules.set(GameRules.KEEP_INVENTORY, keepInventory, current);
                gameRules.set(GameRules.ADVANCE_TIME, daylight, current);
            }
            if (!mobs) {
                gameRules.set(GameRules.SPAWN_MOBS, Boolean.FALSE, current);
                gameRules.set(GameRules.SPAWN_PATROLS, Boolean.FALSE, current);
                gameRules.set(GameRules.SPAWN_WANDERING_TRADERS, Boolean.FALSE, current);
                gameRules.set(GameRules.SPAWN_WARDENS, Boolean.FALSE, current);
                gameRules.set(GameRules.SPAWN_PHANTOMS, Boolean.FALSE, current);
                if (level.getGameTime() < 1200L) {
                    List<? extends Entity> entities = level.getEntities(EntityTypeTest.forClass(Entity.class),
                            entity -> !(entity instanceof Player));
                    for (Entity entity : entities) {
                        entity.discard();
                    }
                }
            }
        });
    }

    private static UUID ownerId(JSObject message) {
        String text = Pipe.field(message, "uuid");
        try {
            if (!text.isEmpty()) {
                return UUID.fromString(text);
            }
        } catch (IllegalArgumentException ignored) {
        }
        return UUID.nameUUIDFromBytes(("OfflinePlayer:" + nonEmpty(Pipe.field(message, "user"), "Player")).getBytes());
    }

    private static WorldDimensions presetDimensions(HolderLookup.Provider provider, ResourceKey<WorldPreset> preset) {
        if (preset == WorldPresets.NORMAL) {
            return WorldPresets.createNormalWorldDimensions(provider);
        }
        return provider.lookupOrThrow(Registries.WORLD_PRESET).getOrThrow(preset).value().createWorldDimensions();
    }

    private static ResourceKey<WorldPreset> worldPreset(String type) {
        if ("flat".equals(type)) {
            return WorldPresets.FLAT;
        }
        if ("large_biomes".equals(type) || "largeBiomes".equals(type)) {
            return WorldPresets.LARGE_BIOMES;
        }
        if ("amplified".equals(type)) {
            return WorldPresets.AMPLIFIED;
        }
        if ("single_biome".equals(type) || "singleBiome".equals(type)) {
            return WorldPresets.SINGLE_BIOME_SURFACE;
        }
        if ("debug".equals(type)) {
            return WorldPresets.DEBUG;
        }
        return WorldPresets.NORMAL;
    }

    private static GameType gameType(String mode) {
        if ("creative".equals(mode)) {
            return GameType.CREATIVE;
        }
        if ("adventure".equals(mode)) {
            return GameType.ADVENTURE;
        }
        if ("spectator".equals(mode)) {
            return GameType.SPECTATOR;
        }
        return GameType.SURVIVAL;
    }

    private static Difficulty difficulty(String name) {
        Difficulty value = name == null || name.isEmpty() ? null : Difficulty.byName(name);
        return value == null ? Difficulty.NORMAL : value;
    }

    /** Same folder names as ChunkBridge, so a world keeps its folder whichever side created it. */
    static String sanitizeFolder(String raw) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < raw.length() && sb.length() < 48; i++) {
            char c = raw.charAt(i);
            if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_') {
                sb.append(c);
            } else if (c == ' ') {
                sb.append('_');
            }
        }
        return sb.length() == 0 ? "world" : sb.toString();
    }

    private static String nonEmpty(String value, String fallback) {
        return value == null || value.isEmpty() ? fallback : value;
    }

    private static void stage(String stage) {
        Pipe.sendText("stage", 0, stage);
    }

    private static String describe(Throwable t) {
        StringBuilder sb = new StringBuilder();
        Throwable cur = t;
        for (int depth = 0; cur != null && depth < 4; depth++, cur = cur.getCause()) {
            if (depth > 0) {
                sb.append(" <- ");
            }
            sb.append(cur.getClass().getName()).append(": ").append(cur.getMessage());
            StackTraceElement[] trace = cur.getStackTrace();
            for (int i = 0; trace != null && i < Math.min(6, trace.length); i++) {
                sb.append(" @").append(trace[i]);
            }
        }
        return sb.toString();
    }
}
