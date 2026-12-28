package org.teavm.backend.wasm.optimization;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.teavm.backend.wasm.model.WasmBlockType;
import org.teavm.backend.wasm.model.WasmCompositeType;
import org.teavm.backend.wasm.model.WasmField;
import org.teavm.backend.wasm.model.WasmFunction;
import org.teavm.backend.wasm.model.WasmFunctionType;
import org.teavm.backend.wasm.model.WasmGlobal;
import org.teavm.backend.wasm.model.WasmLocal;
import org.teavm.backend.wasm.model.WasmModule;
import org.teavm.backend.wasm.model.WasmStructure;
import org.teavm.backend.wasm.model.WasmType;
import org.teavm.backend.wasm.model.instruction.WasmCall;
import org.teavm.backend.wasm.model.instruction.WasmCast;
import org.teavm.backend.wasm.model.instruction.WasmConditional;
import org.teavm.backend.wasm.model.instruction.WasmDefaultInstructionVisitor;
import org.teavm.backend.wasm.model.instruction.WasmFunctionReference;
import org.teavm.backend.wasm.model.instruction.WasmGetGlobal;
import org.teavm.backend.wasm.model.instruction.WasmGetLocal;
import org.teavm.backend.wasm.model.instruction.WasmInstruction;
import org.teavm.backend.wasm.model.instruction.WasmInt32Constant;
import org.teavm.backend.wasm.model.instruction.WasmIntBinary;
import org.teavm.backend.wasm.model.instruction.WasmIntBinaryOperation;
import org.teavm.backend.wasm.model.instruction.WasmIntType;
import org.teavm.backend.wasm.model.instruction.WasmNullConstant;
import org.teavm.backend.wasm.model.instruction.WasmReturn;
import org.teavm.backend.wasm.model.instruction.WasmSetLocal;
import org.teavm.backend.wasm.model.instruction.WasmStructGet;
import org.teavm.backend.wasm.model.instruction.WasmStructSet;
import org.teavm.backend.wasm.model.instruction.WasmTeeLocal;

/**
 * Removes the small functions TeaVM writes for every class and every method table entry.
 *
 * <p>In this game they were 193,000 of 296,000 functions. Safari keeps about 330 bytes for a function
 * and as much again for a reference to it, called or not, and an iPhone has none to spare.</p>
 *
 * <ul>
 * <li>"Is this class a kind of that class" is a comparison of two numbers for every class whose
 * subclasses are numbered in one piece. All of them now share one function, and the end of the range
 * is stored with the class.</li>
 * <li>"Make an object by reflection" is only written for classes that reflection can make: those with
 * a public constructor without parameters and those with reflection data. For the others
 * {@code Class.newInstance} throws the same InstantiationException as before.</li>
 * <li>A table entry of another type than the method was a second function that casts "this" and calls
 * the method. When nothing else calls the method, the cast moves into it.</li>
 * </ul>
 */
public final class ClassHelpers {
    private ClassHelpers() {
    }

    /** Instructions of the start function that store {@code function} in the record of a class. */
    private record Stored(WasmGetGlobal owner, WasmFunctionReference reference, WasmStructSet set) {
        WasmGlobal cls() {
            return owner.getGlobal();
        }

        void delete() {
            owner.delete();
            reference.delete();
            set.delete();
        }
    }

    private static boolean helper(WasmFunction function, String kind) {
        String name = function.getName();
        int at = name == null ? -1 : name.lastIndexOf('@');
        return at >= 0 && name.startsWith(kind, at + 1);
    }

    public static void share(WasmModule module) {
        WasmFunction start = module.getStartFunction();
        WasmFunction fill = null;
        Set<WasmGlobal> reflected = new HashSet<>();
        for (WasmFunction function : module.functions) {
            if ("teavm@fillRegularClass".equals(function.getName())) {
                fill = function;
            } else if ("teavm@initReflection".equals(function.getName())) {
                var globals = new WasmDefaultInstructionVisitor() {
                    @Override
                    public void visit(WasmGetGlobal instruction) {
                        reflected.add(instruction.getGlobal());
                    }
                };
                function.getBody().forEach(i -> i.acceptVisitor(globals));
            }
        }
        if (start == null || fill == null || fill.getLocalVariables().size() != 3) {
            return;
        }
        var info = (WasmStructure) ((WasmType.CompositeReference) fill.getType().getParameterTypes().get(0)).composite;

        // Every call of fillRegularClass must be (class, number, flags), or nothing is changed.
        Map<WasmGlobal, WasmCall> filled = new HashMap<>();
        int[] calls = new int[1];
        WasmFunction target = fill;
        var count = new WasmDefaultInstructionVisitor() {
            @Override
            public void visit(WasmCall instruction) {
                if (instruction.getFunction() == target) {
                    calls[0]++;
                }
            }
        };
        module.functions.forEach(f -> f.getBody().forEach(i -> i.acceptVisitor(count)));
        List<Stored> checks = new ArrayList<>();
        List<Stored> makers = new ArrayList<>();
        Set<WasmGlobal> constructed = new HashSet<>();
        for (WasmInstruction i : start.getBody()) {
            if (i instanceof WasmCall call && call.getFunction() == fill
                    && call.getPrevious() instanceof WasmInt32Constant flags
                    && flags.getPrevious() instanceof WasmInt32Constant number
                    && number.getPrevious() instanceof WasmGetGlobal owner) {
                filled.put(owner.getGlobal(), call);
            } else if (i instanceof WasmStructSet set && set.getType() == info
                    && set.getPrevious() instanceof WasmFunctionReference reference
                    && reference.getPrevious() instanceof WasmGetGlobal owner) {
                var stored = new Stored(owner, reference, set);
                if (helper(reference.getFunction(), "isSupertypes")) {
                    checks.add(stored);
                } else if (helper(reference.getFunction(), "newInstance")) {
                    makers.add(stored);
                } else if (helper(reference.getFunction(), "initInstance")) {
                    constructed.add(stored.cls());
                }
            }
        }
        if (filled.size() != calls[0] || checks.isEmpty()) {
            System.out.println("CLASS_HELPERS not changed: " + calls[0] + " classes, " + filled.size() + " understood");
            return;
        }

        int tag = -1;
        for (Stored check : checks) {
            if (check.reference.getFunction().getBody().getFirst().getNext() instanceof WasmStructGet get) {
                tag = get.getFieldIndex();
                break;
            }
        }
        int end = info.getFields().size();
        info.getFields().add(new WasmField(WasmType.INT32, "tagEnd"));
        Map<WasmGlobal, Integer> ends = new HashMap<>();
        int shared = 0;
        for (Stored check : checks) {
            WasmCall call = filled.get(check.cls());
            if (call == null || tag < 0) {
                continue;
            }
            int number = ((WasmInt32Constant) call.getPrevious().getPrevious()).getValue();
            Integer last = rangeEnd(check.reference.getFunction(), number, tag);
            if (last != null) {
                ends.put(check.cls(), last);
                check.delete();
                shared++;
            }
        }
        int dropped = 0;
        for (Stored maker : makers) {
            if (filled.containsKey(maker.cls()) && !constructed.contains(maker.cls()) && !reflected.contains(maker.cls())) {
                maker.delete();
                dropped++;
            }
        }

        // The record of a class gets the shared functions first; what was not shared is stored after that.
        var parameters = new ArrayList<WasmType>(fill.getType().getParameterTypes());
        parameters.add(WasmType.INT32);
        var type = new WasmFunctionType(null, List.of(), List.copyOf(parameters));
        module.types.add(type);
        fill.setType(type);
        var last = new WasmLocal(WasmType.INT32, "tagEnd");
        fill.add(last);
        WasmLocal cls = fill.getLocalVariables().get(0);
        var body = fill.getBody().builder();
        body.getLocal(cls).getLocal(last).structSet(info, end);
        WasmStructSet anyCheck = checks.get(0).set;
        WasmFunction check = checkFunction(checks.get(0).reference.getFunction().getType(), info, tag, end);
        module.functions.add(check);
        body.getLocal(cls).funcRef(check).structSet(info, anyCheck.getFieldIndex());
        if (!makers.isEmpty()) {
            var none = new WasmFunction(makers.get(0).reference.getFunction().getType());
            none.setName("teavm@noInstance");
            none.setReferenced(true);
            none.getBody().add(new WasmNullConstant((WasmType.Reference) none.getType().getSingleReturnType()));
            module.functions.add(none);
            body.getLocal(cls).funcRef(none).structSet(info, makers.get(0).set.getFieldIndex());
        }
        filled.forEach((owner, call) -> call.insertPrevious(new WasmInt32Constant(ends.getOrDefault(owner,
                ((WasmInt32Constant) call.getPrevious().getPrevious()).getValue()))));
        System.out.println("CLASS_HELPERS " + filled.size() + " classes: " + shared + " of " + checks.size()
                + " class checks shared, " + dropped + " of " + makers.size() + " reflection makers dropped");
    }

    /** One past the last number that {@code check} accepts, if it accepts exactly the numbers from {@code first} on. */
    private static Integer rangeEnd(WasmFunction check, int first, int tag) {
        List<WasmInstruction> code = new ArrayList<>();
        check.getBody().forEach(code::add);
        if (code.size() == 1 && code.get(0) instanceof WasmInt32Constant never && never.getValue() == 0) {
            return first;
        }
        if (code.size() == 11 && code.get(0) instanceof WasmGetLocal subtype && subtype.getLocal().getIndex() == 0
                && code.get(1) instanceof WasmStructGet get && get.getFieldIndex() == tag
                && code.get(2) instanceof WasmTeeLocal number
                && code.get(3) instanceof WasmInt32Constant lower && lower.getValue() == first
                && code.get(4) instanceof WasmIntBinary less && less.getOperation() == WasmIntBinaryOperation.LT_SIGNED
                && code.get(5) instanceof WasmConditional below && returnsFalse(below)
                && code.get(6) instanceof WasmGetLocal again && again.getLocal() == number.getLocal()
                && code.get(7) instanceof WasmInt32Constant upper
                && code.get(8) instanceof WasmIntBinary more && more.getOperation() == WasmIntBinaryOperation.GE_SIGNED
                && code.get(9) instanceof WasmConditional above && returnsFalse(above)
                && code.get(10) instanceof WasmInt32Constant yes && yes.getValue() == 1) {
            return upper.getValue();
        }
        return null;
    }

    private static boolean returnsFalse(WasmConditional conditional) {
        return conditional.getElseBlock().isEmpty()
                && conditional.getThenBlock().getFirst() instanceof WasmInt32Constant no && no.getValue() == 0
                && no.getNext() instanceof WasmReturn done && done.getNext() == null;
    }

    /** {@code subtype.tag - supertype.tag < supertype.tagEnd - supertype.tag}, without sign. */
    private static WasmFunction checkFunction(WasmFunctionType type, WasmStructure info, int tag, int end) {
        var function = new WasmFunction(type);
        function.setName("teavm@isSupertypes");
        function.setReferenced(true);
        var subtype = new WasmLocal(type.getParameterTypes().get(0), "subtype");
        var supertype = new WasmLocal(type.getParameterTypes().get(1), "supertype");
        function.add(subtype);
        function.add(supertype);
        function.getBody().builder()
                .getLocal(subtype).structGet(info, tag).getLocal(supertype).structGet(info, tag)
                .intBinary(WasmIntType.INT32, WasmIntBinaryOperation.SUB)
                .getLocal(supertype).structGet(info, end).getLocal(supertype).structGet(info, tag)
                .intBinary(WasmIntType.INT32, WasmIntBinaryOperation.SUB)
                .intBinary(WasmIntType.INT32, WasmIntBinaryOperation.LT_UNSIGNED);
        return function;
    }

    /** Puts the cast of "this" into methods that only a table entry calls. */
    public static void joinCallers(WasmModule module) {
        Map<WasmFunction, Integer> calls = new IdentityHashMap<>();
        Set<WasmFunction> named = new HashSet<>(module.getFunctionTable());
        var uses = new WasmDefaultInstructionVisitor() {
            @Override
            public void visit(WasmCall instruction) {
                calls.merge(instruction.getFunction(), 1, Integer::sum);
            }

            @Override
            public void visit(WasmFunctionReference instruction) {
                named.add(instruction.getFunction());
            }
        };
        module.functions.forEach(f -> f.getBody().forEach(i -> i.acceptVisitor(uses)));
        module.globals.forEach(g -> g.getInitialValue().forEach(i -> i.acceptVisitor(uses)));

        Map<WasmFunction, WasmFunction> joined = new IdentityHashMap<>();
        int all = 0;
        for (WasmFunction caller : module.functions) {
            if (!helper(caller, "caller")) {
                continue;
            }
            all++;
            WasmFunction method = calledMethod(module, caller);
            if (method == null || calls.getOrDefault(method, 0) != 1 || named.contains(method)
                    || calls.containsKey(caller) || method.getImportName() != null || method.getExportName() != null
                    || caller.getExportName() != null || method == module.getStartFunction()) {
                continue;
            }
            join(caller, method);
            joined.put(caller, method);
        }
        var redirect = new WasmDefaultInstructionVisitor() {
            @Override
            public void visit(WasmFunctionReference instruction) {
                instruction.setFunction(joined.getOrDefault(instruction.getFunction(), instruction.getFunction()));
            }
        };
        module.functions.removeIf(joined::containsKey);
        module.functions.forEach(f -> f.getBody().forEach(i -> i.acceptVisitor(redirect)));
        module.globals.forEach(g -> g.getInitialValue().forEach(i -> i.acceptVisitor(redirect)));
        module.getFunctionTable().replaceAll(f -> joined.getOrDefault(f, f));
        System.out.println("CLASS_HELPERS " + joined.size() + " of " + all + " callers joined with their method");
    }

    private static WasmFunction calledMethod(WasmModule module, WasmFunction caller) {
        List<WasmInstruction> code = new ArrayList<>();
        caller.getBody().forEach(code::add);
        var parameters = caller.getType().getParameterTypes();
        if (code.size() != parameters.size() + 2 || !(code.get(1) instanceof WasmCast)
                || !(code.get(code.size() - 1) instanceof WasmCall call)) {
            return null;
        }
        for (int i = 0; i < parameters.size(); i++) {
            if (!(code.get(i == 0 ? 0 : i + 1) instanceof WasmGetLocal get) || get.getLocal().getIndex() != i) {
                return null;
            }
        }
        WasmFunction method = call.getFunction();
        var own = method.getType().getParameterTypes();
        if (own.size() != parameters.size() || !equal(module, own.subList(1, own.size()), parameters.subList(1, own.size()))
                || !equal(module, method.getType().getReturnTypes(), caller.getType().getReturnTypes())
                || method.getLocalVariables().size() < own.size()) {
            return null;
        }
        return method;
    }

    /** Whether the lists are the same types to the browser (see SameTypes). */
    private static boolean equal(WasmModule module, List<? extends WasmType> a, List<? extends WasmType> b) {
        if (a.size() != b.size()) {
            return false;
        }
        for (int i = 0; i < a.size(); i++) {
            if (a.get(i) != b.get(i) && !(a.get(i) instanceof WasmType.CompositeReference x
                    && b.get(i) instanceof WasmType.CompositeReference y && x.isNullable() == y.isNullable()
                    && module.types.canonical(x.composite) == module.types.canonical(y.composite))) {
                return false;
            }
        }
        return true;
    }

    private static void join(WasmFunction caller, WasmFunction method) {
        WasmLocal given = method.getLocalVariables().get(0);
        var self = new WasmLocal(given.getType(), given.getName());
        self.setJavaType(given.getJavaType());
        boolean[] used = new boolean[1];
        var locals = new WasmDefaultInstructionVisitor() {
            @Override
            public void visit(WasmGetLocal instruction) {
                if (instruction.getLocal() == given) {
                    instruction.setLocal(self);
                    used[0] = true;
                }
            }

            @Override
            public void visit(WasmSetLocal instruction) {
                if (instruction.getLocal() == given) {
                    instruction.setLocal(self);
                    used[0] = true;
                }
            }

            @Override
            public void visit(WasmTeeLocal instruction) {
                if (instruction.getLocal() == given) {
                    instruction.setLocal(self);
                    used[0] = true;
                }
            }
        };
        method.getBody().forEach(i -> i.acceptVisitor(locals));
        method.setType(caller.getType());
        method.setReferenced(true);
        given.setType(caller.getType().getParameterTypes().get(0));
        if (used[0]) {
            method.add(self);
            var cast = caller.getBody().getFirst().getNext();
            cast.delete();
            method.getBody().addFirst(new WasmSetLocal(self));
            method.getBody().addFirst(cast);
            method.getBody().addFirst(new WasmGetLocal(given));
        }
    }

    /** Drops function types nothing uses any more; {@code usages} counts what the instructions use. */
    public static void dropUnusedTypes(WasmModule module, WasmUsageCounter usages) {
        Set<WasmCompositeType> used = new HashSet<>();
        var visitor = new WasmDefaultInstructionVisitor() {
            @Override
            public void visit(WasmNullConstant instruction) {
                use(used, instruction.getType());
            }

            @Override
            public void visit(WasmConditional instruction) {
                super.visit(instruction);
                if (instruction.getType() instanceof WasmBlockType.Function type) {
                    used.add(type.ref);
                } else if (instruction.getType() instanceof WasmBlockType.Value type) {
                    use(used, type.type);
                }
            }
        };
        for (WasmFunction function : module.functions) {
            function.getLocalVariables().forEach(l -> use(used, l.getType()));
            function.getBody().forEach(i -> i.acceptVisitor(visitor));
        }
        module.globals.forEach(g -> g.getInitialValue().forEach(i -> i.acceptVisitor(visitor)));
        module.tags.forEach(t -> used.add(t.getType()));
        Set<WasmCompositeType> named = new HashSet<>(used);
        used.clear();
        named.forEach(t -> used.add(module.types.canonical(t)));
        module.types.forEach(t -> {
            if (t instanceof WasmFunctionType type) {
                type.getSupertypes().forEach(t2 -> used.add(module.types.canonical(t2)));
            }
        });
        int before = module.types.size();
        module.types.removeIf(t -> t instanceof WasmFunctionType && usages.usages(t) == 0 && !used.contains(t));
        System.out.println("CLASS_HELPERS types " + before + " -> " + module.types.size());
    }

    private static void use(Set<WasmCompositeType> used, WasmType type) {
        if (type instanceof WasmType.CompositeReference reference) {
            used.add(reference.composite);
        }
    }
}
