package org.teavm.backend.wasm.model;

import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Predicate;

/**
 * Sorts types into groups that look the same: same kind, same parent, same fields, where types they
 * refer to count as the same when they are in the same group themselves.
 *
 * <p>All types of a kind start in one group; a group is split while its members refer to different
 * groups. What is left is the largest set of groups that is consistent, recursive types included. Two types
 * a browser could take for the same one are always in the same group.</p>
 */
public final class TypeShapes {
    private static final int NUMBER = -10;
    private static final int SPECIAL = -100;

    private TypeShapes() {
    }

    private record Key(int[] parts) {
        @Override
        public int hashCode() {
            return Arrays.hashCode(parts);
        }

        @Override
        public boolean equals(Object other) {
            return other instanceof Key key && Arrays.equals(parts, key.parts);
        }
    }

    /**
     * The group of each type, numbered from 0 in the order of the first member.
     *
     * @param types all types of the module, in its order
     * @param apart types that stay alone in their group
     */
    public static int[] of(WasmModule module, List<WasmCompositeType> types, Predicate<WasmCompositeType> apart) {
        int size = types.size();
        // Everything but the referenced groups is written once; the places of the references are kept.
        int[][] parts = new int[size][];
        int[][] references = new int[size][];
        for (int i = 0; i < size; i++) {
            WasmCompositeType type = types.get(i);
            if (apart.test(type)) {
                parts[i] = new int[] {-1, i};
                references[i] = new int[0];
                continue;
            }
            Encoder encoder = new Encoder(module);
            type.acceptVisitor(encoder);
            parts[i] = Arrays.copyOf(encoder.parts, encoder.size);
            references[i] = Arrays.copyOf(encoder.references, encoder.referenceCount);
        }
        int[] groups = new int[size];
        int count = 1;
        while (true) {
            Map<Key, Integer> seen = new HashMap<>(size * 2);
            int[] next = new int[size];
            for (int i = 0; i < size; i++) {
                int[] key = parts[i];
                if (references[i].length > 0) {
                    key = key.clone();
                    for (int place : references[i]) {
                        key[place] = groups[key[place]];
                    }
                }
                Integer group = seen.putIfAbsent(new Key(key), seen.size());
                next[i] = group != null ? group : seen.size() - 1;
            }
            groups = next;
            if (seen.size() == count) {
                return groups;
            }
            count = seen.size();
        }
    }

    private static final class Encoder implements WasmCompositeTypeVisitor {
        private final WasmModule module;
        private int[] parts = new int[16];
        private int size;
        private int[] references = new int[16];
        private int referenceCount;

        Encoder(WasmModule module) {
            this.module = module;
        }

        private void add(int part) {
            if (size == parts.length) {
                parts = Arrays.copyOf(parts, size * 2);
            }
            parts[size++] = part;
        }

        private void add(WasmCompositeType type) {
            if (referenceCount == references.length) {
                references = Arrays.copyOf(references, referenceCount * 2);
            }
            references[referenceCount++] = size;
            add(module.types.indexInCollection(type));
        }

        private void add(WasmType type) {
            if (type instanceof WasmType.Number number) {
                add(NUMBER - number.number.ordinal());
            } else if (type instanceof WasmType.SpecialReference special) {
                add(SPECIAL - 2 * special.kind.ordinal() - (special.isNullable() ? 1 : 0));
            } else if (type instanceof WasmType.CompositeReference reference) {
                add(reference.isNullable() ? -2 : -3);
                add(reference.composite);
            } else {
                throw new IllegalArgumentException("Unknown type " + type);
            }
        }

        private void add(WasmStorageType type, boolean immutable) {
            add(immutable ? -4 : -5);
            if (type instanceof WasmStorageType.Packed packed) {
                add(-6 - packed.type.ordinal());
            } else {
                add(type.asUnpackedType());
            }
        }

        @Override
        public void visit(WasmStructure type) {
            add(type.isNominal() ? 1 : 0);
            if (type.getSupertype() != null) {
                add(type.getSupertype());
            } else {
                add(-1);
            }
            for (WasmField field : type.getFields()) {
                add(field.getType(), field.isImmutable());
            }
        }

        @Override
        public void visit(WasmArray type) {
            add(2);
            add(type.getElementType(), type.isImmutable());
        }

        @Override
        public void visit(WasmFunctionType type) {
            add(type.isFinal() ? 3 : 4);
            add(type.getSupertypes().size());
            type.getSupertypes().forEach(this::add);
            add(type.getParameterTypes().size());
            type.getParameterTypes().forEach(this::add);
            type.getReturnTypes().forEach(this::add);
        }
    }
}
