package net.minecraft.world.level.levelgen.structure.templatesystem;

import java.util.AbstractList;
import java.util.Arrays;
import java.util.List;
import java.util.RandomAccess;
import net.minecraft.core.BlockPos;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.world.level.block.state.BlockState;

/**
 * The blocks of a structure template, packed.
 *
 * <p>Vanilla keeps a StructureBlockInfo and a BlockPos for every block of every template it has loaded,
 * and never drops them: 267,000 blocks near a village, over 30 MB in Safari. Here a block is its
 * position in one int and its state as an index into the list of different states; the objects are made
 * when somebody reads the block. They are records without identity, so nobody can tell.</p>
 */
public final class PackedBlocks extends AbstractList<StructureTemplate.StructureBlockInfo> implements RandomAccess {
    private static final int BITS = 10;
    private static final int LIMIT = 1 << BITS;

    private final int[] positions;
    private final char[] states;
    private final BlockState[] palette;
    /** The blocks with data come last in vanilla's order; data[i] belongs to block firstData + i. */
    private final CompoundTag[] data;
    private final int firstData;

    private PackedBlocks(int[] positions, char[] states, BlockState[] palette, CompoundTag[] data, int firstData) {
        this.positions = positions;
        this.states = states;
        this.palette = palette;
        this.data = data;
        this.firstData = firstData;
    }

    /** The same blocks in the same order; a list that does not fit the format comes back as it is. */
    public static List<StructureTemplate.StructureBlockInfo> pack(List<StructureTemplate.StructureBlockInfo> blocks) {
        int count = blocks.size();
        int[] positions = new int[count];
        char[] states = new char[count];
        BlockState[] palette = new BlockState[16];
        int colors = 0;
        int last = 0;
        int firstData = count;
        for (int i = 0; i < count; i++) {
            StructureTemplate.StructureBlockInfo block = blocks.get(i);
            BlockPos pos = block.pos();
            int x = pos.getX();
            int y = pos.getY();
            int z = pos.getZ();
            if (((x | y | z) & -LIMIT) != 0) {
                return blocks;
            }
            positions[i] = x << 2 * BITS | y << BITS | z;
            BlockState state = block.state();
            if (last >= colors || palette[last] != state) {
                last = 0;
                while (last < colors && palette[last] != state) {
                    last++;
                }
                if (last == colors) {
                    if (colors > Character.MAX_VALUE) {
                        return blocks;
                    }
                    if (colors == palette.length) {
                        palette = Arrays.copyOf(palette, colors * 2);
                    }
                    palette[colors++] = state;
                }
            }
            states[i] = (char) last;
            if (block.nbt() != null && firstData == count) {
                firstData = i;
            }
        }
        CompoundTag[] data = new CompoundTag[count - firstData];
        for (int i = firstData; i < count; i++) {
            data[i - firstData] = blocks.get(i).nbt();
        }
        return new PackedBlocks(positions, states, Arrays.copyOf(palette, colors), data, firstData);
    }

    @Override
    public StructureTemplate.StructureBlockInfo get(int index) {
        int pos = positions[index];
        return new StructureTemplate.StructureBlockInfo(
                new BlockPos(pos >>> 2 * BITS, pos >>> BITS & LIMIT - 1, pos & LIMIT - 1),
                palette[states[index]], index >= firstData ? data[index - firstData] : null);
    }

    @Override
    public int size() {
        return positions.length;
    }
}
