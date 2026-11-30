package mcport.rt.patch;

import net.minecraft.world.entity.boss.enderdragon.EnderDragon;
import net.minecraft.world.entity.boss.enderdragon.phases.DragonChargePlayerPhase;
import net.minecraft.world.entity.boss.enderdragon.phases.DragonDeathPhase;
import net.minecraft.world.entity.boss.enderdragon.phases.DragonHoldingPatternPhase;
import net.minecraft.world.entity.boss.enderdragon.phases.DragonHoverPhase;
import net.minecraft.world.entity.boss.enderdragon.phases.DragonLandingApproachPhase;
import net.minecraft.world.entity.boss.enderdragon.phases.DragonLandingPhase;
import net.minecraft.world.entity.boss.enderdragon.phases.DragonPhaseInstance;
import net.minecraft.world.entity.boss.enderdragon.phases.DragonSittingAttackingPhase;
import net.minecraft.world.entity.boss.enderdragon.phases.DragonSittingFlamingPhase;
import net.minecraft.world.entity.boss.enderdragon.phases.DragonSittingScanningPhase;
import net.minecraft.world.entity.boss.enderdragon.phases.DragonStrafePlayerPhase;
import net.minecraft.world.entity.boss.enderdragon.phases.DragonTakeoffPhase;
import net.minecraft.world.entity.boss.enderdragon.phases.EnderDragonPhase;

/**
 * {@code EnderDragonPhase.createInstance} finds the phase class's {@code (EnderDragon)} constructor
 * through reflection. The browser build keeps no reflective constructor metadata, so the lookup
 * threw NoSuchMethodException on the server thread as soon as the dragon fight created the dragon:
 * entering the End crashed the world ("Exception ticking world"). Construct the same phase classes
 * directly; behaviour is otherwise unchanged.
 */
public final class DragonPhasePatches {
    private DragonPhasePatches() {
    }

    public static DragonPhaseInstance createInstance(EnderDragonPhase<?> phase, EnderDragon dragon) {
        Object p = phase;
        if (p == EnderDragonPhase.HOLDING_PATTERN) {
            return new DragonHoldingPatternPhase(dragon);
        } else if (p == EnderDragonPhase.STRAFE_PLAYER) {
            return new DragonStrafePlayerPhase(dragon);
        } else if (p == EnderDragonPhase.LANDING_APPROACH) {
            return new DragonLandingApproachPhase(dragon);
        } else if (p == EnderDragonPhase.LANDING) {
            return new DragonLandingPhase(dragon);
        } else if (p == EnderDragonPhase.TAKEOFF) {
            return new DragonTakeoffPhase(dragon);
        } else if (p == EnderDragonPhase.SITTING_FLAMING) {
            return new DragonSittingFlamingPhase(dragon);
        } else if (p == EnderDragonPhase.SITTING_SCANNING) {
            return new DragonSittingScanningPhase(dragon);
        } else if (p == EnderDragonPhase.SITTING_ATTACKING) {
            return new DragonSittingAttackingPhase(dragon);
        } else if (p == EnderDragonPhase.CHARGING_PLAYER) {
            return new DragonChargePlayerPhase(dragon);
        } else if (p == EnderDragonPhase.DYING) {
            return new DragonDeathPhase(dragon);
        } else if (p == EnderDragonPhase.HOVERING) {
            return new DragonHoverPhase(dragon);
        }
        throw new Error(new NoSuchMethodException("dragon phase " + phase));
    }
}
