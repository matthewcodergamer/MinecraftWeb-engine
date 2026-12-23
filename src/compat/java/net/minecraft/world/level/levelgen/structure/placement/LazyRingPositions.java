package net.minecraft.world.level.levelgen.structure.placement;

import com.mojang.datafixers.util.Pair;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Holder;
import net.minecraft.core.HolderSet;
import net.minecraft.core.QuartPos;
import net.minecraft.core.SectionPos;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.util.RandomSource;
import net.minecraft.util.thread.BrowserTaskSlicing;
import net.minecraft.world.level.ChunkPos;
import net.minecraft.world.level.LevelReader;
import net.minecraft.world.level.StructureManager;
import net.minecraft.world.level.biome.Biome;
import net.minecraft.world.level.biome.BiomeResolver;
import net.minecraft.world.level.biome.BiomeSource;
import net.minecraft.world.level.chunk.ChunkGenerator;
import net.minecraft.world.level.chunk.ChunkGeneratorStructureState;
import net.minecraft.world.level.levelgen.structure.Structure;
import net.minecraft.world.level.levelgen.structure.StructureSet;

/**
 * Stronghold positions, worked out one at a time when something asks about them.
 *
 * <p>Vanilla picks 128 starting points on rings around the world origin and moves each one to a
 * preferred biome found by sampling 3,249 columns around it. It does that for all of them while the
 * world loads, on the JVM's spare cores. Here they share one thread with the rest of the load and
 * were the largest single cost of it (16 s of 44 s on the throttled iPhone 11 profile), although no
 * stronghold can be near the spawn point.</p>
 *
 * <p>The search moves a position by at most {@link #MAX_SHIFT} chunks on each axis, and every
 * position has its own random source, forked in the same order as in vanilla. So the search for one
 * position can run at any time with the same result, and a question about a chunk only needs the
 * positions that start within that distance of it. The answers are the ones vanilla gives.</p>
 */
public final class LazyRingPositions extends CompletableFuture<List<ChunkPos>> {
    /** Search radius in blocks, from ChunkGeneratorStructureState.generateRingPositions. */
    private static final int SEARCH_RADIUS = 112;
    /** The search covers blocks -104..+120 from the start chunk's corner: chunks -7..+7. */
    private static final int MAX_SHIFT = 7;

    private final ChunkGeneratorStructureState state;
    private final HolderSet<Biome> preferredBiomes;
    private final Candidate[] candidates;

    private LazyRingPositions(ChunkGeneratorStructureState state, ConcentricRingsStructurePlacement placement) {
        this.state = state;
        this.preferredBiomes = placement.preferredBiomes();
        int distance = placement.distance();
        int count = placement.count();
        int spread = placement.spread();
        this.candidates = new Candidate[count];
        RandomSource random = RandomSource.create();
        random.setSeed(concentricRingsSeed(state));
        double angle = random.nextDouble() * Math.PI * 2.0;
        int positionInCircle = 0;
        int circle = 0;
        for (int i = 0; i < count; i++) {
            double dist = 4 * distance + distance * circle * 6 + (random.nextDouble() - 0.5) * (distance * 2.5);
            int initialX = (int) Math.round(Math.cos(angle) * dist);
            int initialZ = (int) Math.round(Math.sin(angle) * dist);
            candidates[i] = new Candidate(initialX, initialZ, random.fork());
            angle += (Math.PI * 2) / spread;
            if (++positionInCircle == spread) {
                circle++;
                positionInCircle = 0;
                spread += 2 * spread / (circle + 1);
                spread = Math.min(spread, count - i);
                angle += random.nextDouble() * Math.PI * 2.0;
            }
        }
    }

    // Private fields and methods of the vanilla classes; the bodies come from patches/rules.txt.
    private static native long concentricRingsSeed(ChunkGeneratorStructureState state);

    private static native BiomeSource biomeSource(ChunkGeneratorStructureState state);

    private static native Map<ConcentricRingsStructurePlacement, CompletableFuture<List<ChunkPos>>> ringPositions(
            ChunkGeneratorStructureState state);

    private static native Pair<BlockPos, Holder<Structure>> structureGeneratingAt(Set<Holder<Structure>> structures,
            LevelReader level, StructureManager structureManager, boolean createReference, StructurePlacement config,
            ChunkPos chunkTarget);

    /** Call site in ChunkGeneratorStructureState.generatePositions. */
    public static CompletableFuture<List<ChunkPos>> generate(ChunkGeneratorStructureState state,
            Holder<StructureSet> structureSet, ConcentricRingsStructurePlacement placement) {
        return placement.count() == 0
                ? CompletableFuture.completedFuture(List.of())
                : new LazyRingPositions(state, placement);
    }

    /** ConcentricRingsStructurePlacement.isPlacementChunk. */
    public static boolean isPlacementChunk(ConcentricRingsStructurePlacement placement,
            ChunkGeneratorStructureState state, int sourceX, int sourceZ) {
        state.ensureStructuresGenerated();
        CompletableFuture<List<ChunkPos>> positions = ringPositions(state).get(placement);
        if (positions == null) {
            return false;
        }
        if (!(positions instanceof LazyRingPositions)) {
            return positions.join().contains(new ChunkPos(sourceX, sourceZ));
        }
        LazyRingPositions rings = (LazyRingPositions) positions;
        for (Candidate candidate : rings.candidates) {
            if (Math.abs(candidate.initialX - sourceX) <= MAX_SHIFT
                    && Math.abs(candidate.initialZ - sourceZ) <= MAX_SHIFT) {
                ChunkPos pos = rings.resolve(candidate);
                if (pos.x() == sourceX && pos.z() == sourceZ) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * ChunkGenerator.getNearestGeneratedStructure for ring placements (eyes of ender, /locate): the
     * closest position whose structure generates, the first in ring order when two are equally close.
     * Vanilla walks all positions in ring order; this walks them by the closest they can possibly be
     * and stops once none of the rest can win.
     */
    public static Pair<BlockPos, Holder<Structure>> nearestGenerated(ChunkGenerator generator,
            Set<Holder<Structure>> structures, ServerLevel level, StructureManager structureManager, BlockPos pos,
            boolean createReference, ConcentricRingsStructurePlacement placement) {
        ChunkGeneratorStructureState state = level.getChunkSource().getGeneratorState();
        state.ensureStructuresGenerated();
        CompletableFuture<List<ChunkPos>> positions = ringPositions(state).get(placement);
        if (positions == null) {
            throw new IllegalStateException("Somehow tried to find structures for a placement that doesn't exist");
        }
        Pair<BlockPos, Holder<Structure>> closestPos = null;
        double closest = Double.MAX_VALUE;
        if (createReference || !(positions instanceof LazyRingPositions)) {
            // Every structure looked at is marked as referenced, so the order is part of the result.
            for (ChunkPos chunkPos : positions.join()) {
                double distSqr = center(chunkPos.x(), chunkPos.z()).distSqr(pos);
                if (closestPos == null || distSqr < closest) {
                    Pair<BlockPos, Holder<Structure>> generating =
                            structureGeneratingAt(structures, level, structureManager, createReference, placement, chunkPos);
                    if (generating != null) {
                        closestPos = generating;
                        closest = distSqr;
                    }
                }
            }
            return closestPos;
        }
        LazyRingPositions rings = (LazyRingPositions) positions;
        int count = rings.candidates.length;
        double[] atLeast = new double[count];
        for (int i = 0; i < count; i++) {
            Candidate candidate = rings.candidates[i];
            BlockPos start = center(candidate.initialX, candidate.initialZ);
            double dx = Math.max(0.0, Math.abs((double) start.getX() - pos.getX()) - MAX_SHIFT * 16);
            double dz = Math.max(0.0, Math.abs((double) start.getZ() - pos.getZ()) - MAX_SHIFT * 16);
            double dy = start.getY() - pos.getY();
            atLeast[i] = dx * dx + dy * dy + dz * dz;
        }
        boolean[] done = new boolean[count];
        int closestIndex = count;
        for (int round = 0; round < count; round++) {
            int next = -1;
            for (int i = 0; i < count; i++) {
                if (!done[i] && (next < 0 || atLeast[i] < atLeast[next])) {
                    next = i;
                }
            }
            if (closestPos != null && atLeast[next] > closest) {
                break;
            }
            done[next] = true;
            ChunkPos chunkPos = rings.resolve(rings.candidates[next]);
            double distSqr = center(chunkPos.x(), chunkPos.z()).distSqr(pos);
            if (closestPos == null || distSqr < closest || distSqr == closest && next < closestIndex) {
                Pair<BlockPos, Holder<Structure>> generating =
                        structureGeneratingAt(structures, level, structureManager, false, placement, chunkPos);
                if (generating != null) {
                    closestPos = generating;
                    closest = distSqr;
                    closestIndex = next;
                }
            }
        }
        return closestPos;
    }

    private static BlockPos center(int chunkX, int chunkZ) {
        return new BlockPos(SectionPos.sectionToBlockCoord(chunkX, 8), 32, SectionPos.sectionToBlockCoord(chunkZ, 8));
    }

    /** ChunkGeneratorStructureState.getRingPositionsFor: every position, as vanilla returns them. */
    @Override
    public List<ChunkPos> join() {
        if (!isDone()) {
            List<ChunkPos> all = new ArrayList<>(candidates.length);
            for (Candidate candidate : candidates) {
                all.add(resolve(candidate));
            }
            complete(all);
        }
        return super.join();
    }

    private ChunkPos resolve(Candidate candidate) {
        if (candidate.position != null) {
            return candidate.position;
        }
        // The search gives the thread up now and then, so a second caller can arrive in the middle.
        CompletableFuture<ChunkPos> running = candidate.running;
        if (running != null) {
            return running.join();
        }
        running = new CompletableFuture<>();
        candidate.running = running;
        try {
            candidate.position = search(candidate);
            running.complete(candidate.position);
            return candidate.position;
        } catch (RuntimeException | Error e) {
            running.completeExceptionally(e);
            throw e;
        } finally {
            candidate.random = null;
        }
    }

    /** BiomeSource.findBiomeHorizontal with the arguments generateRingPositions passes, in slices. */
    private ChunkPos search(Candidate candidate) {
        int centerX = QuartPos.fromBlock(SectionPos.sectionToBlockCoord(candidate.initialX, 8));
        int centerZ = QuartPos.fromBlock(SectionPos.sectionToBlockCoord(candidate.initialZ, 8));
        int radius = QuartPos.fromBlock(SEARCH_RADIUS);
        BiomeResolver resolver = biomeSource(state).createCachingResolver(state.randomState());
        RandomSource random = candidate.random;
        int found = 0;
        int resultX = 0;
        int resultZ = 0;
        for (int z = -radius; z <= radius; z++) {
            for (int x = -radius; x <= radius; x++) {
                if (preferredBiomes.contains(resolver.getNoiseBiome(centerX + x, 0, centerZ + z))) {
                    if (found == 0 || random.nextInt(found + 1) == 0) {
                        resultX = QuartPos.toBlock(centerX + x);
                        resultZ = QuartPos.toBlock(centerZ + z);
                    }
                    found++;
                }
            }
            BrowserTaskSlicing.yieldIfLong();
        }
        return found == 0
                ? new ChunkPos(candidate.initialX, candidate.initialZ)
                : new ChunkPos(SectionPos.blockToSectionCoord(resultX), SectionPos.blockToSectionCoord(resultZ));
    }

    private static final class Candidate {
        final int initialX;
        final int initialZ;
        RandomSource random;
        ChunkPos position;
        CompletableFuture<ChunkPos> running;

        Candidate(int initialX, int initialZ, RandomSource random) {
            this.initialX = initialX;
            this.initialZ = initialZ;
            this.random = random;
        }
    }
}
