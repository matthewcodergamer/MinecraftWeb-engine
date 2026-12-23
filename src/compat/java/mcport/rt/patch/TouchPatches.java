package mcport.rt.patch;

import net.minecraft.client.AttackIndicatorStatus;
import net.minecraft.client.Camera;
import net.minecraft.client.DeltaTracker;
import net.minecraft.client.Minecraft;
import net.minecraft.client.Options;
import net.minecraft.client.gui.GuiGraphicsExtractor;
import net.minecraft.client.gui.components.debug.DebugScreenEntries;
import net.minecraft.client.multiplayer.MultiPlayerGameMode;
import net.minecraft.client.player.KeyboardInput;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.client.player.TouchClientInput;
import net.minecraft.client.renderer.RenderPipelines;
import net.minecraft.core.component.DataComponents;
import net.minecraft.resources.Identifier;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.LivingEntity;
import net.minecraft.world.entity.player.Input;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.food.FoodProperties;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.component.AttackRange;
import net.minecraft.world.level.GameType;
import net.minecraft.world.phys.EntityHitResult;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec2;
import net.minecraft.world.phys.Vec3;
import org.teavm.jso.JSBody;

/**
 * The game side of the Bedrock touch controls (web/touch.js publishes {@code window.__mcTouchState}).
 *
 * <ul>
 * <li>"Tap to interact" modes act on what is under the finger, not under the screen center: while a
 *     finger is down the pick ray (and the direction of a used item) goes through the finger.</li>
 * <li>Those modes draw no crosshair, as in Bedrock.</li>
 * <li>The stick moves the player in any direction and at any speed up to walking, instead of the
 *     eight directions four keys can express.</li>
 * </ul>
 * With no touch controls on the page every method does exactly what vanilla does.
 */
public final class TouchPatches {
    private static final Identifier CROSSHAIR = Identifier.withDefaultNamespace("hud/crosshair");
    private static final Identifier INDICATOR_FULL =
            Identifier.withDefaultNamespace("hud/crosshair_attack_indicator_full");
    private static final Identifier INDICATOR_BACKGROUND =
            Identifier.withDefaultNamespace("hud/crosshair_attack_indicator_background");
    private static final Identifier INDICATOR_PROGRESS =
            Identifier.withDefaultNamespace("hud/crosshair_attack_indicator_progress");

    public static final int FLAG_TARGET_ENTITY = 1024;
    public static final int FLAG_TARGET_FRIENDLY = 2048;
    public static final int FLAG_HOLD_USES = 4096;

    private TouchPatches() {
    }

    @JSBody(script = "var t = window.__mcTouchState; return !!(t && t.aim);")
    public static native boolean aiming();

    @JSBody(script = "return window.__mcTouchState.x;")
    private static native float aimX();

    @JSBody(script = "return window.__mcTouchState.y;")
    private static native float aimY();

    @JSBody(script = "var t = window.__mcTouchState; return !!(t && t.tapMode);")
    private static native boolean tapMode();

    @JSBody(script = "var t = window.__mcTouchState; return !!(t && t.stick);")
    private static native boolean stickHeld();

    @JSBody(script = "return window.__mcTouchState.moveX;")
    private static native float stickX();

    @JSBody(script = "return window.__mcTouchState.moveY;")
    private static native float stickY();

    /** Direction from the camera through the finger; null when the finger does not aim. */
    private static Vec3 aimDirection() {
        if (!aiming()) {
            return null;
        }
        Camera camera = Minecraft.getInstance().gameRenderer.mainCamera();
        if (camera == null || !camera.isInitialized() || camera.isDetached()) {
            return null;
        }
        Vec3 d = camera.getNearPlane(camera.getFov()).getPointOnPlane(aimX(), aimY());
        double length = d.length();
        return length > 1.0E-6 ? d.scale(1.0 / length) : null;
    }

    private static float pitchOf(Vec3 d) {
        return (float) Math.toDegrees(-Math.asin(Math.max(-1.0, Math.min(1.0, d.y))));
    }

    private static float yawOf(Vec3 d) {
        return (float) Math.toDegrees(Math.atan2(-d.x, d.z));
    }

    /** Call site in Minecraft.pick. */
    public static HitResult raycastHitResult(LocalPlayer player, float partialTicks, Entity cameraEntity) {
        Vec3 d = cameraEntity == player ? aimDirection() : null;
        if (d == null) {
            return player.raycastHitResult(partialTicks, cameraEntity);
        }
        // The ray follows the player's view angles, so point them at the finger for the pick only.
        float xRot = player.getXRot();
        float yRot = player.getYRot();
        float xRotO = player.xRotO;
        float yRotO = player.yRotO;
        try {
            player.setXRot(pitchOf(d));
            player.setYRot(yawOf(d));
            player.xRotO = player.getXRot();
            player.yRotO = player.getYRot();
            return player.raycastHitResult(partialTicks, cameraEntity);
        } finally {
            player.setXRot(xRot);
            player.setYRot(yRot);
            player.xRotO = xRotO;
            player.yRotO = yRotO;
        }
    }

    /** Call site in Minecraft.startUseItem: buckets, pearls and eggs go where the finger points. */
    public static InteractionResult useItem(MultiPlayerGameMode mode, Player player, InteractionHand hand) {
        Vec3 d = aimDirection();
        if (d == null) {
            return mode.useItem(player, hand);
        }
        float xRot = player.getXRot();
        float yRot = player.getYRot();
        try {
            player.setXRot(pitchOf(d));
            player.setYRot(yRot + net.minecraft.util.Mth.wrapDegrees(yawOf(d) - yRot));
            return mode.useItem(player, hand);
        } finally {
            player.setXRot(xRot);
            player.setYRot(yRot);
        }
    }

    private static float impulse(boolean positive, boolean negative) {
        return positive == negative ? 0.0F : positive ? 1.0F : -1.0F;
    }

    /** Body of KeyboardInput.tick: vanilla keys, plus the stick's own direction and length. */
    public static void keyboardTick(KeyboardInput input) {
        Options options = Minecraft.getInstance().options;
        Input keys = new Input(options.keyUp.isDown(), options.keyDown.isDown(), options.keyLeft.isDown(),
                options.keyRight.isDown(), options.keyJump.isDown(), options.keyShift.isDown(),
                options.keySprint.isDown());
        input.keyPresses = keys;
        if (stickHeld()) {
            TouchClientInput.setMoveVector(input, new Vec2(-stickX(), stickY()));
            // Keys, clicks and mouse moves tell the "no input for a minute: 30 FPS" limiter that
            // somebody is playing; the stick bypasses them, so it has to say so itself.
            Minecraft.getInstance().getFramerateLimitTracker().onInputReceived();
            return;
        }
        TouchClientInput.setMoveVector(input, new Vec2(impulse(keys.left(), keys.right()),
                impulse(keys.forward(), keys.backward())).normalized());
    }

    /**
     * Body of Hud.extractCrosshair: vanilla, except that the tap-to-interact modes have no crosshair
     * (the attack cooldown bar still shows while it fills).
     */
    public static void extractCrosshair(net.minecraft.client.gui.Hud hud, GuiGraphicsExtractor graphics,
            DeltaTracker deltaTracker) {
        Minecraft minecraft = Minecraft.getInstance();
        Options options = minecraft.options;
        boolean tapMode = tapMode();
        if (!options.getCameraType().isFirstPerson()) {
            return;
        }
        if (minecraft.gameMode.getPlayerMode() == GameType.SPECTATOR && !spectatorCrosshair(minecraft)) {
            return;
        }
        if (minecraft.debugEntries.isCurrentlyEnabled(DebugScreenEntries.THREE_DIMENSIONAL_CROSSHAIR)) {
            return;
        }
        graphics.nextStratum();
        if (!tapMode) {
            graphics.blitSprite(RenderPipelines.CROSSHAIR, CROSSHAIR, (graphics.guiWidth() - 15) / 2,
                    (graphics.guiHeight() - 15) / 2, 15, 15);
        }
        if (options.attackIndicator().get() != AttackIndicatorStatus.CROSSHAIR) {
            return;
        }
        LocalPlayer player = minecraft.player;
        float scale = player.getAttackStrengthScale(0.0F);
        boolean full = false;
        if (!tapMode && minecraft.crosshairPickEntity instanceof LivingEntity && scale >= 1.0F) {
            full = player.getCurrentItemAttackStrengthDelay() > 5.0F && minecraft.crosshairPickEntity.isAlive();
            AttackRange range = player.getActiveItem().get(DataComponents.ATTACK_RANGE);
            full &= range == null || range.isInRange(player, minecraft.hitResult.getLocation());
        }
        int y = graphics.guiHeight() / 2 - 7 + 16;
        int x = graphics.guiWidth() / 2 - 8;
        if (full) {
            graphics.blitSprite(RenderPipelines.CROSSHAIR, INDICATOR_FULL, x, y, 16, 16);
        } else if (scale < 1.0F) {
            int progress = (int) (scale * 17.0F);
            graphics.blitSprite(RenderPipelines.CROSSHAIR, INDICATOR_BACKGROUND, x, y, 16, 4);
            graphics.blitSprite(RenderPipelines.CROSSHAIR, INDICATOR_PROGRESS, 16, 4, 0, 0, x, y, progress, 4);
        }
    }

    private static boolean spectatorCrosshair(Minecraft minecraft) {
        HitResult hit = minecraft.hitResult;
        if (hit instanceof EntityHitResult entityHit) {
            return entityHit.getEntity() instanceof net.minecraft.world.MenuProvider;
        }
        if (hit instanceof net.minecraft.world.phys.BlockHitResult blockHit
                && hit.getType() == HitResult.Type.BLOCK) {
            return minecraft.level.getBlockState(blockHit.getBlockPos())
                    .showAsInteractableInSpectatorMode(minecraft.level, blockHit.getBlockPos(), blockHit);
        }
        return false;
    }

    /** What a tap or a hold would do right now, for web/touch.js (see ChunkBridge.playerFlags). */
    public static int actionFlags(Minecraft minecraft) {
        int f = 0;
        LocalPlayer player = minecraft.player;
        if (minecraft.hitResult instanceof EntityHitResult hit) {
            f |= FLAG_TARGET_ENTITY;
            Entity entity = hit.getEntity();
            if (!(entity instanceof net.minecraft.world.entity.monster.Enemy) && !(entity instanceof Player)) {
                f |= FLAG_TARGET_FRIENDLY;
            }
        }
        ItemStack held = player.getMainHandItem();
        if (!held.isEmpty() && held.getUseDuration(player) > 0) {
            FoodProperties food = held.get(DataComponents.FOOD);
            if (food == null || player.canEat(food.canAlwaysEat())) {
                f |= FLAG_HOLD_USES;
            }
        }
        return f;
    }
}
