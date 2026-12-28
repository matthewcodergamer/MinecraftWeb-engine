package net.minecraft.client.model.geom.builders;

import it.unimi.dsi.fastutil.objects.Object2ObjectArrayMap;
import java.util.AbstractList;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import net.minecraft.client.model.geom.ModelPart;
import net.minecraft.client.model.geom.PartPose;

/**
 * The boxes of a model part, built when the part is first drawn.
 *
 * <p>Vanilla builds the model of every kind of mob, with six polygons and 24 vertices per box, while
 * the game loads: 224,000 vertices, about 30 MB in Safari, of which a world shows a handful. The
 * definitions they are built from stay in memory anyway, so the list only remembers those until
 * something looks at a box. How many boxes there are is known without building them.</p>
 */
public final class LazyCubes extends AbstractList<ModelPart.Cube> {
    private final int width;
    private final int height;
    private final int size;
    private List<CubeDefinition> definitions;
    private ModelPart.Cube[] cubes;

    private LazyCubes(List<CubeDefinition> definitions, int width, int height) {
        this.definitions = definitions;
        this.size = definitions.size();
        this.width = width;
        this.height = height;
    }

    /** PartDefinition.bake: children first, then the boxes and the pose, as in vanilla. */
    public static ModelPart bake(PartDefinition part, int width, int height) {
        Object2ObjectArrayMap<String, ModelPart> children = new Object2ObjectArrayMap<>();
        for (Map.Entry<String, PartDefinition> child : part.getChildren()) {
            children.putIfAbsent(child.getKey(), child.getValue().bake(width, height));
        }
        List<CubeDefinition> definitions = cubes(part);
        ModelPart baked = new ModelPart(definitions.isEmpty() ? List.of() : new LazyCubes(definitions, width, height), children);
        baked.setInitialPose(partPose(part));
        baked.loadPose(partPose(part));
        return baked;
    }

    // Private fields of PartDefinition, see patches/rules.txt.
    private static native List<CubeDefinition> cubes(PartDefinition part);

    private static native PartPose partPose(PartDefinition part);

    private ModelPart.Cube[] built() {
        if (cubes == null) {
            ModelPart.Cube[] built = new ModelPart.Cube[size];
            for (int i = 0; i < size; i++) {
                built[i] = definitions.get(i).bake(width, height);
            }
            cubes = built;
            definitions = null;
        }
        return cubes;
    }

    @Override
    public ModelPart.Cube get(int index) {
        return built()[index];
    }

    @Override
    public int size() {
        return size;
    }

    @Override
    public Iterator<ModelPart.Cube> iterator() {
        ModelPart.Cube[] all = built();
        return new Iterator<>() {
            private int next;

            @Override
            public boolean hasNext() {
                return next < all.length;
            }

            @Override
            public ModelPart.Cube next() {
                if (next >= all.length) {
                    throw new java.util.NoSuchElementException();
                }
                return all[next++];
            }
        };
    }
}
