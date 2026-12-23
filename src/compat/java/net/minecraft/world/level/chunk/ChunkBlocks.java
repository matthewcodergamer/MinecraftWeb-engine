package net.minecraft.world.level.chunk;

import java.util.EnumSet;
import net.minecraft.core.BlockPos;
import net.minecraft.world.level.LevelHeightAccessor;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.chunk.status.ChunkStatus;
import net.minecraft.world.level.levelgen.Heightmap;
import net.minecraft.world.level.levelgen.Heightmap.Types;
import net.minecraft.world.level.lighting.LevelLightEngine;
import net.minecraft.world.level.lighting.LightEngine;

/**
 * Block access of chunks that are being generated, with vanilla's results.
 *
 * <p>Vanilla asks the level's dimension type for the height range several times per block it reads or
 * writes, through a registry holder and three interface calls each. A JVM folds that away; here it was
 * 7% of world generation. A level's range never changes, so the last level's is remembered.
 */
public final class ChunkBlocks {
    private static LevelHeightAccessor level;
    private static int minY;
    private static int height;
    private static ChunkStatus status;
    private static Types[] statusHeightmaps;

    private ChunkBlocks() {
    }

    private static void remember(LevelHeightAccessor accessor) {
        minY = accessor.getMinY();
        height = accessor.getHeight();
        level = accessor;
    }

    /** Lets go of the last level, so that a world that was left can be freed. */
    public static void forgetLevel() {
        level = null;
    }

    public static int getMinY(ChunkAccess chunk) {
        if (chunk.levelHeightAccessor != level) {
            remember(chunk.levelHeightAccessor);
        }
        return minY;
    }

    public static int getHeight(ChunkAccess chunk) {
        if (chunk.levelHeightAccessor != level) {
            remember(chunk.levelHeightAccessor);
        }
        return height;
    }

    public static boolean isOutsideBuildHeight(LevelHeightAccessor accessor, int blockY) {
        int above = blockY - accessor.getMinY();
        return above < 0 || above >= accessor.getHeight();
    }

    public static BlockState getBlockState(ProtoChunk chunk, BlockPos pos) {
        int y = pos.getY();
        int above = y - getMinY(chunk);
        if (above < 0 || above >= height) {
            return Blocks.VOID_AIR.defaultBlockState();
        }
        LevelChunkSection section = chunk.getSection(above >> 4);
        return section.hasOnlyAir() ? Blocks.AIR.defaultBlockState()
                : section.getBlockState(pos.getX() & 15, y & 15, pos.getZ() & 15);
    }

    public static BlockState setBlockState(ProtoChunk chunk, BlockPos pos, BlockState state, int flags) {
        int y = pos.getY();
        int above = y - getMinY(chunk);
        if (above < 0 || above >= height) {
            return Blocks.VOID_AIR.defaultBlockState();
        }
        LevelChunkSection section = chunk.getSection(above >> 4);
        boolean wasEmpty = section.hasOnlyAir();
        if (wasEmpty && state.is(Blocks.AIR)) {
            return state;
        }
        int localX = pos.getX() & 15;
        int localZ = pos.getZ() & 15;
        BlockState oldState = section.setBlockState(localX, y & 15, localZ, state);
        ChunkStatus chunkStatus = chunk.getPersistedStatus();
        if (chunkStatus.isOrAfter(ChunkStatus.INITIALIZE_LIGHT)) {
            boolean isEmpty = section.hasOnlyAir();
            if (isEmpty != wasEmpty) {
                lightEngine(chunk).updateSectionStatus(pos, isEmpty);
            }
            if (LightEngine.hasDifferentLightProperties(oldState, state)) {
                chunk.skyLightSources.update(chunk, localX, y, localZ);
                lightEngine(chunk).checkBlock(pos);
            }
        }
        if (chunkStatus != status) {
            statusHeightmaps = chunkStatus.heightmapsAfter().toArray(new Types[0]);
            status = chunkStatus;
        }
        EnumSet<Types> toPrime = null;
        for (Types type : statusHeightmaps) {
            Heightmap heightmap = chunk.heightmaps.get(type);
            if (heightmap == null) {
                if (toPrime == null) {
                    toPrime = EnumSet.noneOf(Types.class);
                }
                toPrime.add(type);
            } else {
                heightmap.update(localX, y, localZ, state);
            }
        }
        if (toPrime != null) {
            Heightmap.primeHeightmaps(chunk, toPrime);
        }
        return oldState;
    }

    /** ProtoChunk's own light engine (a GETTER rule in patches/rules.txt fills this in). */
    private static native LevelLightEngine lightEngine(ProtoChunk chunk);
}
