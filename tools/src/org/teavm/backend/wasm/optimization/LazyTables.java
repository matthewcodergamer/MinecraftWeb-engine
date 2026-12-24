package org.teavm.backend.wasm.optimization;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.teavm.backend.wasm.model.WasmFunction;
import org.teavm.backend.wasm.model.WasmGlobal;
import org.teavm.backend.wasm.model.WasmLocal;
import org.teavm.backend.wasm.model.WasmModule;
import org.teavm.backend.wasm.model.WasmStructure;
import org.teavm.backend.wasm.model.WasmType;
import org.teavm.backend.wasm.model.instruction.WasmCall;
import org.teavm.backend.wasm.model.instruction.WasmDefaultInstructionVisitor;
import org.teavm.backend.wasm.model.instruction.WasmFunctionReference;
import org.teavm.backend.wasm.model.instruction.WasmGetGlobal;
import org.teavm.backend.wasm.model.instruction.WasmGetLocal;
import org.teavm.backend.wasm.model.instruction.WasmInstruction;
import org.teavm.backend.wasm.model.instruction.WasmInstructionList;
import org.teavm.backend.wasm.model.instruction.WasmNullConstant;
import org.teavm.backend.wasm.model.instruction.WasmSetGlobal;
import org.teavm.backend.wasm.model.instruction.WasmSetLocal;
import org.teavm.backend.wasm.model.instruction.WasmStructNewDefault;
import org.teavm.backend.wasm.model.instruction.WasmStructSet;
import org.teavm.backend.wasm.model.instruction.WasmTeeLocal;

/**
 * Builds the method table of a class when its first object is made, not when the game starts.
 *
 * <p>TeaVM fills the tables of all classes in the start function. This game has more than 20,000
 * classes and uses a part of them, but every table entry is a function reference, and Safari makes
 * three objects for each function that is referred to. With the tables themselves that came to well
 * over 100 MB before the first line of Java ran.</p>
 *
 * <p>A place that makes objects first looks if the table exists. Classes with many such places are
 * used in any case and keep the table TeaVM gave them, and so do classes whose table is used in
 * any other way. Tables of classes that never get an object are dropped.</p>
 */
public final class LazyTables {
    private final WasmModule module;
    private static final int MOST_PLACES = 12;
    private final Map<WasmGlobal, Table> tables = new LinkedHashMap<>();

    private static final class Table {
        final WasmGlobal global;
        final WasmStructure structure;
        /** The instructions of the start function that fill this table. */
        final List<WasmInstruction[]> fill = new ArrayList<>();
        /** Where objects are made: the struct.new_default before the table is put in. */
        final List<WasmInstruction> make = new ArrayList<>();
        int uses;
        int known;

        Table(WasmGlobal global, WasmStructure structure) {
            this.global = global;
            this.structure = structure;
        }
    }

    private LazyTables(WasmModule module) {
        this.module = module;
    }

    public static void apply(WasmModule module) {
        new LazyTables(module).run();
    }

    private void run() {
        for (WasmGlobal global : module.globals) {
            WasmInstruction first = global.getInitialValue().getFirst();
            if (global.isImmutable() && global.getImportName() == null && global.getExportName() == null
                    && first instanceof WasmStructNewDefault && first.getNext() == null
                    && global.getName().endsWith("@vt")) {
                tables.put(global, new Table(global, ((WasmStructNewDefault) first).getType()));
            }
        }
        for (WasmFunction function : module.functions) {
            boolean start = function == module.getStartFunction();
            function.getBody().forEach(i -> i.acceptVisitor(new Uses(start)));
        }
        for (WasmGlobal global : module.globals) {
            global.getInitialValue().forEach(i -> i.acceptVisitor(new Uses(false)));
        }
        int lazy = 0;
        int dead = 0;
        int places = 0;
        int entries = 0;
        int all = 0;
        for (Table table : tables.values()) {
            all += table.fill.size();
            if (table.known != table.uses || table.make.size() > MOST_PLACES) {
                continue;
            }
            entries += table.fill.size();
            if (table.make.isEmpty()) {
                table.fill.forEach(part -> List.of(part).forEach(WasmInstruction::delete));
                dead++;
                continue;
            }
            build(table);
            lazy++;
            places += table.make.size();
        }
        module.globals.removeIf(g -> tables.containsKey(g) && tables.get(g).known == tables.get(g).uses
                && tables.get(g).make.isEmpty());
        System.out.println("LAZY_TABLES " + tables.size() + " classes: " + lazy + " tables built on first use, "
                + dead + " never needed, " + entries + " of " + all + " entries, " + places + " places make objects");
    }

    private final class Uses extends WasmDefaultInstructionVisitor {
        private final boolean start;

        Uses(boolean start) {
            this.start = start;
        }

        @Override
        public void visit(WasmGetGlobal instruction) {
            Table table = tables.get(instruction.getGlobal());
            if (table == null) {
                return;
            }
            table.uses++;
            WasmInstruction next = instruction.getNext();
            if (start && next != null && next.getNext() != null) {
                WasmInstruction last = next.getNext();
                boolean entry = next instanceof WasmFunctionReference && last instanceof WasmStructSet;
                boolean owner = next instanceof WasmGetGlobal && last instanceof WasmStructSet;
                boolean object = next instanceof WasmGetGlobal && last instanceof WasmCall
                        && ((WasmCall) last).getFunction().getType().getParameterTypes().size() == 2;
                if (entry || owner || object) {
                    table.known++;
                    table.fill.add(new WasmInstruction[] { instruction, next, last });
                    return;
                }
            }
            if (!(next instanceof WasmStructSet)) {
                return;
            }
            WasmInstruction before = instruction.getPrevious();
            if (start && before instanceof WasmGetGlobal) {
                // class.table = table
                table.known++;
                table.fill.add(new WasmInstruction[] { before, instruction, next });
                return;
            }
            if (before instanceof WasmTeeLocal && before.getPrevious() instanceof WasmStructNewDefault) {
                table.known++;
                table.make.add(before.getPrevious());
            } else if (before instanceof WasmGetLocal && before.getPrevious() instanceof WasmSetLocal
                    && ((WasmGetLocal) before).getLocal() == ((WasmSetLocal) before.getPrevious()).getLocal()
                    && before.getPrevious().getPrevious() instanceof WasmStructNewDefault) {
                table.known++;
                table.make.add(before.getPrevious().getPrevious());
            }
        }
    }

    private void build(Table table) {
        String name = table.global.getName();
        name = name.substring(0, name.length() - "@vt".length());

        WasmFunction fill = new WasmFunction(module.getStartFunction().getType());
        fill.setName(name + "@table");
        WasmLocal local = new WasmLocal(table.structure.getNonNullReference(), "table");
        fill.add(local);
        var body = fill.getBody().builder();
        body.structNewDefault(table.structure).teeLocal(local).setGlobal(table.global);
        for (WasmInstruction[] part : table.fill) {
            for (WasmInstruction instruction : part) {
                instruction.delete();
                if (instruction instanceof WasmGetGlobal && ((WasmGetGlobal) instruction).getGlobal() == table.global) {
                    body.getLocal(local);
                } else {
                    fill.getBody().add(instruction);
                }
            }
        }
        module.functions.add(fill);

        table.global.setImmutable(false);
        table.global.setType(table.structure.getReference());
        table.global.getInitialValue().clear();
        table.global.getInitialValue().add(new WasmNullConstant(table.structure.getReference()));

        for (WasmInstruction place : table.make) {
            var check = new WasmInstructionList();
            check.builder().getGlobal(table.global).isNull().conditional().getThenBlock().builder().call(fill);
            while (!check.isEmpty()) {
                WasmInstruction instruction = check.getFirst();
                instruction.delete();
                place.insertPrevious(instruction);
            }
        }
    }
}
