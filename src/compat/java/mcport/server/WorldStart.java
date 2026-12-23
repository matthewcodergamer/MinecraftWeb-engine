package mcport.server;

import com.mojang.serialization.Dynamic;
import java.nio.file.Path;
import java.util.List;
import java.util.Optional;
import mcport.bridge.ChunkBridge;
import mcport.rt.BrowserRuntime;
import mcport.rt.fs.SaveDisk;
import net.minecraft.SharedConstants;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.client.gui.screens.worldselection.WorldOpenFlows;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.nbt.NbtAccounter;
import net.minecraft.nbt.NbtIo;
import net.minecraft.nbt.NbtOps;
import net.minecraft.nbt.NbtUtils;
import net.minecraft.server.WorldStem;
import net.minecraft.server.packs.repository.PackRepository;
import net.minecraft.world.level.WorldDataConfiguration;
import net.minecraft.world.level.gamerules.GameRules;
import net.minecraft.world.level.storage.LevelDataAndDimensions.WorldDataAndGenSettings;
import net.minecraft.world.level.storage.LevelResource;
import net.minecraft.world.level.storage.LevelStorageSource;
import net.minecraft.world.level.storage.LevelStorageSource.LevelStorageAccess;

/**
 * Worlds started from the game's own menus run in the server worker, like the ones the host page
 * asks for. The page's part ends where vanilla would start its integrated server: the new world's
 * settings are written to its folder, the folder is handed over through the browser's storage, and
 * {@link WorkerLink} connects to the worker. Without storage or a worker, vanilla's own path runs.
 */
public final class WorldStart {
    /** The world the host page asked for (game.html's own menus or a link with a seed), or null. */
    private static String hostFolder;
    /** The world that vanilla's integrated server runs on the page. */
    private static String pageFolder;
    /** A world the worker could not run; the page opens it at the next frame. */
    private static String retry;

    private WorldStart() {
    }

    public static void setHostFolder(String folder) {
        hostFolder = folder;
    }

    /** Whether the page's current world has the game rules its player chose in the game's menus. */
    public static boolean isFromMenu() {
        return pageFolder != null && !pageFolder.equals(hostFolder);
    }

    private static boolean useWorker() {
        return ChunkBridge.workerMode() && SaveDisk.persistent();
    }

    /** {@code Minecraft.doWorldLoad(...)}: the one place where every world of the menus starts. */
    public static void doWorldLoad(Minecraft minecraft, LevelStorageAccess access, PackRepository packs, WorldStem stem,
            Optional<GameRules> gameRules, boolean newWorld) {
        String folder = access.getLevelId();
        LevelStorageAccess current = access;
        if (useWorker()) {
            minecraft.disconnectWithProgressScreen();
            boolean written = false;
            try {
                WorldDataAndGenSettings data = stem.worldDataAndGenSettings();
                Path root = access.getLevelPath(LevelResource.ROOT);
                access.saveDataTag(data.data());
                LevelStorageSource.writeWorldGenSettings(stem.registries().compositeAccess(), root, data.genSettings());
                if (gameRules.isPresent()) {
                    LevelStorageSource.writeGameRules(data.data(), root, gameRules.get());
                }
                written = true;
            } catch (Throwable t) {
                BrowserRuntime.report("error", "world-hand-over: " + BrowserRuntime.describe(t));
            }
            if (written) {
                access.safeClose();
                if (SaveDisk.isSaved(folder)) {
                    stem.close();
                    WorkerLink.startWorld(minecraft, folder, newWorld, true);
                    return;
                }
                // The browser refused to store it (no space): the page still has it in memory.
                try {
                    current = minecraft.getLevelSource().validateAndCreateAccess(folder);
                } catch (Exception e) {
                    throw new IllegalStateException("Could not open " + folder + " again", e);
                }
            }
        }
        pageFolder = folder;
        minecraft.doWorldLoad(current, packs, stem, gameRules, newWorld);
    }

    /**
     * {@code WorldOpenFlows.openWorld(String, Runnable)}. A world of this version without packs or
     * features of its own needs none of vanilla's questions, and the worker loads the rest, so the
     * page does not load the data packs just to hand the world on.
     */
    public static void openWorld(WorldOpenFlows flows, String folder, Runnable onCancel) {
        Minecraft minecraft = Minecraft.getInstance();
        WorkerLink.releaseWorld();
        // A world that another tab plays goes to vanilla's flow, which says so.
        boolean plain = isPlain(minecraft, folder);
        if (!plain) {
            // An upgrade may move region files.
            SaveDisk.loadWhole(folder);
        }
        if (useWorker() && plain && SaveDisk.isFree(folder)) {
            minecraft.disconnectWithProgressScreen();
            WorkerLink.startWorld(minecraft, folder, false, true);
            return;
        }
        flows.openWorld(folder, onCancel);
    }

    private static boolean isPlain(Minecraft minecraft, String folder) {
        try {
            Path levelDat = minecraft.getLevelSource().getLevelPath(folder).resolve("level.dat");
            CompoundTag data = NbtIo.readCompressed(levelDat, NbtAccounter.uncompressedQuota()).getCompoundOrEmpty("Data");
            Dynamic<?> tag = new Dynamic<>(NbtOps.INSTANCE, data);
            if (NbtUtils.getDataVersion(tag) != SharedConstants.getCurrentVersion().dataVersion().version()) {
                return false;
            }
            WorldDataConfiguration config = LevelStorageSource.readDataConfig(tag);
            List<String> enabled = config.dataPacks().getEnabled();
            return enabled.size() == 1 && enabled.contains("vanilla")
                    && config.enabledFeatures().equals(WorldDataConfiguration.DEFAULT.enabledFeatures());
        } catch (Throwable t) {
            // Damaged or unusual: vanilla's flow knows what to ask.
            return false;
        }
    }

    /** {@code Minecraft.disconnectWithSavingScreen()}: "Saving world" stays up until the worker has saved. */
    public static void disconnectWithSavingScreen(Minecraft minecraft) {
        minecraft.disconnectWithSavingScreen();
        WorkerLink.releaseWorld();
        net.minecraft.world.level.chunk.ChunkBlocks.forgetLevel();
    }

    /** The worker could not run this world of the menus: open it on the page instead. */
    static void openOnPage(String folder) {
        retry = folder;
    }

    /** Every frame, from ChunkBridge. */
    public static void tick(Minecraft minecraft) {
        String folder = retry;
        if (folder != null) {
            retry = null;
            minecraft.createWorldOpenFlows().openWorld(folder, () -> minecraft.gui.setScreen(new TitleScreen()));
        }
    }
}
