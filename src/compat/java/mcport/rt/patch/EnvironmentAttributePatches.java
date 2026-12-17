package mcport.rt.patch;

import it.unimi.dsi.fastutil.longs.Long2ObjectOpenHashMap;
import java.util.IdentityHashMap;
import net.minecraft.core.BlockPos;
import net.minecraft.world.attribute.EnvironmentAttribute;
import net.minecraft.world.attribute.EnvironmentAttributeMap;
import net.minecraft.world.attribute.EnvironmentAttributeReader;
import net.minecraft.world.attribute.EnvironmentAttributes;
import net.minecraft.world.attribute.modifier.AttributeModifier;
import net.minecraft.world.attribute.modifier.MobSpawnSettingsModifier;
import net.minecraft.world.phys.Vec3;

/**
 * Browser-side cache for the hottest positional environment attribute.
 *
 * <p>{@code ClientLevel.doAnimateTick} samples 1,334 random block positions per
 * client tick and asks for {@code AMBIENT_PARTICLES} at each one. The vanilla
 * {@link EnvironmentAttributeReader#getValue(EnvironmentAttribute, BlockPos)}
 * default resolves the biome and evaluates the attribute layers every time.
 * On the Wasm-GC client that was 9.2% of all sampled main-thread time, plus the
 * biome palette lookups underneath it.</p>
 *
 * <p>Ambient particles are a biome property: the value is constant inside a
 * 4x4x4-block biome cell and does not change with time. Cache it per quart cell
 * for about one second. A one-second refresh bounds any stale value after a
 * datapack/resource reload while still turning ~26,000 lookups per second into
 * a few thousand misses on the first tick and near-100% hits afterwards.</p>
 *
 * <p>Every other attribute (and every other reader) goes straight to the
 * original three-argument implementation, so this patch cannot change their
 * semantics.</p>
 */
public final class EnvironmentAttributePatches {
    private EnvironmentAttributePatches() {
    }

    /** Four thousand cells cover the 64-block cube sampled by animateTick. */
    private static final int MAX_ENTRIES = 8192;
    /** One-second buckets: ambient particles do not change within a tick. */
    private static final int BUCKET_SHIFT = 10;

    private static EnvironmentAttributeReader cachedReader;
    private static Long2ObjectOpenHashMap<Object> cache;
    private static long cachedBucket = Long.MIN_VALUE;
    private static int calls;

    /**
     * Replacement body for
     * {@code EnvironmentAttributeReader.getValue(EnvironmentAttribute, BlockPos)}.
     */
    @SuppressWarnings("unchecked")
    public static <Value> Value getValue(EnvironmentAttributeReader reader,
            EnvironmentAttribute<Value> attribute, BlockPos pos) {
        // Identity comparison through Object avoids a generic-cast error between
        // EnvironmentAttribute<Value> and the List<AmbientParticle> field type.
        if ((Object) attribute == (Object) EnvironmentAttributes.NATURAL_MOB_SPAWNS) {
            return mobSpawns(reader, attribute, pos);
        }
        if ((Object) attribute != (Object) EnvironmentAttributes.AMBIENT_PARTICLES) {
            return reader.getValue(attribute, Vec3.atCenterOf(pos), null);
        }

        // currentTimeMillis is a JS boundary crossing in the browser. Check the
        // one-second bucket once per 256 lookups instead of on every one of the
        // ~26,000 calls per second; the worst-case staleness is ~0.8 tick, far
        // below the one-second bucket itself.
        if (reader != cachedReader || ((++calls & 255) == 0
                && (System.currentTimeMillis() >> BUCKET_SHIFT) != cachedBucket)) {
            cachedReader = reader;
            cachedBucket = System.currentTimeMillis() >> BUCKET_SHIFT;
            if (cache == null) {
                cache = new Long2ObjectOpenHashMap<>(2048);
            } else {
                cache.clear();
            }
        }

        // 24 bits of quart X, 24 bits of quart Z, 8 bits of quart Y. The world
        // border is +/-30M blocks, so 24 signed quart bits are sufficient.
        long key = ((long) (pos.getX() >> 2) & 0xFFFFFFL)
                | (((long) (pos.getZ() >> 2) & 0xFFFFFFL) << 24)
                | (((long) (pos.getY() >> 2) & 0xFFL) << 48);
        Object cached = cache.get(key);
        if (cached != null) {
            return (Value) cached;
        }

        Value value = reader.getValue(attribute, Vec3.atCenterOf(pos), null);
        if (value != null) {
            if (cache.size() >= MAX_ENTRIES) {
                cache.clear();
            }
            cache.put(key, value);
        }
        return value;
    }

    /** Exact-block NATURAL_MOB_SPAWNS results per reader (one per dimension), refreshed every second. */
    private static final IdentityHashMap<EnvironmentAttributeReader, Long2ObjectOpenHashMap<Object>> SPAWN_CACHES =
            new IdentityHashMap<>();
    private static final int MAX_SPAWN_ENTRIES = 16384;
    private static long spawnBucket = Long.MIN_VALUE;
    private static int spawnCalls;

    /**
     * {@code NaturalSpawner.createState} asks for {@code NATURAL_MOB_SPAWNS} at every mob's block on
     * every server tick. The attribute is full-resolution, so each call runs
     * {@code BiomeManager.getBiome} (the zoomed lookup: eight hashed neighbour cells) and folds the
     * biome's spawn-settings layers: 5-8% of all main-thread time on the throttled 2018-MacBook
     * profile. The result is a function of the block position (the biome there) only, and mobs mostly
     * stand still or move a block at a time, so the value for that exact block is reused for up to
     * one second. Keyed by the exact block, never by a coarser cell, so the zoomed biome is the same
     * one vanilla resolves.
     */
    @SuppressWarnings("unchecked")
    private static <Value> Value mobSpawns(EnvironmentAttributeReader reader, EnvironmentAttribute<Value> attribute,
            BlockPos pos) {
        if ((++spawnCalls & 255) == 0 || spawnBucket == Long.MIN_VALUE) {
            long bucket = System.currentTimeMillis() >> BUCKET_SHIFT;
            if (bucket != spawnBucket) {
                spawnBucket = bucket;
                SPAWN_CACHES.clear();
            }
        }
        Long2ObjectOpenHashMap<Object> cache = SPAWN_CACHES.get(reader);
        if (cache == null) {
            if (SPAWN_CACHES.size() >= 8) {
                SPAWN_CACHES.clear();
            }
            cache = new Long2ObjectOpenHashMap<>(1024);
            SPAWN_CACHES.put(reader, cache);
        }
        long key = pos.asLong();
        Object cached = cache.get(key);
        if (cached != null) {
            return (Value) cached;
        }
        Value value = reader.getValue(attribute, Vec3.atCenterOf(pos), null);
        if (value != null) {
            if (cache.size() >= MAX_SPAWN_ENTRIES) {
                cache.clear();
            }
            cache.put(key, value);
        }
        return value;
    }

    /** Overlay results per overlay argument: up to four (base, result) pairs each. */
    private static final IdentityHashMap<Object, Object[]> OVERLAYS = new IdentityHashMap<>();
    private static final int OVERLAY_SLOTS = 4;
    private static final int MAX_OVERLAYS = 4096;

    /**
     * Replacement body for {@code EnvironmentAttributeMap.Entry.applyModifier(Value)}, whose
     * vanilla body is {@code return this.modifier.apply(value, this.argument);}.
     *
     * <p>The integrated server asks for {@code NATURAL_MOB_SPAWNS} for every mob on every tick
     * ({@code NaturalSpawner.createState}) and for every spawn attempt ({@code mobsAt}). Each
     * biome layer applies {@link MobSpawnSettingsModifier.Overlay}, which merges two immutable
     * {@code MobSpawnSettings} into a freshly built one: set/map containment checks, a builder
     * and new weighted lists per call. On the throttled 2018-MacBook profile that merge was
     * about 7% of all main-thread time.</p>
     *
     * <p>The merge is a pure function of its two immutable inputs, so the same (base, overlay)
     * pair always yields an equal result; returning the result computed for that exact pair
     * (by identity) is behaviour-preserving. Every other modifier is called exactly as before.
     * The table is bounded and keyed by identity, so a datapack reload simply starts new entries.</p>
     */
    @SuppressWarnings({"unchecked", "rawtypes"})
    public static Object entryApplyModifier(EnvironmentAttributeMap.Entry entry, Object value) {
        AttributeModifier modifier = entry.modifier();
        Object argument = entry.argument();
        if (!(modifier instanceof MobSpawnSettingsModifier.Overlay)) {
            return modifier.apply(value, argument);
        }
        Object[] slots = OVERLAYS.get(argument);
        if (slots != null) {
            for (int i = 0; i < OVERLAY_SLOTS * 2; i += 2) {
                if (slots[i] == value && slots[i] != null) {
                    return slots[i + 1];
                }
            }
        }
        Object result = modifier.apply(value, argument);
        if (value == null) {
            return result;
        }
        if (slots == null) {
            if (OVERLAYS.size() >= MAX_OVERLAYS) {
                OVERLAYS.clear();
            }
            slots = new Object[OVERLAY_SLOTS * 2 + 1];
            OVERLAYS.put(argument, slots);
        }
        // Round-robin replacement; the last element counts insertions.
        int next = slots[OVERLAY_SLOTS * 2] == null ? 0 : (Integer) slots[OVERLAY_SLOTS * 2];
        slots[next * 2] = value;
        slots[next * 2 + 1] = result;
        slots[OVERLAY_SLOTS * 2] = (next + 1) % OVERLAY_SLOTS;
        return result;
    }
}
