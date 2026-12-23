package mcport.bridge;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.Map;

import mcport.rt.BrowserRuntime;
import mcport.rt.FrameLoop;
import net.minecraft.client.CloudStatus;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.screens.LevelLoadingScreen;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.core.HolderLookup;
import net.minecraft.core.registries.Registries;
import net.minecraft.resources.ResourceKey;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.Difficulty;
import net.minecraft.world.level.GameType;
import net.minecraft.world.level.LevelSettings;
import net.minecraft.world.level.WorldDataConfiguration;
import net.minecraft.world.level.levelgen.FlatLevelSource;
import net.minecraft.world.level.levelgen.WorldOptions;
import net.minecraft.world.level.levelgen.WorldDimensions;
import net.minecraft.world.level.levelgen.presets.WorldPreset;
import net.minecraft.world.level.levelgen.presets.WorldPresets;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.core.BlockPos;
import net.minecraft.core.SectionPos;
import net.minecraft.client.gui.components.AbstractWidget;
import net.minecraft.world.level.LightLayer;
import net.minecraft.world.level.chunk.DataLayer;
import net.minecraft.world.level.chunk.LevelChunk;
import net.minecraft.world.level.chunk.LevelChunkSection;
import net.minecraft.world.level.lighting.LayerLightEventListener;
import net.minecraft.world.level.lighting.LevelLightEngine;
import org.teavm.jso.JSBody;
import org.teavm.jso.typedarrays.Int32Array;
import org.teavm.jso.typedarrays.Uint8Array;

/**
 * Java Brain -> Rust Body chunk bridge.
 *
 * <p>Java is the only owner of world state. Once per camera tick this hook scans
 * the loaded chunks around the player, packs each non-empty 16×16×16 section as
 * {@code Int32Array(4096)} in {@code y*256 + z*16 + x} order, and hands it to the
 * page. The page forwards it to {@code mc_body::receive_java_chunk}. Rust never
 * generates or mutates blocks; it only meshes what it receives.</p>
 *
 * <p>The hook is installed from {@code mcport.ClientMain}. It is a no-op until a
 * world and player exist, so the title screen and bootstrap are unaffected.</p>
 */
public final class ChunkBridge {
    /** 2 chunks = a 80×80 block area around the player; enough for the demo. */
    private static final int RADIUS = 2;
    /** Full palette scan is intentionally slower than the render tick. */
    private static final long SCAN_INTERVAL_MS = 500L;

    private static final Map<Integer, String> PALETTE = new HashMap<>();
    /** section key -> FNV-1a hash of its 4096 IDs (only non-empty sections). */
    private static final Map<Long, Long> SENT = new HashMap<>();
    /** section key -> FNV-1a hash of its packed sky/block light. */
    private static final Map<Long, Long> SENT_LIGHT = new HashMap<>();
    /**
     * One reusable snapshot buffer. Emission is synchronous into JS (wasm-bindgen
     * copies, or postMessage structured-clones for the iframe), so the next
     * section can overwrite it immediately. This removes ~1.9 MB/s of garbage
     * while the player is exploring.
     */
    private static final Int32Array IDS = Int32Array.create(4096);
    /** Same length as IDS: baked `sky << 4 | block` for one section. */
    private static final Uint8Array LIGHT = Uint8Array.create(4096);
    /** All-air section used to clear a mined-out mesh without allocating 16 KB. */
    private static final Int32Array EMPTY = Int32Array.create(4096);

    private static boolean installed;
    private static boolean firstPumpLogged;
    private static boolean bootOverlayCleared;
    private static boolean firstLevelCreatedLogged;
    private static boolean firstLevelPlayerLogged;
    private static boolean firstScanLogged;
    private static String lastScreenButtons = "";
    private static int playerPosReports;
    private static boolean performanceDefaultsApplied;
    private static String lastBootState = "";
    private static long lastBootStateAt;
    private static long lastAdaptiveAt;
    /** When the current world was first seen by adaptQuality, or 0 outside a world. */
    private static long worldSeenAt;
    /** Initial chunk generation and section compiles make every device slow at first. */
    private static final long ADAPT_WARMUP_MS = 20_000L;
    private static int lowFpsStreak;
    private static int highFpsStreak;
    private static boolean firstSectionLogged;
    private static boolean ready;
    private static boolean clientReady;
    private static boolean javaPrimaryValue;
    private static boolean canvasOwned;
    private static long frameCounter;
    private static boolean worldRequested;
    private static boolean freshWorld;
    /** Fresh world whose worldgen-spawned entities still need one cleanup pass. */
    private static boolean mobCleanupPending;
    /** Identity of the level whose gamerules have already been applied. */
    private static Object lastRulesLevel;
    private static boolean audioReported;
    /** QA loadout split from {@code __mcWorldRequested.hotbar}, or null until read. */
    private static String[] hotbarItems;
    private static int hotbarTries;
    /** Wall-clock time the title screen was first observed, or 0 while it is absent. */
    private static long titleSeenAt;
    private static long lastScan;
    /** Identity of the level whose sections have already been sent. */
    private static Object lastLevel;
    /** Identity of the level whose actual generator has already been reported. */
    private static Object lastPresetLevel;

    private ChunkBridge() {
    }

    /** Installs the per-frame hook. Safe to call more than once. */
    public static void install() {
        if (installed) {
            return;
        }
        installed = true;
        BrowserRuntime.report("stage", "chunk-bridge-hook-register");
        FrameLoop.addHook(ChunkBridge::pump);
        mcport.rt.fs.SaveDisk.setOnHidden(ChunkBridge::saveInBackground);
    }

    /** Drops all cached section hashes (call when a world unloads). */
    public static void reset() {
        SENT.clear();
        SENT_LIGHT.clear();
        PALETTE.clear();
        lastLevel = null;
        lastPresetLevel = null;
        lastRulesLevel = null;
        freshWorld = false;
        mobCleanupPending = false;
        audioReported = false;
        hotbarItems = null;
        hotbarTries = 0;
        lastScan = 0L;
        titleSeenAt = 0L;
        firstLevelCreatedLogged = false;
        firstLevelPlayerLogged = false;
        firstScanLogged = false;
        lastScreenButtons = "";
        lastBootState = "";
        lastBootStateAt = 0L;
        lastAdaptiveAt = 0L;
        worldSeenAt = 0L;
        lowFpsStreak = 0;
        highFpsStreak = 0;
        playerPosReports = 0;
        frameCounter = 0;
        emitReset();
    }

    private static void pump() {
        if (!firstPumpLogged) {
            firstPumpLogged = true;
            BrowserRuntime.report("stage", "chunk-bridge-first-frame-hook");
        }
        Minecraft minecraft = Minecraft.getInstance();
        if (minecraft == null) {
            return;
        }
        // Immediate wake-ups for waiting threads only while nothing is being
        // played: they cut world creation from 83 s to 17 s on the fast runner,
        // but in-world they cost the render loop frames on the MacBook test.
        mcport.rt.PollWake.setPlaying(minecraft.level != null && minecraft.player != null
                && minecraft.gui.screen() == null);
        if (!audioReported) {
            audioReported = true;
            try {
                BrowserRuntime.report("audio-backend",
                        minecraft.getSoundManager() == null ? "missing" : "noop");
            } catch (Throwable t) {
                BrowserRuntime.report("audio-backend", "error");
            }
        }
        reportBootState(minecraft);
        clearBootOverlay(minecraft);
        applyPerformanceDefaults(minecraft);
        adaptQuality(minecraft);
        maybeStartWorld(minecraft);
        mcport.server.WorldStart.tick(minecraft);
        savePlayers(minecraft);
        if (workerMode()) {
            mcport.server.WorkerLink.tick(minecraft);
        }
        // World readiness and the actual generator preset must be published in
        // every mode. These used to live below the Java-primary return, so the
        // normal browser path never reported that a level and player existed;
        // the end-to-end test then waited forever for a Rust-only stage.
        if (minecraft.level != null && minecraft.player != null) {
            if (!firstLevelPlayerLogged) {
                firstLevelPlayerLogged = true;
                BrowserRuntime.report("stage", "world-level-and-player-ready");
            }
            if (minecraft.level != lastPresetLevel && reportActualPreset(minecraft)) {
                lastPresetLevel = minecraft.level;
            }
            // Gamerules must also run in Java-primary mode, where the Rust
            // stream below returns early. Apply them once per level, as soon as
            // the integrated server is available.
            if (minecraft.level != lastRulesLevel && minecraft.player.connection != null
                    && minecraft.getSingleplayerServer() != null) {
                lastRulesLevel = minecraft.level;
                applyGameRules(minecraft);
            }
        } else if (minecraft.level != null && !firstLevelCreatedLogged) {
            firstLevelCreatedLogged = true;
            BrowserRuntime.report("stage", "world-level-created");
        }
        frameCounter++;
        mcport.rt.patch.PadScreens.publish(minecraft, minecraft.gui.screen(), frameCounter);
        // Sky and block light at the player's eyes for the browser shaders (the shader
        // library's eyeBrightness): without it the shader had to guess "underground" from
        // the camera height, so superflat worlds and low valleys got cave fog and cave
        // lighting whenever the view held no sky. Every fourth frame is plenty; the page
        // smooths it like eyeBrightnessSmooth.
        // While a finger aims, every frame: a tap needs to know what it hit.
        if (((frameCounter & 3) == 0 || mcport.rt.patch.TouchPatches.aiming())
                && minecraft.level != null && minecraft.player != null) {
            try {
                BlockPos eye = BlockPos.containing(minecraft.player.getEyePosition());
                publishEyeLight(minecraft.level.getBrightness(LightLayer.SKY, eye),
                        minecraft.level.getBrightness(LightLayer.BLOCK, eye), playerFlags(minecraft),
                        minecraft.player.getX(), minecraft.player.getY(), minecraft.player.getZ());
            } catch (Throwable ignored) {
            }
        }
        // Java's own renderer is ready for input as soon as the client has
        // finished loading, not only after the first chunk is packed for the
        // Rust body. Emitting this separately keeps title-screen clicks and
        // touch controls working in Java-primary mode, where no sections are
        // streamed at all.
        if (!clientReady && minecraft.isGameLoadFinished()) {
            clientReady = true;
            emitReady();
        }
        // Once the real Java renderer owns the canvas, the Rust body is paused
        // and the host ignores its world stream. Keep the cheap diagnostics and
        // adaptive quality above, but stop packing 4096-block sections and
        // cloning player state across the iframe every 500 ms. The same applies
        // from the start in Java-primary mode: the opaque browser boot screen
        // hides the Rust backdrop, so its geometry would be invisible work.
        if (javaPrimary() || javaOwnsCanvas()) {
            return;
        }
        if (minecraft.level == null || minecraft.player == null) {
            return;
        }

        // The Rust body is a boot backdrop, not the game camera. Half-rate
        // player updates still look smooth, and halving the postMessage /
        // string traffic also halves the garbage the browser has to collect.
        if ((frameCounter & 1) == 0) {
            playerPosReports++;
            if (playerPosReports % 20 == 1) {
                BrowserRuntime.report("player-pos",
                        minecraft.player.getX() + "," + minecraft.player.getY() + "," + minecraft.player.getZ()
                                + "," + minecraft.player.getYRot() + "," + minecraft.player.getXRot());
                BlockPos below = minecraft.player.blockPosition().below();
                BrowserRuntime.report("block-below",
                        minecraft.level.getBlockState(below) + "@" + below.getX() + "," + below.getY() + "," + below.getZ());
            }
        }

        // Options that are not part of LevelSettings/WorldOptions are applied
        // as gamerules once the integrated server has a player to run them.
        applyHotbar(minecraft);

        // Loading a different world (or returning to the title screen and picking
        // another save) must not leave the previous world's geometry in the Body.
        if (minecraft.level != lastLevel) {
            lastLevel = minecraft.level;
            SENT.clear();
            SENT_LIGHT.clear();
            emitReset();
        }

        // The Rust camera follows Java's collision/gravity result. Send the eye
        // position at half rate; sections are scanned on the slower timer.
        if ((frameCounter & 1) == 0) {
            sendPlayer(minecraft.player.getX(), minecraft.player.getEyeY(), minecraft.player.getZ(),
                    minecraft.player.getYRot(), minecraft.player.getXRot());
        }
        // Keep the renderer-only sky in lockstep with Java's world clock. The
        // sky changes slowly; ten updates a second are plenty.
        if ((frameCounter % 10) == 0) {
            double day = Math.floorMod(minecraft.level.getOverworldClockTime(), 24000L) / 24000.0;
            emitTime(day);
        }

        long now = System.currentTimeMillis();
        if (now - lastScan < SCAN_INTERVAL_MS) {
            return;
        }
        lastScan = now;
        if (!firstScanLogged) {
            firstScanLogged = true;
            BrowserRuntime.report("stage", "first-loaded-chunk-scan");
        }

        int pcx = minecraft.player.chunkPosition().x();
        int pcz = minecraft.player.chunkPosition().z();
        for (int dz = -RADIUS; dz <= RADIUS; dz++) {
            for (int dx = -RADIUS; dx <= RADIUS; dx++) {
                LevelChunk chunk = minecraft.level.getChunk(pcx + dx, pcz + dz);
                if (chunk != null) {
                    captureChunk(chunk);
                }
            }
        }
    }

    /**
     * Reports what the client is showing once per rendered frame. The browser smoke
     * test only sees the iframe's {@code __mc.stage}; this heartbeat distinguishes
     * "still reloading" from "reload finished but an onboarding screen is up".
     */
    @JSBody(params = {"sky", "block", "flags", "x", "y", "z"}, script = "var e = window.__mcEye || (window.__mcEye = {});"
            + " e.sky = sky; e.block = block; e.flags = flags; e.x = x; e.y = y; e.z = z; e.t = performance.now();")
    private static native void publishEyeLight(int sky, int block, int flags, double x, double y, double z);

    /**
     * Player state for the Bedrock touch controls (web/touch.js), which swap buttons the way
     * Bedrock does: fly up/down while flying, swim up/down in water, dismount while riding,
     * the shield button only with a shield, the sprint button lit while sprinting.
     * 1 flying, 2 may fly, 4 in water, 8 eyes under water, 16 riding, 32 sprinting,
     * 64 crouching, 128 holding a shield, 256 something in the off hand, 512 using an item,
     * 1024 the pick hits an entity, 2048 a friendly one, 4096 holding uses the item in hand.
     */
    private static int playerFlags(Minecraft minecraft) {
        net.minecraft.client.player.LocalPlayer p = minecraft.player;
        int f = 0;
        if (p.getAbilities().flying) f |= 1;
        if (p.getAbilities().mayfly) f |= 2;
        if (p.isInWater()) f |= 4;
        if (p.isUnderWater()) f |= 8;
        if (p.isPassenger()) f |= 16;
        if (p.isSprinting()) f |= 32;
        if (p.isCrouching()) f |= 64;
        if (p.getMainHandItem().is(net.minecraft.world.item.Items.SHIELD)
                || p.getOffhandItem().is(net.minecraft.world.item.Items.SHIELD)) f |= 128;
        if (!p.getOffhandItem().isEmpty()) f |= 256;
        if (p.isUsingItem()) f |= 512;
        f |= mcport.rt.patch.TouchPatches.actionFlags(minecraft);
        return f;
    }

    private static void reportBootState(Minecraft minecraft) {
        long now = System.currentTimeMillis();
        // Build the diagnostic string at most four times a second. This used
        // to assemble class names, server state and widget bounds on every
        // rendered frame, then throw the result away; on a slow browser that
        // string work was a measurable part of the frame budget.
        if (now - lastBootStateAt < 250) {
            return;
        }
        lastBootStateAt = now;
        Object overlay = minecraft.gui.overlay();
        Object screen = minecraft.gui.screen();
        // Screen widgets can change without the boot state changing (tab switch,
        // text field focus), so publish their bounds independently.
        reportScreenButtons(minecraft);
        String value = "overlay=" + (overlay == null ? "null" : overlay.getClass().getName())
                + " screen=" + (screen == null ? "null" : screen.getClass().getName())
                + " loadFinished=" + minecraft.isGameLoadFinished()
                + " worldAuto=" + worldAuto()
                + " worldRequested=" + hostWorldRequested()
                + " level=" + (minecraft.level != null)
                + " player=" + (minecraft.player != null)
                + " server=" + describeServer(minecraft)
                + " conn=" + (minecraft.getConnection() != null)
                + " sent=" + SENT.size();
        if (value.equals(lastBootState)) {
            return;
        }
        lastBootState = value;
        BrowserRuntime.report("boot-state", value);
    }

    /**
     * The Java boot overlay is only removed by its own fade-out render path.
     * World creation can start while that fade is still pending, and then
     * {@code Minecraft.doWorldLoad} spins on {@code gui.overlay() != null}
     * without ever rendering the overlay again. The host page owns the one
     * visible boot loader, so once the game reports that resources are loaded,
     * drop the Java overlay on the normal frame path as well. This also covers
     * worlds created by clicking through Java's own menus.
     */
    private static void clearBootOverlay(Minecraft minecraft) {
        if (bootOverlayCleared || !minecraft.isGameLoadFinished()) {
            return;
        }
        try {
            Object overlay = minecraft.gui.overlay();
            if (overlay == null) {
                bootOverlayCleared = true;
                return;
            }
            if (overlay instanceof net.minecraft.client.gui.screens.LoadingOverlay) {
                minecraft.gui.setOverlay(null);
                bootOverlayCleared = true;
                BrowserRuntime.report("stage", "java-boot-overlay-cleared");
            }
        } catch (Throwable t) {
            bootOverlayCleared = true;
            BrowserRuntime.report("overlay-clear-error", t.getClass().getName());
        }
    }

    /**
     * Server readiness is the other half of {@code Minecraft.doWorldLoad}'s wait
     * loop. Publishing it separates "worldgen still running" from "the client
     * never connected" when the smoke test times out.
     */
    private static String describeServer(Minecraft minecraft) {
        try {
            net.minecraft.client.server.IntegratedServer server = minecraft.getSingleplayerServer();
            if (server == null) {
                return "null";
            }
            return "ready=" + server.isReady() + " tick=" + server.getTickCount();
        } catch (Throwable t) {
            return "error=" + t.getClass().getSimpleName();
        }
    }

    /**
     * Browser performance defaults. A phone has far less GPU memory and fill
     * rate than the desktop client assumes, so start at a render distance that
     * can actually hold 30 FPS and use the fast graphics preset. The host can
     * override with ?rd=N (2..32).
     */
    private static void applyPerformanceDefaults(Minecraft minecraft) {
        if (performanceDefaultsApplied) {
            return;
        }
        performanceDefaultsApplied = true;
        try {
            boolean mobile = isMobileBrowser();
            int tier = mobile ? TIER_MOBILE : deviceTier();
            boolean weak = tier <= TIER_WEAK;
            // Options from an earlier visit are the player's: only what this method decided then
            // (the render distance it wrote down) is decided again, because it depends on the
            // device and on how the last visit ended (server-link.js).
            int automatic = mcport.rt.fs.SaveDisk.settingsRestored() ? automaticDistance() : 0;
            boolean restored = automatic > 0;
            int rd = requestedRenderDistance();
            boolean forced = rd > 0;
            if (!forced) {
                // Every Java system here (worldgen, light, section compiles,
                // the render loop) shares one browser thread, so the chunk count
                // is the main cost: rd 8 is 289 chunks to generate and mesh, rd 4
                // is 81. A 2-core laptop with an Intel GPU (the 2018 MacBook Pro
                // class) starts at the distance the old adaptive loop ended at
                // anyway, without the four full rebuilds on the way down. Every
                // other desktop keeps the previous default of 8, unless the host
                // page suggests another (?rdd=4 on touch screens).
                rd = defaultRenderDistance();
                rd = rd > 0 ? rd : weak ? 4 : 8;
            }
            rd = Math.max(2, Math.min(32, rd));
            // Fast graphics by default: fancy leaves, smooth lighting and
            // entity shadows are all expensive in the WebGPU backend. A player
            // can still opt into the full preset with ?gfx=fancy.
            String graphics = requestedGraphics();
            if (!restored || !graphics.isEmpty()) {
                try {
                    if ("fancy".equals(graphics)) {
                        net.minecraft.client.GraphicsPreset.FANCY.apply(minecraft);
                    } else {
                        net.minecraft.client.GraphicsPreset.FAST.apply(minecraft);
                    }
                } catch (Throwable ignored) {
                }
            }
            if (!restored) {
                try {
                    minecraft.options.particles().set(net.minecraft.server.level.ParticleStatus.DECREASED);
                } catch (Throwable ignored) {
                }
                try {
                    minecraft.options.entityShadows().set(Boolean.FALSE);
                } catch (Throwable ignored) {
                }
                // Entity models are built on the CPU every frame (ModelPart.render was 12% of the
                // page's main thread). Weak laptops and phones draw mobs out to 75% of the vanilla
                // distance; at their render distance of 4 that still covers ~48 blocks.
                if (weak || mobile) {
                    try {
                        minecraft.options.entityDistanceScaling().set(0.75);
                    } catch (Throwable ignored) {
                    }
                }
                // Touch play: Bedrock jumps up single blocks by itself on a phone.
                if (mobile) {
                    try {
                        minecraft.options.autoJump().set(Boolean.TRUE);
                    } catch (Throwable ignored) {
                    }
                }
            }
            // Clouds are part of the sky, not an optional effect. Older builds
            // forced them OFF because the texel-buffer lowering read the cloud
            // cells as unsigned bytes; that is fixed now, so restore the
            // vanilla mesh. ?clouds=off|fast|fancy overrides the default.
            try {
                String requested = requestedClouds();
                if (!requested.isEmpty() || !restored) {
                    minecraft.options.cloudStatus().set(cloudStatus(requested, mobile));
                }
            } catch (Throwable ignored) {
            }
            // ?tutorial=0 skips the new-player tutorial toasts (screenshots, demos).
            try {
                // Its hints name a mouse and keyboard ("Use your mouse to turn"), so phones skip it too.
                if (mobile || "0".equals(requestedTutorial())) {
                    minecraft.getTutorial().setStep(net.minecraft.client.tutorial.TutorialSteps.NONE);
                }
            } catch (Throwable ignored) {
            }
            if (forced || !restored || minecraft.options.renderDistance().get() == automatic) {
                minecraft.options.renderDistance().set(rd);
                automatic = rd;
            }
            // Vanilla's simulation-distance option only accepts 5..32 and
            // rejects anything else (OptionInstance.set falls back to the
            // option's default), so the old mobile value of 4 never applied.
            // At render distance 4 the legal minimum of 5 already covers every
            // loaded chunk, so weak devices and phones lose nothing visible.
            // Desktops used min(rd, 8). Simulation distance sets how many chunks the
            // integrated server ticks (entities, random ticks, spawning), and that
            // server shares the page's one thread with the frame: it was a third of
            // main-thread time. 8 is 289 ticked chunks, 5 is 121, which is also what
            // most multiplayer servers run. Chunks out to the render distance still
            // load and draw. ?sim=N (5..32) overrides.
            int sim = requestedSimulationDistance();
            if (sim > 0 || !restored) {
                sim = sim > 0 ? Math.max(SIMULATION_MIN, Math.min(32, sim)) : SIMULATION_MIN;
                minecraft.options.simulationDistance().set(sim);
            }
            // The options first: both files reach the browser's storage in one step.
            minecraft.options.save();
            rememberAutomaticDistance(automatic);
            BrowserRuntime.report("perf-defaults", "rd=" + minecraft.options.renderDistance().get()
                    + " sim=" + minecraft.options.simulationDistance().get() + " mobile=" + mobile
                    + " tier=" + tier + (restored ? " restored" : ""));
        } catch (Throwable t) {
            BrowserRuntime.report("perf-defaults-error", t.getClass().getName());
        }
    }

    /** Next to options.txt: the render distance this class chose, as opposed to the player. */
    private static final Path AUTOMATIC = Path.of("/minecraft/options.web");

    private static int automaticDistance() {
        try {
            return Integer.parseInt(Files.readString(AUTOMATIC).trim());
        } catch (Exception e) {
            return 0;
        }
    }

    private static void rememberAutomaticDistance(int distance) {
        try {
            Files.writeString(AUTOMATIC, String.valueOf(distance));
        } catch (Exception ignored) {
            // The next visit starts from the defaults.
        }
    }

    @JSBody(script = "try { return Number(new URLSearchParams(location.search).get('rdd')) || 0; }"
            + " catch (e) { return 0; }")
    private static native int defaultRenderDistance();

    /** Phones and tablets; iPadOS reports a Mac user agent, so heap.js's device profile decides. */
    @JSBody(script = "return !!(window.__mcDevice && window.__mcDevice.mobile)"
            + " || /iPhone|iPad|Android/i.test(navigator.userAgent);")
    private static native boolean isMobileBrowser();

    @JSBody(script = "try { return Number(new URLSearchParams(location.search).get('rd')) || 0; }"
            + " catch (e) { return 0; }")
    private static native int requestedRenderDistance();

    @JSBody(script = "try { return Number(new URLSearchParams(location.search).get('sim')) || 0; }"
            + " catch (e) { return 0; }")
    private static native int requestedSimulationDistance();

    @JSBody(script = "try { return String(new URLSearchParams(location.search).get('gfx') || '').toLowerCase(); }"
            + " catch (e) { return ''; }")
    private static native String requestedGraphics();

    @JSBody(script = "try { return String(new URLSearchParams(location.search).get('tutorial') || ''); }"
            + " catch (e) { return ''; }")
    private static native String requestedTutorial();

    @JSBody(script = "try { return String(new URLSearchParams(location.search).get('clouds') || '').toLowerCase(); }"
            + " catch (e) { return ''; }")
    private static native String requestedClouds();

    private static CloudStatus cloudStatus(String requested, boolean mobile) {
        if ("off".equals(requested)) {
            return CloudStatus.OFF;
        }
        if ("fast".equals(requested)) {
            return CloudStatus.FAST;
        }
        if ("fancy".equals(requested)) {
            return CloudStatus.FANCY;
        }
        return mobile ? CloudStatus.FAST : CloudStatus.FANCY;
    }

    private static final int TIER_MOBILE = 0;
    private static final int TIER_WEAK = 1;
    /** Smallest value vanilla's simulationDistance option accepts. */
    private static final int SIMULATION_MIN = 5;
    /** Render distance a non-weak desktop may drop to, once, if it cannot hold 28 FPS. */
    private static final int ONE_SHOT_RD_FLOOR = 6;
    /** Set after the single automatic render-distance drop for this session. */
    private static boolean distanceAdapted;

    /**
     * Coarse desktop class from what the browser exposes. Weak: at most four
     * hardware threads, under 8 GB, a software adapter, or an Intel GPU with at
     * most eight threads (2017-2019 MacBook Pro / ultrabook class). Mid: up to
     * eight threads. Strong: everything else. {@code ?tier=0..3} overrides it
     * for testing.
     */
    @JSBody(script = "try {"
            + " var q = new URLSearchParams(location.search);"
            + " if (q.has('tier')) { var t = Number(q.get('tier')); if (t >= 0 && t <= 3) return t; }"
            + " var cores = navigator.hardwareConcurrency || 4;"
            + " var mem = navigator.deviceMemory || 8;"
            + " var g = window.__mcGPU || window.__mcWebGPU || {};"
            + " var vendor = String(g.vendor || g.adapterName || '').toLowerCase();"
            + " if (g.isFallback || cores <= 4 || mem < 8 || (vendor.indexOf('intel') >= 0 && cores <= 8)) return 1;"
            + " return cores <= 8 ? 2 : 3;"
            + "} catch (e) { return 1; }")
    private static native int deviceTier();

    /**
     * True when the GPU, not the Java frame, is what limits the frame rate:
     * queue latency ({@code queue.onSubmittedWorkDone} after present) is most
     * of the frame interval. Shrinking the canvas only helps in that case; on a
     * CPU-bound laptop it just made the picture blurry.
     */
    @JSBody(params = "fps", script = "try { var g = window.__mcGPU || window.__mcWebGPU;"
            + " var ms = g ? Number(g.gpuAvg) || 0 : 0;"
            + " return ms > 0.75 * (1000 / Math.max(1, fps)); } catch (e) { return true; }")
    private static native boolean gpuBound(double fps);

    @JSBody(script = "try { return (window.__mcFrames && window.__mcFrames.fps) || 0; }"
            + " catch (e) { return 0; }")
    private static native double currentFps();

    @JSBody(script = "try { return Number(window.__mcScaleBias)"
            + " || Number(localStorage.getItem('mc_scale_bias_v1')) || 1; } catch (e) { return 1; }")
    private static native double currentScaleBias();

    @JSBody(params = "bias", script = "try { window.__mcScaleBias = bias; } catch (e) {}"
            + " try { localStorage.setItem('mc_scale_bias_v1', String(bias)); } catch (e) {}"
            + " try { if (window.__mcQueueResize) window.__mcQueueResize(); } catch (e) {}")
    private static native void setScaleBias(double bias);

    @JSBody(script = "try { return new URLSearchParams(location.search).get('adaptive') !== '0'; }"
            + " catch (e) { return true; }")
    private static native boolean adaptiveQuality();

    /**
     * Adapts quality while a world is open.
     *
     * <p>Render distance changes at most once. Every change of that option makes
     * vanilla's LevelRenderer drop its whole ViewArea and recompile every chunk
     * section ({@code allChanged()}), so the old 8 -> 7 -> 6 -> 5 -> 4 walk on
     * a slow laptop emptied the visible world four times in its first minute,
     * and each rebuild's compile load kept the frame rate low enough to trigger
     * the next step. Weak devices now start at 4 (see
     * {@link #applyPerformanceDefaults}); any other desktop that still stays
     * under 28 FPS drops once, straight to 6.</p>
     *
     * <p>Resolution is only lowered when the GPU is the bottleneck (queue
     * latency close to the frame interval) and never during the first 20 s in a
     * world, when chunk generation and section compiles make every device slow.
     * Lowering the backing store does nothing for a CPU-bound frame.</p>
     */
    private static void adaptQuality(Minecraft minecraft) {
        if (minecraft.level == null || !adaptiveQuality()) {
            worldSeenAt = 0L;
            return;
        }
        long now = System.currentTimeMillis();
        if (worldSeenAt == 0L) {
            worldSeenAt = now;
            lastAdaptiveAt = now;
            return;
        }
        if (now - worldSeenAt < ADAPT_WARMUP_MS || now - lastAdaptiveAt < 5000L) {
            return;
        }
        lastAdaptiveAt = now;
        double fps = currentFps();
        if (fps <= 0) {
            return;
        }
        int rd = minecraft.options.renderDistance().get();
        double bias = currentScaleBias();
        if (fps < 28) {
            highFpsStreak = 0;
            if (rd > ONE_SHOT_RD_FLOOR && !distanceAdapted) {
                // A desktop that was not classed as weak but still cannot hold
                // 28 FPS gets one drop straight to 6. That costs one rebuild,
                // instead of the old one-chunk steps that rebuilt every 15 s.
                if (++lowFpsStreak >= 3) {
                    lowFpsStreak = 0;
                    distanceAdapted = true;
                    minecraft.options.renderDistance().set(ONE_SHOT_RD_FLOOR);
                    rememberAutomaticDistance(ONE_SHOT_RD_FLOOR);
                    BrowserRuntime.report("adaptive-rd",
                            "fps=" + Math.round(fps) + " rd=" + ONE_SHOT_RD_FLOOR + " (one-time)");
                }
            } else if (bias > 0.6 && gpuBound(fps)) {
                // Fill rate is the remaining cost, so step the backing store
                // down by 10% every five seconds; CSS keeps the canvas
                // full-screen and the browser upscales it. This is the lever
                // that helps a phone whose GPU cannot fill 1080p.
                lowFpsStreak = 0;
                bias = Math.max(0.6, bias - 0.1);
                setScaleBias(bias);
                BrowserRuntime.report("adaptive-scale",
                        "fps=" + Math.round(fps) + " rd=" + rd + " scale=" + scaleText(bias));
            }
        } else {
            lowFpsStreak = 0;
            if (fps > 52 && bias < 1.0) {
                // Recover image sharpness after a transient slowdown (chunk
                // streaming, another tab) instead of leaving the canvas soft
                // for the rest of the session.
                if (++highFpsStreak >= 6) {
                    highFpsStreak = 0;
                    bias = Math.min(1.0, bias + 0.1);
                    setScaleBias(bias);
                    BrowserRuntime.report("adaptive-scale-up",
                            "fps=" + Math.round(fps) + " rd=" + rd + " scale=" + scaleText(bias));
                }
            } else {
                highFpsStreak = 0;
            }
        }
    }

    /** "0.7" without pulling Formatter/Locale into the client for a log line. */
    private static String scaleText(double bias) {
        int tenths = (int) Math.round(bias * 10.0);
        return (tenths / 10) + "." + (tenths % 10);
    }

    /**
     * Publishes the real Java menu widgets and their GUI coordinates. The CDP
     * test uses these bounds to click the actual Singleplayer/Create World
     * buttons instead of guessing a pixel position.
     */
    private static void reportScreenButtons(Minecraft minecraft) {
        Object screen = minecraft.gui.screen();
        if (!(screen instanceof net.minecraft.client.gui.screens.Screen)) {
            return;
        }
        String name = screen.getClass().getName();
        if (!(screen instanceof TitleScreen)
                && !name.endsWith("SelectWorldScreen")
                && !name.endsWith("CreateWorldScreen")
                && !name.endsWith("PauseScreen")
                && !name.endsWith("DeathScreen")
                && !name.endsWith("ConfirmScreen")) {
            return;
        }
        StringBuilder sb = new StringBuilder();
        sb.append("screen=").append(name);
        try {
            com.mojang.blaze3d.platform.Window window = minecraft.getWindow();
            sb.append(" scale=").append(window.getGuiScale());
            // getScreenWidth()/getScreenHeight() are the logical (CSS pixel)
            // window size. getWidth()/getHeight() are framebuffer pixels.
            sb.append(" window=").append(window.getScreenWidth()).append('x').append(window.getScreenHeight());
            sb.append(" gui=").append(window.getGuiScaledWidth()).append('x').append(window.getGuiScaledHeight());
            collectWidgets(screen, sb, 0);
        } catch (Throwable t) {
            sb.append(" error=").append(t.getClass().getName());
        }
        String value = sb.toString();
        if (!value.equals(lastScreenButtons)) {
            lastScreenButtons = value;
            BrowserRuntime.report("screen-buttons", value);
        }
    }

    /**
     * Walks container widgets (tab bars, scroll areas) as well as the screen's
     * direct children, so tab buttons and tab content are clickable by label.
     */
    private static void collectWidgets(Object node, StringBuilder sb, int depth) {
        if (depth > 8) {
            return;
        }
        if (node instanceof AbstractWidget) {
            AbstractWidget widget = (AbstractWidget) node;
            sb.append(" | ").append(widget.getMessage().getString().replace('|', '/'))
                    .append('@').append(widget.getX()).append(',').append(widget.getY())
                    .append(',').append(widget.getWidth()).append(',').append(widget.getHeight());
        }
        if (node instanceof net.minecraft.client.gui.components.events.ContainerEventHandler) {
            int row = 0;
            for (net.minecraft.client.gui.components.events.GuiEventListener child
                    : ((net.minecraft.client.gui.components.events.ContainerEventHandler) node).children()) {
                String type = child.getClass().getName();
                if (type.endsWith("$WorldListEntry")) {
                    // Rows of the world list are not widgets.
                    net.minecraft.client.gui.navigation.ScreenRectangle r = child.getRectangle();
                    sb.append(" | World ").append(row++).append('@').append(r.left()).append(',').append(r.top())
                            .append(',').append(r.width()).append(',').append(r.height());
                } else if (child != node) {
                    collectWidgets(child, sb, depth + 1);
                }
            }
        }
    }

    /**
     * Creates (or opens) the local world once the title screen is idle and the
     * host page has asked for a world. Standalone play pages set
     * {@code __mcWorldAuto} so the old auto-start behaviour remains available.
     */
    private static void maybeStartWorld(Minecraft minecraft) {
        if (worldRequested || minecraft.level != null) {
            return;
        }
        if (!worldAuto() && !hostWorldRequested()) {
            return;
        }
        if (!(minecraft.gui.screen() instanceof TitleScreen) || !minecraft.isGameLoadFinished()) {
            titleSeenAt = 0L;
            return;
        }
        // Let the title screen render at least one frame before replacing it with the
        // world-loading screen. This used to count 20 frames, which is ~0.3 s at 60 fps
        // but ~2.5 minutes in a software-rendered browser at 0.13 fps. A short wall-clock
        // delay keeps the visual hand-off without coupling boot time to frame rate.
        long now = System.currentTimeMillis();
        if (titleSeenAt == 0L) {
            titleSeenAt = now;
            return;
        }
        if (now - titleSeenAt < 250L) {
            return;
        }
        // Minecraft.doWorldLoad() spins until gui.overlay() == null, and that
        // loop never runs the normal frame path that finishes the Java loading
        // overlay's fade-out. If world creation starts while the overlay is
        // still up, the client waits on it forever and the server never gets a
        // player. The host page already shows the single boot loader, so drop
        // the Java overlay before creating the world.
        try {
            if (minecraft.gui.overlay() != null) {
                minecraft.gui.setOverlay(null);
                BrowserRuntime.report("stage", "java-boot-overlay-cleared");
            }
        } catch (Throwable t) {
            BrowserRuntime.report("overlay-clear-error", t.getClass().getName());
        }
        worldRequested = true;
        BrowserRuntime.report("stage", "world-create-request-accepted");
        try {
            String name = settingName();
            if (name.isEmpty()) {
                name = "World";
            }
            String folder = settingFolder();
            if (folder.isEmpty()) {
                // A link with a seed: worlds are kept between visits, so another seed or type has
                // to be another folder, or the link would open the world of the last one.
                folder = name + (settingSeed().isBlank() ? "" : "_" + settingSeed())
                        + (settingType().isEmpty() || "normal".equals(settingType()) ? "" : "_" + settingType());
            }
            folder = sanitizeFolder(folder);

            boolean hardcore = "hardcore".equals(settingMode());
            LevelSettings settings = new LevelSettings(name, gameType(settingMode()),
                    new LevelSettings.DifficultySettings(hardcore ? Difficulty.HARD : difficulty(settingDifficulty()),
                            hardcore, hardcore),
                    settingCommands(), WorldDataConfiguration.DEFAULT);
            long seed;
            String seedText = settingSeed();
            if (seedText == null || seedText.isBlank()) {
                seed = WorldOptions.randomSeed();
            } else {
                java.util.OptionalLong parsed = WorldOptions.parseSeed(seedText);
                seed = parsed.isPresent() ? parsed.getAsLong() : WorldOptions.randomSeed();
            }
            WorldOptions options = new WorldOptions(seed, settingStructures(), settingBonus());
            ResourceKey<WorldPreset> preset = worldPreset(settingType());

            BrowserRuntime.report("world-folder", folder);
            mcport.server.WorldStart.setHostFolder(folder);
            BrowserRuntime.report("stage", "world-folder-check-enter");
            if (workerMode()) {
                // ?server=worker: the world lives in the server worker, which creates or opens it.
                freshWorld = true;
                BrowserRuntime.report("stage", "worker-world-start-enter");
                mcport.server.WorkerLink.startWorld(minecraft, folder, true, false);
                return;
            }
            boolean existingWorld = minecraft.getLevelSource().levelExists(folder);
            BrowserRuntime.report("stage", existingWorld ? "existing-world-open-enter" : "fresh-world-create-enter");
            if (existingWorld) {
                minecraft.createWorldOpenFlows().openWorld(folder, () -> { });
            } else {
                freshWorld = true;
                mobCleanupPending = true;
                minecraft.createWorldOpenFlows().createFreshLevel(folder, settings, options,
                        provider -> presetDimensions(provider, preset), null);
            }
            BrowserRuntime.report("stage", "world-start-call-return");
            // WorldOpenFlows.createFreshLevel swallows the exception from Minecraft.doWorldLoad
            // (it only logs "Failed to load datapacks") and restores the parent screen. A
            // successful call always leaves the LevelLoadingScreen up with the local connection
            // pending, so surface the failure instead of letting the smoke test time out.
            Object after = minecraft.gui.screen();
            if (minecraft.level == null && !(after instanceof LevelLoadingScreen)) {
                BrowserRuntime.report("stage", "world-start-returned-without-level");
                BrowserRuntime.report("world-start-screen",
                        after == null ? "null" : after.getClass().getName());
            }
        } catch (Throwable t) {
            worldRequested = false;
            BrowserRuntime.report("error", "world-start: " + BrowserRuntime.describe(t));
        }
    }

    private static void applyGameRules(Minecraft minecraft) {
        // Apply rules through the integrated server, not through a player
        // command. Most browser worlds are created with "Allow Commands" off,
        // so the old /gamerule path silently did nothing: mobs spawned without
        // limit and the player could be killed before the first frame.
        net.minecraft.client.server.IntegratedServer server = minecraft.getSingleplayerServer();
        if (server == null || minecraft.level == null) {
            return;
        }
        ServerLevel level = server.getLevel(minecraft.level.dimension());
        if (level == null) {
            return;
        }
        net.minecraft.world.level.gamerules.GameRules rules = level.getGameRules();
        // The host page's toggles; a world from the game's own menus keeps the rules chosen there.
        if (!mcport.server.WorldStart.isFromMenu()) {
            rules.set(net.minecraft.world.level.gamerules.GameRules.KEEP_INVENTORY, settingKeepInv(), server);
            rules.set(net.minecraft.world.level.gamerules.GameRules.ADVANCE_TIME, settingDaylight(), server);
        }
        // Natural mob spawning is the single largest source of avoidable entity
        // work in the browser client: a fresh world can fill several chunks with
        // slimes/horses before the first frame, and the resulting entities both
        // tank the frame rate and kill the player during boot. Keep the world
        // calm unless the host explicitly asks for mobs (?mobs=1).
        if (!settingMobs()) {
            rules.set(net.minecraft.world.level.gamerules.GameRules.SPAWN_MOBS, Boolean.FALSE, server);
            rules.set(net.minecraft.world.level.gamerules.GameRules.SPAWN_PATROLS, Boolean.FALSE, server);
            rules.set(net.minecraft.world.level.gamerules.GameRules.SPAWN_WANDERING_TRADERS, Boolean.FALSE, server);
            rules.set(net.minecraft.world.level.gamerules.GameRules.SPAWN_WARDENS, Boolean.FALSE, server);
            rules.set(net.minecraft.world.level.gamerules.GameRules.SPAWN_PHANTOMS, Boolean.FALSE, server);
            if (mobCleanupPending || level.getGameTime() < 1200L) {
                mobCleanupPending = false;
                try {
                    // World generation can place animals before the first tick.
                    // Remove them once so a fresh browser world starts empty
                    // instead of simulating dozens of idle mob AI brains.
                    java.util.List<? extends net.minecraft.world.entity.Entity> entities = level.getEntities(
                            net.minecraft.world.level.entity.EntityTypeTest.forClass(net.minecraft.world.entity.Entity.class),
                            entity -> !(entity instanceof net.minecraft.world.entity.player.Player));
                    for (net.minecraft.world.entity.Entity entity : entities) {
                        entity.discard();
                    }
                } catch (Throwable ignored) {
                }
            }
        }
    }

    private static void command(Minecraft minecraft, String command) {
        try {
            minecraft.player.connection.sendUnattendedCommand(command, null);
        } catch (Throwable ignored) {
            // The host may have created the world without command permission.
        }
    }

    /**
     * Gives the optional host-provided QA loadout to the joining player so the
     * hotbar exercises the real 3D item renderer. Only the smoke/QA world sets
     * {@code __mcWorldRequested.hotbar}; normal worlds never enter this path.
     * The server owns the inventory, so the items arrive through the ordinary
     * {@code /give} command and stay in sync with the integrated server.
     */
    private static void applyHotbar(Minecraft minecraft) {
        if (!freshWorld || minecraft.player == null || minecraft.player.connection == null) {
            return;
        }
        if (hotbarItems == null) {
            String raw = settingHotbar();
            hotbarItems = raw.isEmpty() ? new String[0] : raw.split(",");
            if (hotbarItems.length > 0) {
                // Keep "Gave 1 [..] to Player" out of the screenshot.
                command(minecraft, "gamerule sendCommandFeedback false");
            }
        }
        if (hotbarItems.length == 0 || hotbarTries >= 6) {
            return;
        }
        boolean missing = false;
        for (int i = 0; i < hotbarItems.length && i < 9; i++) {
            String id = hotbarItems[i].trim();
            if (!id.isEmpty() && !itemInSlot(minecraft, i, id)) {
                missing = true;
                break;
            }
        }
        if (!missing) {
            return;
        }
        hotbarTries++;
        for (int i = 0; i < hotbarItems.length && i < 9; i++) {
            String id = hotbarItems[i].trim();
            if (!id.isEmpty() && !itemInSlot(minecraft, i, id)) {
                command(minecraft, "give @s " + id);
            }
        }
    }

    private static boolean itemInSlot(Minecraft minecraft, int slot, String id) {
        try {
            ItemStack stack = minecraft.player.getInventory().getItem(slot);
            return !stack.isEmpty()
                    && BuiltInRegistries.ITEM.getKey(stack.getItem()).toString().equals(id);
        } catch (Throwable t) {
            return false;
        }
    }

    /**
     * Reports the preset of the world the integrated server actually created.
     * {@code ClientChunkCache} does not expose a generator, so read the
     * authoritative {@link ServerLevel}. This runs once per level and lets the
     * real-title-screen test distinguish "the Superflat button was clicked"
     * from "the server is generating a flat world".
     */
    private static boolean reportActualPreset(Minecraft minecraft) {
        try {
            net.minecraft.client.server.IntegratedServer server = minecraft.getSingleplayerServer();
            if (server == null || minecraft.level == null) {
                return false;
            }
            ServerLevel level = server.getLevel(minecraft.level.dimension());
            if (level == null) {
                return false;
            }
            reportGenerator(level.getChunkSource().getGenerator().getClass().getName());
            return true;
        } catch (Throwable t) {
            return false;
        }
    }

    /** The overworld's generator, from the page's server or (WorkerLink) the worker's. */
    public static void reportGenerator(String generator) {
        ResourceKey<WorldPreset> preset = generator.equals(FlatLevelSource.class.getName()) ? WorldPresets.FLAT
                : generator.equals(net.minecraft.world.level.levelgen.DebugLevelSource.class.getName()) ? WorldPresets.DEBUG
                : WorldPresets.NORMAL;
        BrowserRuntime.report("world-preset", preset.identifier().toString());
        BrowserRuntime.report("world-generator", generator);
    }

    private static long playersSavedAt;

    /**
     * A world on the page: players every 30 seconds instead of every five minutes, because a phone
     * may end the tab at any time (the server worker does so more often, see WorkerServer).
     */
    private static void savePlayers(Minecraft minecraft) {
        net.minecraft.client.server.IntegratedServer server = minecraft.getSingleplayerServer();
        long now = System.currentTimeMillis();
        if (server == null || minecraft.level == null || minecraft.isPaused() || now - playersSavedAt < 30_000L) {
            return;
        }
        playersSavedAt = now;
        server.execute(() -> server.getPlayerList().saveAll());
    }

    /** The page goes to the background, maybe for good. */
    private static void saveInBackground() {
        Minecraft minecraft = Minecraft.getInstance();
        net.minecraft.client.server.IntegratedServer server = minecraft == null ? null : minecraft.getSingleplayerServer();
        if (server != null && minecraft.level != null) {
            server.execute(() -> {
                server.saveEverything(true, false, false);
                mcport.rt.fs.SaveDisk.soon();
            });
        }
    }

    private static WorldDimensions presetDimensions(HolderLookup.Provider provider, ResourceKey<WorldPreset> preset) {
        BrowserRuntime.report("stage", "world-preset-dimensions-enter");
        try {
            BrowserRuntime.report("world-preset", preset.identifier().toString());
        } catch (Throwable ignored) {
        }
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

    private static int workerModeState = -1;

    /** Whether worlds run in the server worker (until it fails: {@link #onWorkerFailed}). */
    public static boolean workerMode() {
        if (workerModeState < 0) {
            workerModeState = mcport.server.WorkerLink.enabled() ? 1 : 0;
        }
        return workerModeState == 1;
    }

    /**
     * The server worker is gone: worlds run on the page as before, for the rest of this session.
     *
     * @param again the host page's world did not start; the next title-screen pump creates or opens
     *     it with the integrated server
     */
    public static void onWorkerFailed(boolean again) {
        workerModeState = 0;
        if (again) {
            worldRequested = false;
            titleSeenAt = 0L;
        }
        BrowserRuntime.report("stage", "worker-fallback-to-page");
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
        Difficulty value = name == null ? null : Difficulty.byName(name);
        return value == null ? Difficulty.NORMAL : value;
    }

    private static String sanitizeFolder(String raw) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < raw.length() && sb.length() < 48; i++) {
            char c = raw.charAt(i);
            if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
                    || c == '-' || c == '_') {
                sb.append(c);
            } else if (c == ' ') {
                sb.append('_');
            }
        }
        return sb.length() == 0 ? "world" : sb.toString();
    }

    @JSBody(script = "return typeof globalThis.__mcWorldAuto !== 'undefined' && !!globalThis.__mcWorldAuto;")
    private static native boolean worldAuto();

    @JSBody(script = "return typeof globalThis.__mcWorldRequested !== 'undefined' && !!globalThis.__mcWorldRequested;")
    private static native boolean hostWorldRequested();

    @JSBody(script = "var w=globalThis.__mcWorldRequested||{}; return String(w.name==null?'':w.name);")
    private static native String settingName();

    @JSBody(script = "var w=globalThis.__mcWorldRequested||{}; return String(w.folder==null?'':w.folder);")
    private static native String settingFolder();

    @JSBody(script = "var w=globalThis.__mcWorldRequested||{}; return String(w.seed==null?'':w.seed);")
    private static native String settingSeed();

    @JSBody(script = "var w=globalThis.__mcWorldRequested||{}; return String(w.mode==null?'survival':w.mode);")
    private static native String settingMode();

    @JSBody(script = "var w=globalThis.__mcWorldRequested||{}; return String(w.difficulty==null?'normal':w.difficulty);")
    private static native String settingDifficulty();

    @JSBody(script = "var w=globalThis.__mcWorldRequested||{}; return String(w.type==null?'normal':w.type);")
    private static native String settingType();

    @JSBody(script = "try { if (new URLSearchParams(location.search).get('mobs') === '1') return true; }"
            + " catch (e) {}"
            + " var w=globalThis.__mcWorldRequested||{}; return !!w.mobs;")
    private static native boolean settingMobs();

    @JSBody(script = "var w=globalThis.__mcWorldRequested||{};"
            + " return Array.isArray(w.hotbar) ? w.hotbar.join(',') : '';")
    private static native String settingHotbar();

    @JSBody(script = "var w=globalThis.__mcWorldRequested||{}; return !!w.commands;")
    private static native boolean settingCommands();

    @JSBody(script = "var w=globalThis.__mcWorldRequested||{}; return w.structures===undefined?true:!!w.structures;")
    private static native boolean settingStructures();

    @JSBody(script = "var w=globalThis.__mcWorldRequested||{}; return !!w.bonus;")
    private static native boolean settingBonus();

    @JSBody(script = "var w=globalThis.__mcWorldRequested||{}; return !!w.keepInv;")
    private static native boolean settingKeepInv();

    @JSBody(script = "var w=globalThis.__mcWorldRequested||{}; return w.daylight===undefined?true:!!w.daylight;")
    private static native boolean settingDaylight();

    /** Sends every non-air section of one loaded chunk. */
    public static void captureChunk(LevelChunk chunk) {
        int cx = chunk.getPos().x();
        int cz = chunk.getPos().z();
        LevelChunkSection[] sections = chunk.getSections();
        Minecraft minecraft = Minecraft.getInstance();
        if (sections == null || minecraft == null || minecraft.level == null) {
            return;
        }
        for (int index = 0; index < sections.length; index++) {
            LevelChunkSection section = sections[index];
            if (section == null) {
                continue;
            }
            int cy = minecraft.level.getSectionYFromSectionIndex(index);
            captureSection(section, cx, cy, cz);
        }
    }

    /**
     * Captures one 16³ section. Public so a future worldgen hook (or a test) can
     * push immediately instead of waiting for the poller.
     */
    public static void captureSection(LevelChunkSection section, int cx, int cy, int cz) {
        if (section == null || javaPrimary()) {
            return;
        }
        if (!firstSectionLogged) {
            firstSectionLogged = true;
            BrowserRuntime.report("stage", "first-java-section-capture-enter");
        }
        Minecraft minecraft = Minecraft.getInstance();
        if (minecraft == null || minecraft.level == null) {
            return;
        }
        long key = sectionKey(cx, cy, cz);

        // A section that became all air (the player mined it out, or a chunk was
        // replaced) must explicitly clear the Body's stale mesh.
        if (section.hasOnlyAir()) {
            SENT_LIGHT.remove(key);
            if (SENT.remove(key) != null) {
                emitSection(cx, cy, cz, EMPTY);
            }
            return;
        }

        long hash = 0xcbf29ce484222325L;
        int previous = Integer.MIN_VALUE;
        int index = 0;
        for (int y = 0; y < 16; y++) {
            for (int z = 0; z < 16; z++) {
                for (int x = 0; x < 16; x++) {
                    BlockState state = section.getBlockState(x, y, z);
                    int id = Block.getId(state);
                    IDS.set(index++, id);
                    hash = (hash ^ (long) id) * 0x100000001b3L;
                    if (id != previous) {
                        registerPalette(id, state);
                        previous = id;
                    }
                }
            }
        }

        long lightHash = packLight(minecraft.level.getLightEngine(), cx, cy, cz);

        Long before = SENT.get(key);
        Long beforeLight = SENT_LIGHT.get(key);
        boolean idsSame = before != null && before.longValue() == hash;
        boolean lightSame = beforeLight != null && beforeLight.longValue() == lightHash;
        if (idsSame && lightSame) {
            return; // nothing changed since the last scan
        }
        SENT.put(key, hash);
        SENT_LIGHT.put(key, lightHash);
        emitSection(cx, cy, cz, IDS);
        emitLight(cx, cy, cz, LIGHT);
        if (!ready) {
            BrowserRuntime.report("stage", "first-java-section-emitted");
        }

        // Only now is there real geometry in the Body. The page keeps the
        // Mojang loading overlay up until this fires, so it never fades to an
        // empty demo world.
        if (!ready) {
            ready = true;
            emitReady();
        }
    }

    /**
     * Reads the two vanilla light layers Java already computed and packs them
     * exactly as the Body expects: {@code sky << 4 | block} per block.
     * Missing layers mean "not loaded yet": full sky, no block light.
     */
    private static long packLight(LevelLightEngine engine, int cx, int cy, int cz) {
        SectionPos pos = SectionPos.of(cx, cy, cz);
        LayerLightEventListener skyListener = engine.getLayerListener(LightLayer.SKY);
        LayerLightEventListener blockListener = engine.getLayerListener(LightLayer.BLOCK);
        DataLayer sky = skyListener == null ? null : skyListener.getDataLayerData(pos);
        DataLayer block = blockListener == null ? null : blockListener.getDataLayerData(pos);

        long hash = 0xcbf29ce484222325L;
        int index = 0;
        for (int y = 0; y < 16; y++) {
            for (int z = 0; z < 16; z++) {
                for (int x = 0; x < 16; x++) {
                    int s = sky == null ? 15 : sky.get(x, y, z);
                    int b = block == null ? 0 : block.get(x, y, z);
                    int packed = (s << 4) | b;
                    LIGHT.set(index++, (short) packed);
                    hash = (hash ^ (long) packed) * 0x100000001b3L;
                }
            }
        }
        return hash;
    }

    private static void registerPalette(int id, BlockState state) {
        if (id == 0 || PALETTE.containsKey(id)) {
            return;
        }
        String name = BuiltInRegistries.BLOCK.getKey(state.getBlock()).toString();
        PALETTE.put(id, name);
        emitName(id, name);
    }

    private static long sectionKey(int cx, int cy, int cz) {
        return (((long) cx) & 0x3FFFFFFL) << 38
                | (((long) (cy + 64)) & 0x3FFL) << 28
                | (((long) cz) & 0xFFFFFFFL);
    }

    // --- JavaScript boundary -------------------------------------------------

    @JSBody(params = {"cx", "cy", "cz", "ids"}, script =
            "if (globalThis.mcBridge) globalThis.mcBridge.receiveJavaSection(cx, cy, cz, ids);")
    private static native void emitSection(int cx, int cy, int cz, Int32Array ids);

    @JSBody(params = {"cx", "cy", "cz", "packed"}, script =
            "if (globalThis.mcBridge) globalThis.mcBridge.receiveJavaLight(cx, cy, cz, packed);")
    private static native void emitLight(int cx, int cy, int cz, Uint8Array packed);

    @JSBody(params = {"fraction"}, script =
            "if (globalThis.mcBridge) globalThis.mcBridge.setTimeOfDay(fraction);")
    private static native void emitTime(double fraction);

    @JSBody(params = {}, script =
            "if (globalThis.mcBridge) globalThis.mcBridge.resetWorld();")
    private static native void emitReset();

    @JSBody(params = {"id", "name"}, script =
            "if (globalThis.mcBridge) globalThis.mcBridge.setBlockName(id, name);")
    private static native void emitName(int id, String name);

    @JSBody(params = {"x", "y", "z", "yaw", "pitch"}, script =
            "if (globalThis.mcBridge) globalThis.mcBridge.setPlayerPos(x, y, z, yaw, pitch);")
    private static native void sendPlayer(double x, double y, double z, float yaw, float pitch);

    /** Cached because the flag is set once and this is read every frame. */
    private static boolean javaOwnsCanvas() {
        if (canvasOwned) {
            return true;
        }
        canvasOwned = javaOwnsCanvasFlag();
        return canvasOwned;
    }

    @JSBody(script = "try { return !!(globalThis.mcBridge && globalThis.mcBridge.state"
            + " && globalThis.mcBridge.state.javaOwnsCanvas); } catch (e) { return false; }")
    private static native boolean javaOwnsCanvasFlag();

    /** True when the host has told the bridge that Java renders the visible
     *  canvas, so the Rust body's world stream is invisible work. */
    private static boolean javaPrimary() {
        if (!javaPrimaryValue) {
            javaPrimaryValue = javaPrimaryFlag();
        }
        return javaPrimaryValue;
    }

    @JSBody(script = "try { return !!(globalThis.mcBridge && globalThis.mcBridge.state"
            + " && globalThis.mcBridge.state.javaPrimary); } catch (e) { return false; }")
    private static native boolean javaPrimaryFlag();

    @JSBody(params = {}, script =
            "if (globalThis.mcBridge) globalThis.mcBridge.javaReady();")
    private static native void emitReady();
}
