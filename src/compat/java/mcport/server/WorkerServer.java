package mcport.server;

import com.mojang.authlib.GameProfile;
import java.net.Proxy;
import java.nio.file.Path;
import java.util.Optional;
import java.util.function.BooleanSupplier;
import mcport.rt.fs.SaveDisk;
import net.minecraft.SharedConstants;
import net.minecraft.SystemReport;
import net.minecraft.core.BlockPos;
import net.minecraft.core.GlobalPos;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.Services;
import net.minecraft.server.WorldStem;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.server.level.progress.LevelLoadListener;
import net.minecraft.server.notifications.NotificationManager;
import net.minecraft.server.packs.repository.PackRepository;
import net.minecraft.server.permissions.LevelBasedPermissionSet;
import net.minecraft.server.permissions.PermissionSet;
import net.minecraft.server.players.NameAndId;
import net.minecraft.server.players.PlayerList;
import net.minecraft.stats.Stats;
import net.minecraft.util.ProblemReporter;
import net.minecraft.util.datafix.DataFixers;
import net.minecraft.util.debugchart.LocalSampleLogger;
import net.minecraft.util.debugchart.SampleLogger;
import net.minecraft.world.level.gamerules.GameRules;
import net.minecraft.world.level.storage.LevelStorageSource.LevelStorageAccess;
import net.minecraft.world.level.storage.TagValueInput;
import net.minecraft.world.level.storage.ValueInput;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The singleplayer server when it runs in its own Web Worker (?server=worker).
 *
 * <p>It is Mojang's IntegratedServer without the {@code Minecraft} instance it would normally
 * live next to: the client is in another JavaScript thread and reaches this server through a
 * serialized connection (see {@link ServerPipe}). Everything the integrated server took from the
 * client is passed in or sent as messages: the owner's profile, the view and simulation
 * distances, and whether the game is paused. Pausing and saving follow IntegratedServer: the
 * world stops ticking while the owner has a pause menu open or nobody is connected, and is saved
 * as it pauses.</p>
 */
public final class WorkerServer extends MinecraftServer {
    private static final Logger LOGGER = LoggerFactory.getLogger(WorkerServer.class);
    private static final long PLAYER_SAVE_MS = 15_000L;
    private volatile boolean clientPaused;
    private volatile int requestedViewDistance = 4;
    private volatile int requestedSimulationDistance = 5;
    private boolean paused = true;
    private int appliedSimulationDistance;
    private volatile boolean saveRequested;
    private long playersSavedAt = System.currentTimeMillis();
    private final LocalSampleLogger tickTimes = new LocalSampleLogger(1);

    public WorkerServer(Thread serverThread, LevelStorageAccess access, PackRepository packRepository, WorldStem worldStem,
            Services services, LevelLoadListener levelLoadListener, GameProfile owner) {
        super(serverThread, access, packRepository, worldStem, Optional.<GameRules>empty(), Proxy.NO_PROXY,
                DataFixers.getDataFixer(), services, levelLoadListener, false, new NotificationManager());
        this.setSingleplayerProfile(owner);
        this.setPlayerList(new PlayerList(this, this.registries(), this.playerDataStorage, this.notificationManager()) {
        });
    }

    @Override
    protected boolean initServer() {
        // Offline: the owner logs in through the singleplayer-profile shortcut in
        // ServerLoginPacketListenerImpl, so no Mojang session server is ever asked.
        this.setUsesAuthentication(false);
        this.loadLevel();
        GameProfile host = this.getSingleplayerProfile();
        String levelName = this.getWorldData().getLevelName();
        this.setMotd(host != null ? host.name() + " - " + levelName : levelName);
        this.saveEverything(false, true, true);
        return true;
    }

    /** Pause state of the owner's game (pause menu open), sent from the page each time it changes. */
    public void setClientPaused(boolean value) {
        this.clientPaused = value;
    }

    /** Saves everything at the next tick: the page is going to the background and may never return. */
    public void requestSave() {
        this.saveRequested = true;
    }

    public void setRequestedDistances(int view, int simulation) {
        if (view > 0) {
            this.requestedViewDistance = view;
        }
        if (simulation > 0) {
            this.requestedSimulationDistance = simulation;
        }
    }

    @Override
    public boolean isPaused() {
        return this.paused;
    }

    @Override
    protected void tickServer(BooleanSupplier haveTime) {
        boolean wasPaused = this.paused;
        this.paused = this.clientPaused || this.getPlayerList().getPlayers().isEmpty();
        if (!wasPaused && this.paused) {
            ServerPipe.log("Saving and pausing game...");
            this.saveRequested = true;
        }
        if (this.saveRequested) {
            this.saveRequested = false;
            this.playersSavedAt = System.currentTimeMillis();
            this.saveEverything(true, false, false);
            SaveDisk.soon();
        } else if (System.currentTimeMillis() - this.playersSavedAt > PLAYER_SAVE_MS && !this.paused) {
            // Changed chunks are saved as the game goes; vanilla saves players every five minutes.
            // A phone can end the tab at any time, and what was mined should not be in neither place.
            this.playersSavedAt = System.currentTimeMillis();
            this.getPlayerList().saveAll();
        }
        if (this.paused) {
            this.tickConnection();
            for (ServerPlayer player : this.getPlayerList().getPlayers()) {
                player.awardStat(Stats.TOTAL_WORLD_TIME);
            }
            return;
        }
        if (wasPaused) {
            this.forceGameTimeSynchronization();
        }
        super.tickServer(haveTime);
        int view = Math.max(2, this.requestedViewDistance);
        if (view != this.getPlayerList().getViewDistance()) {
            this.getPlayerList().setViewDistance(view);
        }
        int simulation = Math.max(2, this.requestedSimulationDistance);
        if (simulation != this.appliedSimulationDistance) {
            this.getPlayerList().setSimulationDistance(simulation);
            this.appliedSimulationDistance = simulation;
        }
    }

    /** Loads the owner's surroundings first, as IntegratedServer does, instead of the world's spawn. */
    @Override
    protected GlobalPos selectLevelLoadFocusPos() {
        GameProfile owner = this.getSingleplayerProfile();
        Optional<CompoundTag> data = owner == null ? Optional.empty() : this.playerDataStorage.load(new NameAndId(owner.id(), owner.name()));
        if (data.isPresent()) {
            try (ProblemReporter.ScopedCollector reporter = new ProblemReporter.ScopedCollector(LOGGER)) {
                ValueInput input = TagValueInput.create(reporter, this.registryAccess(), data.get());
                ServerPlayer.SavedPosition saved = input.read(ServerPlayer.SavedPosition.MAP_CODEC)
                        .orElse(ServerPlayer.SavedPosition.EMPTY);
                if (saved.dimension().isPresent() && saved.position().isPresent()) {
                    return new GlobalPos(saved.dimension().get(), BlockPos.containing(saved.position().get()));
                }
            }
        }
        return super.selectLevelLoadFocusPos();
    }

    @Override
    public int getCompressionThreshold() {
        // Both ends are in the same tab: compressing every packet only costs time.
        return -1;
    }

    @Override
    protected SampleLogger getTickTimeLogger() {
        return this.tickTimes;
    }

    @Override
    public boolean isTickTimeLoggingEnabled() {
        return false;
    }

    @Override
    public boolean shouldRconBroadcast() {
        return true;
    }

    @Override
    public boolean shouldInformAdmins() {
        return true;
    }

    @Override
    public boolean isDedicatedServer() {
        return false;
    }

    @Override
    public int getRateLimitPacketsPerSecond() {
        return 0;
    }

    @Override
    public int getCommandSpamThresholdSeconds() {
        return 0;
    }

    @Override
    public int getChatSpamThresholdSeconds() {
        return 0;
    }

    @Override
    public boolean useNativeTransport() {
        return false;
    }

    @Override
    public SystemReport fillServerSystemReport(SystemReport systemReport) {
        systemReport.setDetail("Type", "Worker Server (browser)");
        systemReport.setDetail("Version", SharedConstants.getCurrentVersion().name());
        return systemReport;
    }

    @Override
    public boolean isPublished() {
        return false;
    }

    @Override
    public int getMaxPlayers() {
        return 8;
    }

    @Override
    public Path getServerDirectory() {
        return Path.of("/minecraft");
    }

    @Override
    public LevelBasedPermissionSet getProfilePermissions(NameAndId nameAndId) {
        if (this.isSingleplayerOwner(nameAndId) && this.getPlayerList().isOp(nameAndId)) {
            return LevelBasedPermissionSet.OWNER;
        }
        return super.getProfilePermissions(nameAndId);
    }

    @Override
    public LevelBasedPermissionSet operatorUserPermissions() {
        return LevelBasedPermissionSet.GAMEMASTER;
    }

    @Override
    public PermissionSet getFunctionCompilationPermissions() {
        return LevelBasedPermissionSet.GAMEMASTER;
    }

    @Override
    public boolean isSingleplayerOwner(NameAndId nameAndId) {
        GameProfile owner = this.getSingleplayerProfile();
        return owner != null && nameAndId.name().equalsIgnoreCase(owner.name());
    }
}
