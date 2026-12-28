package org.teavm.backend.wasm.optimization;

import java.util.ArrayList;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.Collections;
import org.teavm.backend.wasm.model.TypeShapes;
import org.teavm.backend.wasm.model.WasmCompositeType;
import org.teavm.backend.wasm.model.WasmModule;
import org.teavm.backend.wasm.model.WasmStructure;
import org.teavm.backend.wasm.model.WasmType;
import org.teavm.backend.wasm.model.instruction.WasmCast;
import org.teavm.backend.wasm.model.instruction.WasmCastBranch;
import org.teavm.backend.wasm.model.instruction.WasmDefaultInstructionVisitor;
import org.teavm.backend.wasm.model.instruction.WasmInstruction;
import org.teavm.backend.wasm.model.instruction.WasmStructGet;
import org.teavm.backend.wasm.model.instruction.WasmTest;

/**
 * Describes classes that look the same to the browser once.
 *
 * <p>TeaVM gives every class its own structure type, also the 24,000 classes made for lambdas in this
 * game. Safari keeps a table of about 4 KB for each type with the types it refers to: 150 MB before the
 * game has made one object. A type of its own is only needed where the program asks "is this object a
 * Foo?" (instanceof, catch). For about 1,100 classes it does; the others share one type per shape.
 * What an object is at run time is decided by its method table, not by this type.</p>
 *
 * <p>The values a lambda captured are stored as plain objects and cast back when the lambda reads them, so that
 * lambdas differ only in how many values they hold.</p>
 *
 * <p>The first field of every object, its method table, has a type that leads to the class descriptions and from
 * there to a hundred more types, all of them in every one of those tables. As a plain "struct" it leads nowhere.
 * A call casts the table to the one of its class anyway, so only the few other readers get a cast.</p>
 */
public final class SameTypes {
    private SameTypes() {
    }

    public static void share(WasmModule module) {
        List<WasmCompositeType> types = new ArrayList<>();
        module.types.forEach(types::add);
        Set<WasmCompositeType> tested = tested(module);
        WasmStructure object = null;
        for (WasmCompositeType type : types) {
            if (type instanceof WasmStructure structure && "java.lang.Object".equals(type.getName())) {
                object = structure;
            }
        }
        int captured = object != null ? storeCapturedAsObjects(module, types, object) : 0;
        int casts = object != null ? storeTableAsStruct(module, types, object) : 0;
        int[] groups = TypeShapes.of(module, types, tested::contains);
        List<WasmCompositeType> first = new ArrayList<>();
        Map<WasmCompositeType, WasmCompositeType> same = new IdentityHashMap<>();
        int structures = 0;
        int sharedStructures = 0;
        for (int i = 0; i < groups.length; i++) {
            boolean structure = types.get(i) instanceof WasmStructure;
            structures += structure ? 1 : 0;
            if (groups[i] == first.size()) {
                first.add(types.get(i));
            } else {
                same.put(types.get(i), first.get(groups[i]));
                sharedStructures += structure ? 1 : 0;
            }
        }
        module.types.alias(same);
        System.out.println("SAME_TYPES " + types.size() + " -> " + module.types.size() + " types, structures "
                + structures + " -> " + (structures - sharedStructures) + ", " + tested.size() + " tested for, "
                + captured + " captured values stored as objects, " + casts + " casts of a method table added");
    }

    /** Types the program distinguishes at run time. A cast is no test: code that casts knows what it has. */
    private static Set<WasmCompositeType> tested(WasmModule module) {
        Set<WasmCompositeType> tested = Collections.newSetFromMap(new IdentityHashMap<>());
        visitCode(module, new WasmDefaultInstructionVisitor() {
            @Override
            public void visit(WasmTest instruction) {
                add(instruction.getTestType());
            }

            @Override
            public void visit(WasmCastBranch instruction) {
                super.visit(instruction);
                add(instruction.getTargetType());
            }

            private void add(WasmType.Reference type) {
                if (type instanceof WasmType.CompositeReference reference) {
                    tested.add(reference.composite);
                }
            }
        });
        return tested;
    }

    private static int storeCapturedAsObjects(WasmModule module, List<WasmCompositeType> types, WasmStructure object) {
        Map<WasmStructure, WasmType.Reference[]> stored = new IdentityHashMap<>();
        int count = 0;
        for (WasmCompositeType type : types) {
            if (!(type instanceof WasmStructure lambda) || lambda.getName() == null
                    || !lambda.getName().contains("$lambda$") || lambda.getSupertype() != object) {
                continue;
            }
            var fields = lambda.getFields();
            for (int i = object.getFields().size(); i < fields.size(); i++) {
                if (fields.get(i).getUnpackedType() instanceof WasmType.CompositeReference reference
                        && reference.isNullable() && reference.composite != object
                        && reference.composite instanceof WasmStructure structure && object.isSupertypeOf(structure)) {
                    stored.computeIfAbsent(lambda, k -> new WasmType.Reference[fields.size()])[i] = reference;
                    fields.get(i).setType(object.getReference().asStorage());
                    count++;
                }
            }
        }
        visitCode(module, new WasmDefaultInstructionVisitor() {
            @Override
            public void visit(WasmStructGet instruction) {
                var was = stored.get(instruction.getType());
                if (was != null && was[instruction.getFieldIndex()] != null) {
                    instruction.insertNext(WasmInstruction.withLocation(new WasmCast(was[instruction.getFieldIndex()]),
                            instruction.getLocation()));
                }
            }
        });
        return count;
    }

    private static int storeTableAsStruct(WasmModule module, List<WasmCompositeType> types, WasmStructure object) {
        if (object.getFields().isEmpty()
                || !(object.getFields().get(0).getUnpackedType() instanceof WasmType.CompositeReference table)
                || !(table.composite instanceof WasmStructure) || !table.isNullable()) {
            return 0;
        }
        for (WasmCompositeType type : types) {
            if (type instanceof WasmStructure structure && object.isSupertypeOf(structure)) {
                structure.getFields().get(0).setType(WasmType.STRUCT.asStorage());
            }
        }
        int[] casts = new int[1];
        visitCode(module, new WasmDefaultInstructionVisitor() {
            @Override
            public void visit(WasmStructGet instruction) {
                if (instruction.getFieldIndex() == 0 && object.isSupertypeOf(instruction.getType())
                        && !(instruction.getNext() instanceof WasmCast)) {
                    instruction.insertNext(WasmInstruction.withLocation(new WasmCast(table), instruction.getLocation()));
                    casts[0]++;
                }
            }
        });
        return casts[0];
    }

    private static void visitCode(WasmModule module, WasmDefaultInstructionVisitor visitor) {
        module.functions.forEach(f -> f.getBody().forEach(i -> i.acceptVisitor(visitor)));
        module.globals.forEach(g -> g.getInitialValue().forEach(i -> i.acceptVisitor(visitor)));
    }
}
