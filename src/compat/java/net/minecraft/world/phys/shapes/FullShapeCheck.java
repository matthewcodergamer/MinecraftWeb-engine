package net.minecraft.world.phys.shapes;

import net.minecraft.world.level.block.Block;

/**
 * Call sites of {@code Block.isShapeFullBlock}: the full block and the empty shape, which is what
 * nearly every caller passes, need no trip through its weak-keyed Guava cache.
 */
public final class FullShapeCheck {
    private FullShapeCheck() {
    }

    public static boolean isShapeFullBlock(VoxelShape shape) {
        if (shape == Shapes.block()) {
            return true;
        }
        return !shape.isEmpty() && Block.isShapeFullBlock(shape);
    }
}
