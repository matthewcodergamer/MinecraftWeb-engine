package mcport.rt.patch;

import com.mojang.datafixers.DSL;
import com.mojang.datafixers.DataFixer;
import com.mojang.datafixers.DataFixerBuilder;
import com.mojang.datafixers.schemas.Schema;
import com.mojang.datafixers.types.Type;
import com.mojang.serialization.Dynamic;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import net.minecraft.SharedConstants;
import net.minecraft.nbt.NbtUtils;
import net.minecraft.util.datafix.DataFixers;
import net.minecraft.util.filefix.FileFixException;
import net.minecraft.util.filefix.FileFixerUpper;
import net.minecraft.util.worldupdate.UpgradeProgress;
import net.minecraft.world.level.storage.LevelStorageSource.LevelStorageAccess;

/**
 * The converter for worlds of older Minecraft versions, built when the first old data is read.
 *
 * <p>The class {@code DataFixers} builds the formats of every version since 2013 when it is first
 * touched: hundreds of thousands of objects that vanilla makes at every start and keeps. A new world,
 * the bundled buildings and everything this version saved are already in the current format, and
 * the converter hands those back untouched, so for them the stand-ins here answer without it. Data of an
 * older version goes to the real converter, which is then built once.
 */
public final class DataFixerPatches {
    private static final DataFixer FIXER = new LazyFixer();
    private static FileFixerUpper fileFixer;
    /** While true, the two getters below return the real converters (a redirect's target may call what it replaces). */
    private static boolean real;
    private static boolean built;

    private DataFixerPatches() {
    }

    /**
     * DataFixers.optimize: vanilla's Main warms the converter up on its own thread and joins it before
     * constructing Minecraft. Here that ran on the page thread (about 14% of the first 25 s).
     */
    public static CompletableFuture<?> optimize(Set<?> types) {
        return CompletableFuture.completedFuture(null);
    }

    /** DataFixers.getDataFixer(). */
    public static DataFixer getDataFixer() {
        return real ? DataFixers.getDataFixer() : FIXER;
    }

    /** DataFixers.getFileFixer(). */
    public static FileFixerUpper getFileFixer() {
        if (real) {
            return DataFixers.getFileFixer();
        }
        if (fileFixer == null) {
            fileFixer = new LazyFileFixer();
        }
        return fileFixer;
    }

    /** Util.fetchChoiceType: a check for Minecraft's developers whose result nobody uses. */
    public static Type<?> noChoiceType(DSL.TypeReference reference, String name) {
        return null;
    }

    private static DataFixer realFixer(String why) {
        boolean before = begin(why);
        try {
            return getDataFixer();
        } finally {
            real = before;
        }
    }

    private static FileFixerUpper realFileFixer(String why) {
        boolean before = begin(why);
        try {
            return getFileFixer();
        } finally {
            real = before;
        }
    }

    private static boolean begin(String why) {
        if (!built) {
            built = true;
            System.out.println("[DATAFIX] building the converter for older versions: " + why);
        }
        boolean before = real;
        real = true;
        return before;
    }

    private static int currentVersion() {
        return SharedConstants.getCurrentVersion().dataVersion().version();
    }

    private static final class LazyFixer implements DataFixer {
        /** The real one also returns the input when there is nothing between the two versions. */
        @Override
        public <T> Dynamic<T> update(DSL.TypeReference type, Dynamic<T> input, int version, int newVersion) {
            if (version >= newVersion) {
                return input;
            }
            return realFixer(type.typeName() + " of version " + version).update(type, input, version, newVersion);
        }

        @Override
        public Schema getSchema(int key) {
            return realFixer("schema " + key).getSchema(key);
        }
    }

    /** What FileFixerUpper asks its converter for. */
    private static final class LazyResult extends DataFixerBuilder.Result {
        LazyResult(DataFixerBuilder builder) {
            builder.super(null);
        }

        @Override
        public DataFixer fixer() {
            return FIXER;
        }
    }

    /** Converts nothing itself: a folder in this version's layout needs no steps, an older one goes to the real one. */
    private static final class LazyFileFixer extends FileFixerUpper {
        LazyFileFixer() {
            super(new LazyResult(new DataFixerBuilder(0)), List.of(), 0);
        }

        @Override
        public boolean requiresFileFixing(int version) {
            return version < currentVersion() && realFileFixer("world folder of version " + version).requiresFileFixing(version);
        }

        @Override
        public Dynamic<?> fix(LevelStorageAccess access, Dynamic<?> levelData, UpgradeProgress progress, int toVersion)
                throws FileFixException {
            int version = NbtUtils.getDataVersion(levelData);
            if (version < currentVersion()) {
                return realFileFixer("world of version " + version).fix(access, levelData, progress, toVersion);
            }
            return super.fix(access, levelData, progress, toVersion);
        }

        @Override
        public void applyFileFixers(UpgradeProgress progress, int from, int to, java.nio.file.Path folder)
                throws java.io.IOException {
            realFileFixer("files of version " + from).applyFileFixers(progress, from, to, folder);
        }
    }
}
