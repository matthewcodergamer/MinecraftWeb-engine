package org.teavm.backend.wasm.model;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * The objects a pausing method keeps its variables in (see CoroutineTransformation). Methods with
 * the same number of variables of each kind share one type: a browser spends memory on every type.
 */
public final class CoroutineFrames {
    /** Field 0 is the frame of the caller, field 1 the place in the method; the variables follow. */
    public static final int CALLER = 0;
    public static final int STATE = 1;
    private static final int FIRST = 2;

    private static final WasmType[] KINDS = { WasmType.INT32, WasmType.INT64, WasmType.FLOAT32, WasmType.FLOAT64,
            WasmType.ANY, WasmType.EXTERN, WasmType.FUNC, WasmType.EXN };

    private static WasmCollection<?> module;
    private static final Map<List<Integer>, WasmStructure> types = new HashMap<>();

    public final WasmStructure structure;
    /** The field of each variable. */
    public final int[] fields;
    /** The variables in the order of their fields. */
    public final List<WasmLocal> order = new ArrayList<>();

    private CoroutineFrames(WasmStructure structure, int[] fields) {
        this.structure = structure;
        this.fields = fields;
    }

    /** The frame for {@code variables} of a function whose type is {@code functionType}. */
    public static CoroutineFrames of(WasmFunctionType functionType, List<WasmLocal> variables) {
        WasmCollection<WasmCompositeType> all = collection(functionType);
        if (module != all) {
            module = all;
            types.clear();
        }
        List<Integer> count = new ArrayList<>();
        int[] fields = new int[variables.size()];
        List<WasmLocal> order = new ArrayList<>();
        for (WasmType kind : KINDS) {
            int n = 0;
            for (int i = 0; i < fields.length; i++) {
                if (kind(variables.get(i).getType()) == kind) {
                    fields[i] = FIRST + order.size();
                    order.add(variables.get(i));
                    n++;
                }
            }
            count.add(n);
        }
        if (order.size() != fields.length) {
            throw new IllegalStateException("a variable of an unknown kind: " + variables);
        }
        WasmStructure structure = types.computeIfAbsent(count, k -> {
            WasmStructure s = new WasmStructure("Frame" + k);
            s.getFields().add(new WasmField(WasmType.ANY, "caller"));
            s.getFields().add(new WasmField(WasmType.INT32, "state"));
            for (int i = 0; i < KINDS.length; i++) {
                for (int j = 0; j < k.get(i); j++) {
                    s.getFields().add(new WasmField(KINDS[i], "v" + i + "_" + j));
                }
            }
            for (WasmField field : s.getFields()) {
                field.setImmutable(true);
            }
            all.add(s);
            return s;
        });
        CoroutineFrames result = new CoroutineFrames(structure, fields);
        result.order.addAll(order);
        return result;
    }

    @SuppressWarnings("unchecked")
    private static WasmCollection<WasmCompositeType> collection(WasmFunctionType type) {
        if (type.collection == null) {
            throw new IllegalStateException("this function type is not part of the module yet");
        }
        return (WasmCollection<WasmCompositeType>) type.collection;
    }

    /** The type of the field a variable of {@code type} is kept in; a reference is cast back when it is read. */
    public static WasmType kind(WasmType type) {
        if (type instanceof WasmType.SpecialReference) {
            switch (((WasmType.SpecialReference) type).kind) {
                case EXTERN:
                    return WasmType.EXTERN;
                case FUNC:
                    return WasmType.FUNC;
                case EXN:
                    return WasmType.EXN;
                default:
                    return WasmType.ANY;
            }
        }
        if (type instanceof WasmType.CompositeReference) {
            return ((WasmType.CompositeReference) type).composite instanceof WasmFunctionType
                    ? WasmType.FUNC : WasmType.ANY;
        }
        return type;
    }
}
