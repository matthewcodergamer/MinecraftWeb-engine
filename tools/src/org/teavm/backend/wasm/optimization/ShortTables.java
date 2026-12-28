package org.teavm.backend.wasm.optimization;

import java.util.ArrayList;
import java.util.BitSet;
import java.util.HashMap;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.teavm.backend.wasm.model.WasmCompositeType;
import org.teavm.backend.wasm.model.WasmField;
import org.teavm.backend.wasm.model.WasmFunction;
import org.teavm.backend.wasm.model.WasmFunctionType;
import org.teavm.backend.wasm.model.WasmGlobal;
import org.teavm.backend.wasm.model.WasmLocal;
import org.teavm.backend.wasm.model.WasmModule;
import org.teavm.backend.wasm.model.WasmStructure;
import org.teavm.backend.wasm.model.WasmType;
import org.teavm.backend.wasm.model.instruction.WasmBlock;
import org.teavm.backend.wasm.model.instruction.WasmCast;
import org.teavm.backend.wasm.model.instruction.WasmCastBranch;
import org.teavm.backend.wasm.model.instruction.WasmDefaultInstructionVisitor;
import org.teavm.backend.wasm.model.instruction.WasmGetGlobal;
import org.teavm.backend.wasm.model.instruction.WasmInstruction;
import org.teavm.backend.wasm.model.instruction.WasmNullConstant;
import org.teavm.backend.wasm.model.instruction.WasmStructGet;
import org.teavm.backend.wasm.model.instruction.WasmStructNew;
import org.teavm.backend.wasm.model.instruction.WasmStructNewDefault;
import org.teavm.backend.wasm.model.instruction.WasmStructSet;
import org.teavm.backend.wasm.model.instruction.WasmTest;

/**
 * Makes the method table of a class end after the last method the class has.
 *
 * <p>TeaVM joins interfaces that share implementors into one table layout. In this game that puts the
 * methods of hundreds of interfaces into one table of 397 entries, and every lambda gets a whole table
 * with five of them filled. In Safari an empty entry takes eight bytes: 36 MB in a world.</p>
 *
 * <p>The entries of a layout are put in an order where the tables fill the front, and a layout gets a
 * few shorter ones it extends. A table is made with the shortest layout that holds its entries, and a
 * call asks for the shortest one that holds the method it calls: a class that has the method has a
 * table that reaches this far.</p>
 */
public final class ShortTables {
    /** Shorter layouts per layout; engines allow 63 levels of types in all. */
    private static final int MOST_PARTS = 6;
    private static final int MOST_LEVELS = 60;
    /** Fewer entries saved than this are not worth another type. */
    private static final int LEAST_SAVED = 500;

    private final WasmModule module;
    private final Map<WasmGlobal, Table> tables = new LinkedHashMap<>();
    /** The layouts of tables, parents first. */
    private final List<WasmStructure> layouts = new ArrayList<>();
    private final Set<WasmStructure> family = new HashSet<>();
    /** Layouts used in a way this step does not know: their tables stay at least that long. */
    private final Set<WasmStructure> pinned = new HashSet<>();
    /** For a layout whose entries moved, or a parent's did: the new place of each entry. */
    private final Map<WasmStructure, int[]> places = new IdentityHashMap<>();
    private final Map<WasmStructure, Integer> parentSizes = new IdentityHashMap<>();
    private boolean unknown;

    private static final class Table {
        final WasmGlobal global;
        final WasmStructNewDefault create;
        final WasmStructure layout;
        final BitSet filled = new BitSet();

        Table(WasmGlobal global, WasmStructNewDefault create) {
            this.global = global;
            this.create = create;
            this.layout = create.getType();
        }
    }

    private ShortTables(WasmModule module) {
        this.module = module;
    }

    public static void apply(WasmModule module) {
        new ShortTables(module).run();
    }

    private void run() {
        for (WasmGlobal global : module.globals) {
            WasmInstruction first = global.getInitialValue().getFirst();
            if (global.isImmutable() && global.getImportName() == null && global.getExportName() == null
                    && first instanceof WasmStructNewDefault && first.getNext() == null
                    && global.getName().endsWith("@vt")) {
                tables.put(global, new Table(global, (WasmStructNewDefault) first));
            }
        }
        findLayouts();
        for (WasmFunction function : module.functions) {
            function.getBody().forEach(i -> i.acceptVisitor(new Look(function == module.getStartFunction())));
            for (WasmLocal local : function.getLocalVariables()) {
                pin(local.getType());
            }
        }
        for (WasmGlobal global : module.globals) {
            if (!tables.containsKey(global)) {
                global.getInitialValue().forEach(i -> i.acceptVisitor(new Look(false)));
                pin(global.getType());
            }
        }
        for (WasmCompositeType type : module.types) {
            if (type instanceof WasmStructure) {
                ((WasmStructure) type).getFields().forEach(f -> pin(f.getUnpackedType()));
            } else if (type instanceof WasmFunctionType) {
                ((WasmFunctionType) type).getParameterTypes().forEach(this::pin);
                ((WasmFunctionType) type).getReturnTypes().forEach(this::pin);
            }
        }
        if (unknown || tables.isEmpty()) {
            System.out.println("SHORT_TABLES " + tables.size() + " tables: left as they are");
            return;
        }

        Map<WasmStructure, List<Table>> byLayout = new HashMap<>();
        for (Table table : tables.values()) {
            byLayout.computeIfAbsent(table.layout, k -> new ArrayList<>()).add(table);
        }
        int parts = 0;
        for (WasmStructure layout : layouts) {
            parts += arrange(layout, byLayout.getOrDefault(layout, List.of()));
        }
        for (WasmFunction function : module.functions) {
            function.getBody().forEach(i -> i.acceptVisitor(new Rewrite()));
        }
        long before = 0;
        long after = 0;
        for (Table table : tables.values()) {
            int[] place = places.get(table.layout);
            int last = table.filled.stream().map(i -> place[i]).max().orElse(0);
            WasmStructure layout = shortest(table.layout, last, true);
            before += table.layout.getFields().size();
            after += layout.getFields().size();
            table.create.setType(layout);
            table.global.setType(layout.getNonNullReference());
        }
        int levels = 0;
        for (WasmStructure layout : layouts) {
            int level = 0;
            for (WasmStructure s = layout; s != null; s = s.getSupertype()) {
                level++;
            }
            levels = Math.max(levels, level);
        }
        if (levels > MOST_LEVELS) {
            throw new IllegalStateException("Method table types are nested too deeply: " + levels);
        }
        System.out.println("SHORT_TABLES " + tables.size() + " tables: " + before + " entries -> " + after + ", "
                + parts + " shorter layouts added to " + layouts.size() + ", " + pinned.size() + " used otherwise, "
                + levels + " levels");
    }

    private void findLayouts() {
        Set<WasmStructure> roots = new HashSet<>();
        for (Table table : tables.values()) {
            roots.add(root(table.layout));
        }
        for (WasmCompositeType type : module.types) {
            if (type instanceof WasmStructure && roots.contains(root((WasmStructure) type))) {
                addLayout((WasmStructure) type);
            }
        }
    }

    private void addLayout(WasmStructure layout) {
        if (!family.add(layout)) {
            return;
        }
        if (layout.getSupertype() != null) {
            addLayout(layout.getSupertype());
            parentSizes.put(layout, layout.getSupertype().getFields().size());
        } else {
            parentSizes.put(layout, layout.getFields().size());
        }
        layouts.add(layout);
    }

    private static WasmStructure root(WasmStructure structure) {
        while (structure.getSupertype() != null) {
            structure = structure.getSupertype();
        }
        return structure;
    }

    private void pin(WasmType type) {
        if (type instanceof WasmType.CompositeReference
                && family.contains(((WasmType.CompositeReference) type).composite)) {
            pinned.add((WasmStructure) ((WasmType.CompositeReference) type).composite);
        }
    }

    /** Orders the layout's own entries and puts shorter layouts between it and its parent. */
    private int arrange(WasmStructure layout, List<Table> users) {
        int size = layout.getFields().size();
        int inherited = parentSizes.get(layout);
        int[] place = new int[size];
        for (int i = 0; i < size; i++) {
            place[i] = i;
        }
        places.put(layout, place);
        WasmStructure parent = layout.getSupertype();
        if (parent != null) {
            System.arraycopy(places.get(parent), 0, place, 0, inherited);
        }

        Map<BitSet, Integer> kinds = new LinkedHashMap<>();
        for (Table table : users) {
            BitSet own = table.filled.get(inherited, size);
            if (!own.isEmpty()) {
                kinds.merge(own, 1, Integer::sum);
            }
        }
        // First what finishes the most tables per entry.
        Map<BitSet, Integer> left = new LinkedHashMap<>(kinds);
        BitSet placed = new BitSet();
        int next = inherited;
        while (!left.isEmpty()) {
            BitSet best = null;
            double most = 0;
            for (Map.Entry<BitSet, Integer> kind : left.entrySet()) {
                double worth = (double) kind.getValue() / kind.getKey().cardinality();
                if (worth > most) {
                    most = worth;
                    best = kind.getKey();
                }
            }
            for (int i = best.nextSetBit(0); i >= 0; i = best.nextSetBit(i + 1)) {
                place[inherited + i] = next++;
            }
            placed.or(best);
            Map<BitSet, Integer> rest = new LinkedHashMap<>();
            for (Map.Entry<BitSet, Integer> kind : left.entrySet()) {
                BitSet missing = (BitSet) kind.getKey().clone();
                missing.andNot(placed);
                if (!missing.isEmpty()) {
                    rest.merge(missing, kind.getValue(), Integer::sum);
                }
            }
            left = rest;
        }
        for (int i = placed.nextClearBit(0); i < size - inherited; i = placed.nextClearBit(i + 1)) {
            place[inherited + i] = next++;
        }
        List<WasmField> fields = new ArrayList<>(layout.getFields());
        WasmField[] moved = new WasmField[size];
        for (int i = 0; i < size; i++) {
            moved[place[i]] = fields.get(i);
        }
        layout.getFields().clear();
        layout.getFields().addAll(List.of(moved));
        if (pinned.contains(layout)) {
            return 0;
        }

        // How many tables end after each entry, then the ends that save the most.
        int[] ends = new int[size + 1];
        for (Map.Entry<BitSet, Integer> kind : kinds.entrySet()) {
            int end = kind.getKey().stream().map(i -> place[inherited + i] + 1).max().getAsInt();
            ends[end] += kind.getValue();
        }
        int added = 0;
        for (int end : cuts(ends, inherited, size)) {
            WasmStructure part = new WasmStructure(layout.getName() + "~" + end);
            part.setNominal(layout.isNominal());
            for (int i = 0; i < end; i++) {
                WasmField copy = new WasmField(moved[i].getType(), moved[i].getName());
                copy.setImmutable(moved[i].isImmutable());
                part.getFields().add(copy);
            }
            part.setSupertype(parent);
            layout.setSupertype(part);
            parent = part;
            module.types.add(part);
            added++;
        }
        return added;
    }

    private static List<Integer> cuts(int[] ends, int inherited, int size) {
        List<Integer> cuts = new ArrayList<>();
        while (cuts.size() < MOST_PARTS) {
            long most = LEAST_SAVED - 1;
            int best = -1;
            for (int cut = inherited + 1; cut < size; cut++) {
                // Tables that end at or before this cut and after the one below go from the one above to it.
                int above = size;
                int below = inherited;
                for (int other : cuts) {
                    if (other >= cut) {
                        above = Math.min(above, other);
                    } else {
                        below = Math.max(below, other);
                    }
                }
                long count = 0;
                for (int end = below + 1; end <= cut; end++) {
                    count += ends[end];
                }
                long saved = count * (above - cut);
                if (saved > most) {
                    most = saved;
                    best = cut;
                }
            }
            if (best < 0) {
                break;
            }
            cuts.add(best);
        }
        cuts.sort(null);
        return cuts;
    }

    /** The shortest layout the given one extends that has an entry at this place. */
    private WasmStructure shortest(WasmStructure layout, int place, boolean stopAtPinned) {
        while (layout.getSupertype() != null && layout.getSupertype().getFields().size() > place
                && !(stopAtPinned && pinned.contains(layout))) {
            layout = layout.getSupertype();
        }
        return layout;
    }

    private final class Look extends WasmDefaultInstructionVisitor {
        private final boolean start;

        Look(boolean start) {
            this.start = start;
        }

        @Override
        public void visit(WasmStructSet instruction) {
            if (!family.contains(instruction.getType())) {
                return;
            }
            WasmInstruction value = instruction.getPrevious();
            WasmInstruction target = value != null ? value.getPrevious() : null;
            if (start && target instanceof WasmGetGlobal) {
                Table table = tables.get(((WasmGetGlobal) target).getGlobal());
                if (table != null) {
                    table.filled.set(instruction.getFieldIndex());
                    return;
                }
            }
            if (instruction.getType().getSupertype() != null) {
                unknown = true;
            }
        }

        @Override
        public void visit(WasmStructGet instruction) {
            if (family.contains(instruction.getType()) && instruction.getType().getSupertype() != null
                    && !isCastTo(instruction.getPrevious(), instruction.getType())) {
                pinned.add(instruction.getType());
            }
        }

        @Override
        public void visit(WasmCast instruction) {
            WasmInstruction next = instruction.getNext();
            if (!(next instanceof WasmStructGet) || !isCastTo(instruction, ((WasmStructGet) next).getType())) {
                pin(instruction.getTargetType());
            }
        }

        @Override
        public void visit(WasmCastBranch instruction) {
            super.visit(instruction);
            pin(instruction.getSourceType());
            pin(instruction.getTargetType());
        }

        @Override
        public void visit(WasmTest instruction) {
            pin(instruction.getTestType());
        }

        @Override
        public void visit(WasmNullConstant instruction) {
            pin(instruction.getType());
        }

        @Override
        public void visit(WasmBlock instruction) {
            super.visit(instruction);
            if (instruction.getType() != null) {
                instruction.getType().getInputTypes().forEach(ShortTables.this::pin);
                instruction.getType().getOutputTypes().forEach(ShortTables.this::pin);
            }
        }

        @Override
        public void visit(WasmStructNew instruction) {
            unknown |= family.contains(instruction.getType());
        }

        @Override
        public void visit(WasmStructNewDefault instruction) {
            if (family.contains(instruction.getType())) {
                pinned.add(instruction.getType());
            }
        }
    }

    private static boolean isCastTo(WasmInstruction instruction, WasmStructure structure) {
        if (!(instruction instanceof WasmCast)) {
            return false;
        }
        WasmType.Reference target = ((WasmCast) instruction).getTargetType();
        return target instanceof WasmType.CompositeReference
                && ((WasmType.CompositeReference) target).composite == structure;
    }

    private final class Rewrite extends WasmDefaultInstructionVisitor {
        @Override
        public void visit(WasmStructSet instruction) {
            if (family.contains(instruction.getType())) {
                int place = places.get(instruction.getType())[instruction.getFieldIndex()];
                instruction.setType(shortest(instruction.getType(), place, false));
                instruction.setFieldIndex(place);
            }
        }

        @Override
        public void visit(WasmStructGet instruction) {
            WasmStructure layout = instruction.getType();
            if (!family.contains(layout)) {
                return;
            }
            int place = places.get(layout)[instruction.getFieldIndex()];
            if (isCastTo(instruction.getPrevious(), layout)) {
                WasmCast cast = (WasmCast) instruction.getPrevious();
                WasmStructure needed = shortest(layout, place, false);
                cast.setTargetType(cast.getTargetType().isNullable() ? needed.getReference()
                        : needed.getNonNullReference());
                instruction.setType(needed);
            }
            instruction.setFieldIndex(place);
        }
    }
}
