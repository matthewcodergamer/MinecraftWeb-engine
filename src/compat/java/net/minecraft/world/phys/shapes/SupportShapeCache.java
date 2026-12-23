package net.minecraft.world.phys.shapes;

import it.unimi.dsi.fastutil.doubles.DoubleList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.IdentityHashMap;
import java.util.Map;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.world.level.BlockGetter;
import net.minecraft.world.level.EmptyBlockGetter;
import net.minecraft.world.level.block.SupportType;
import net.minecraft.world.level.block.state.BlockState;

/**
 * Block states ask 18 questions about their support shape while the game registers its blocks (is
 * this face full, does it support the center, does it support a rigid block; for each of six faces).
 * Each one is a shape join, and tens of thousands of states share a few hundred shapes. The answers
 * depend on nothing but the shape's geometry, so ask once per geometry.
 */
public final class SupportShapeCache {
    private static final int TYPES = SupportType.values().length;
    private static final int FACES = Direction.values().length;
    private static final byte NO = 1;
    private static final byte YES = 2;

    private static final Map<VoxelShape, byte[]> BY_SHAPE = new IdentityHashMap<>();
    private static final Map<Geometry, byte[]> BY_GEOMETRY = new HashMap<>();
    private static BlockState lastState;
    private static byte[] lastAnswers;

    private SupportShapeCache() {
    }

    /** Call sites of SupportType.isSupporting: the block state cache, and dynamic shapes in a world. */
    public static boolean isSupporting(SupportType type, BlockState state, BlockGetter level, BlockPos pos,
            Direction direction) {
        if (level != EmptyBlockGetter.INSTANCE || pos != BlockPos.ZERO) {
            return type.isSupporting(state, level, pos, direction);
        }
        byte[] answers = lastAnswers;
        if (state != lastState) {
            answers = answersFor(state.getBlockSupportShape(level, pos));
            lastState = state;
            lastAnswers = answers;
        }
        int index = direction.ordinal() * TYPES + type.ordinal();
        byte answer = answers[index];
        if (answer == 0) {
            answer = type.isSupporting(state, level, pos, direction) ? YES : NO;
            answers[index] = answer;
        }
        return answer == YES;
    }

    private static byte[] answersFor(VoxelShape shape) {
        byte[] answers = BY_SHAPE.get(shape);
        if (answers == null) {
            Geometry geometry = new Geometry(shape);
            answers = BY_GEOMETRY.get(geometry);
            if (answers == null) {
                answers = new byte[FACES * TYPES];
                BY_GEOMETRY.put(geometry, answers);
            }
            BY_SHAPE.put(shape, answers);
        }
        return answers;
    }

    /** The coordinates on each axis and which cells between them are filled. */
    private static final class Geometry {
        private final long[] data;
        private final int hash;

        Geometry(VoxelShape shape) {
            DiscreteVoxelShape cells = shape.shape;
            DoubleList xs = shape.getCoords(Direction.Axis.X);
            DoubleList ys = shape.getCoords(Direction.Axis.Y);
            DoubleList zs = shape.getCoords(Direction.Axis.Z);
            int nx = cells.getSize(Direction.Axis.X);
            int ny = cells.getSize(Direction.Axis.Y);
            int nz = cells.getSize(Direction.Axis.Z);
            long[] d = new long[4 + xs.size() + ys.size() + zs.size() + (nx * ny * nz + 63) / 64];
            d[0] = nx;
            d[1] = ny;
            d[2] = nz;
            d[3] = (xs instanceof CubePointRange ? 1 : 0) | (ys instanceof CubePointRange ? 2 : 0)
                    | (zs instanceof CubePointRange ? 4 : 0);
            int at = put(d, put(d, put(d, 4, xs), ys), zs);
            int bit = 0;
            for (int x = 0; x < nx; x++) {
                for (int y = 0; y < ny; y++) {
                    for (int z = 0; z < nz; z++, bit++) {
                        if (cells.isFull(x, y, z)) {
                            d[at + (bit >> 6)] |= 1L << (bit & 63);
                        }
                    }
                }
            }
            this.data = d;
            this.hash = Arrays.hashCode(d);
        }

        private static int put(long[] d, int at, DoubleList list) {
            for (int i = 0; i < list.size(); i++) {
                d[at++] = Double.doubleToLongBits(list.getDouble(i));
            }
            return at;
        }

        @Override
        public boolean equals(Object other) {
            return other instanceof Geometry && Arrays.equals(data, ((Geometry) other).data);
        }

        @Override
        public int hashCode() {
            return hash;
        }
    }
}
