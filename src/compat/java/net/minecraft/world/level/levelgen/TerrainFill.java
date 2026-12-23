package net.minecraft.world.level.levelgen;

import net.minecraft.core.BlockPos.MutableBlockPos;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.chunk.ChunkAccess;
import net.minecraft.world.level.chunk.LevelChunkSection;
import net.minecraft.world.level.levelgen.Heightmap.Types;
import net.minecraft.world.level.levelgen.densityfunction.DensityVolume;
import net.minecraft.world.level.levelgen.densityfunction.ScopedDensityBuffer;

/**
 * NoiseBasedChunkGenerator.doFill with the same blocks, height maps and fluid updates.
 *
 * <p>Vanilla looks the section, the dimension's height and the default block up again for every one of
 * a chunk's 98,304 blocks. Here a section is looked up once per sixteen blocks, solid blocks skip the
 * aquifer (which answers "no fluid" for them), and a column's height maps are left alone once its
 * surface is found: every block below it would leave them as they are.
 */
public final class TerrainFill {
    private TerrainFill() {
    }

    public static void doFill(NoiseBasedChunkGenerator generator, NoiseChunk noiseChunk, ChunkAccess chunk) {
        Heightmap oceanFloor = chunk.getOrCreateHeightmapUnprimed(Types.OCEAN_FLOOR_WG);
        Heightmap worldSurface = chunk.getOrCreateHeightmapUnprimed(Types.WORLD_SURFACE_WG);
        Aquifer aquifer = noiseChunk.aquifer();
        MutableBlockPos blockPos = new MutableBlockPos();
        DensityVolume volume = noiseChunk.volume();
        NoiseGeneratorSettings settings = generator.generatorSettings().value();
        BlockState defaultBlock = settings.defaultBlock();
        BlockState air = Blocks.AIR.defaultBlockState();
        int sizeX = volume.sizeX();
        int sizeY = volume.sizeY();
        int sizeZ = volume.sizeZ();
        try (ScopedDensityBuffer density = noiseChunk.cachingSamplers()
                .get(settings.noiseRouter().finalDensity()).sampleVolume(volume)) {
            for (int z = 0; z < sizeZ; z++) {
                int blockZ = volume.blockZ(z);
                for (int x = 0; x < sizeX; x++) {
                    int blockX = volume.blockX(x);
                    boolean floorFound = false;
                    boolean surfaceFound = false;
                    int sectionY = Integer.MIN_VALUE;
                    LevelChunkSection section = null;
                    for (int y = sizeY - 1; y >= 0; y--) {
                        int blockY = volume.blockY(y);
                        float value = density.get(volume.indexUnchecked(x, y, z));
                        boolean solid = value > 0.0F;
                        BlockState state = solid ? null : aquifer.computeSubstance(blockX, blockY, blockZ, value);
                        if (state == null) {
                            state = defaultBlock;
                        }
                        if (state == air) {
                            continue;
                        }
                        if (blockY >> 4 != sectionY) {
                            sectionY = blockY >> 4;
                            section = chunk.getSection(chunk.getSectionIndex(blockY));
                        }
                        section.setBlockState(x, blockY & 15, z, state, false);
                        if (!floorFound && oceanFloor.update(x, blockY, z, state)) {
                            floorFound = oceanFloor.getFirstAvailable(x, z) == blockY + 1;
                        }
                        if (!surfaceFound && worldSurface.update(x, blockY, z, state)) {
                            surfaceFound = worldSurface.getFirstAvailable(x, z) == blockY + 1;
                        }
                        if (!solid && aquifer.shouldScheduleFluidUpdate() && !state.getFluidState().isEmpty()) {
                            chunk.markPosForPostProcessing(blockPos.set(blockX, blockY, blockZ));
                        }
                    }
                }
            }
        }
    }
}
