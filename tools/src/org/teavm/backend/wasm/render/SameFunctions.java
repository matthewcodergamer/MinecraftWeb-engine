package org.teavm.backend.wasm.render;

import java.math.BigInteger;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayDeque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.Map;
import java.util.Set;
import java.util.function.UnaryOperator;
import org.teavm.backend.wasm.model.WasmFunction;
import org.teavm.backend.wasm.model.WasmModule;
import org.teavm.backend.wasm.model.instruction.WasmCall;
import org.teavm.backend.wasm.model.instruction.WasmDefaultInstructionVisitor;
import org.teavm.backend.wasm.model.instruction.WasmFunctionReference;

/**
 * Keeps one copy of functions that are the same, and drops functions nothing refers to.
 *
 * <p>TeaVM writes a new function for every entry of every method table whose method belongs to
 * another class, although most of them repeat one that exists. In this game that is more than
 * 50,000 functions, and a browser spends memory on every function, called or not: Safari needed
 * over 600 MB for the module alone, which an iPhone cannot spare.</p>
 *
 * <p>Two functions are the same when type, locals and code are equal byte for byte. Their calls are
 * redirected to the first one, which can make their callers equal too, so this repeats until
 * nothing changes. A function that has a name outside (import, export, start) stays as it is.</p>
 */
public final class SameFunctions {
    private SameFunctions() {
    }

    public static void merge(WasmModule module) {
        int before = module.functions.size();
        int unused = dropUnused(module);
        int same = 0;
        int rounds = 0;
        while (true) {
            Map<WasmFunction, WasmFunction> first = findSame(module);
            if (first.isEmpty()) {
                break;
            }
            redirect(module, f -> first.getOrDefault(f, f));
            for (Map.Entry<WasmFunction, WasmFunction> e : first.entrySet()) {
                if (e.getKey().isReferenced()) {
                    e.getValue().setReferenced(true);
                }
            }
            module.functions.removeIf(first::containsKey);
            same += first.size();
            rounds++;
        }
        System.out.println("SAME_FUNCTIONS " + before + " -> " + module.functions.size() + ": " + same
                + " repeated in " + rounds + " rounds, " + unused + " unused");
    }

    private static boolean known(WasmModule module, WasmFunction function) {
        return function.getImportName() != null || function.getExportName() != null
                || module.getStartFunction() == function;
    }

    private static Map<WasmFunction, WasmFunction> findSame(WasmModule module) {
        Map<BigInteger, WasmFunction> seen = new HashMap<>();
        Map<WasmFunction, WasmFunction> first = new IdentityHashMap<>();
        for (WasmFunction function : module.functions) {
            if (function.getImportName() != null) {
                continue;
            }
            WasmFunction other = seen.putIfAbsent(contents(module, function), function);
            if (other != null && !known(module, function)) {
                first.put(function, other);
            }
        }
        return first;
    }

    /** SHA-256 of everything the module says about a function, except its name. */
    private static BigInteger contents(WasmModule module, WasmFunction function) {
        WasmBinaryWriter code = new WasmBinaryWriter();
        code.writeLEB(module.types.indexOf(function.getType()));
        int parameters = function.getType().getParameterTypes().size();
        for (int i = parameters; i < function.getLocalVariables().size(); i++) {
            code.writeType(function.getLocalVariables().get(i).getType(), module);
        }
        code.writeByte(0);
        new WasmBinaryRenderingVisitor(code, module, null, null, 0).render(function.getBody());
        try {
            return new BigInteger(1, MessageDigest.getInstance("SHA-256").digest(code.getData()));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    /** Visits every place that names a function and stores what {@code change} returns for it. */
    private static final class References extends WasmDefaultInstructionVisitor {
        private final UnaryOperator<WasmFunction> change;

        References(UnaryOperator<WasmFunction> change) {
            this.change = change;
        }

        @Override
        public void visit(WasmCall instruction) {
            instruction.setFunction(change.apply(instruction.getFunction()));
        }

        @Override
        public void visit(WasmFunctionReference instruction) {
            instruction.setFunction(change.apply(instruction.getFunction()));
        }
    }

    private static void redirect(WasmModule module, UnaryOperator<WasmFunction> change) {
        References references = new References(change);
        for (WasmFunction function : module.functions) {
            function.getBody().forEach(i -> i.acceptVisitor(references));
        }
        module.globals.iterator().forEachRemaining(g -> g.getInitialValue().forEach(i -> i.acceptVisitor(references)));
        module.getFunctionTable().replaceAll(change);
    }

    private static int dropUnused(WasmModule module) {
        Set<WasmFunction> used = new HashSet<>();
        ArrayDeque<WasmFunction> queue = new ArrayDeque<>();
        References mark = new References(f -> {
            if (used.add(f)) {
                queue.add(f);
            }
            return f;
        });
        for (WasmFunction function : module.functions) {
            if (known(module, function)) {
                mark.change.apply(function);
            }
        }
        module.getFunctionTable().forEach(mark.change::apply);
        module.globals.iterator().forEachRemaining(g -> g.getInitialValue().forEach(i -> i.acceptVisitor(mark)));
        while (!queue.isEmpty()) {
            queue.poll().getBody().forEach(i -> i.acceptVisitor(mark));
        }
        int before = module.functions.size();
        module.functions.removeIf(f -> !used.contains(f));
        return before - module.functions.size();
    }
}
