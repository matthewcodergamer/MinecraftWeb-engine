package net.minecraft.client.player;

import net.minecraft.world.phys.Vec2;

/** Lets the touch patches set {@link ClientInput}'s protected move vector (same package). */
public final class TouchClientInput {
    private TouchClientInput() {
    }

    public static void setMoveVector(ClientInput input, Vec2 vector) {
        input.moveVector = vector;
    }
}
