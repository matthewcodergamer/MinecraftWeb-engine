import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.teavm.model.BasicBlock;
import org.teavm.model.ClassHolder;
import org.teavm.model.ClassHolderTransformer;
import org.teavm.model.ClassHolderTransformerContext;
import org.teavm.model.ElementModifier;
import org.teavm.model.FieldReference;
import org.teavm.model.Instruction;
import org.teavm.model.MethodDescriptor;
import org.teavm.model.MethodHolder;
import org.teavm.model.MethodReference;
import org.teavm.model.Program;
import org.teavm.model.ValueType;
import org.teavm.model.Variable;
import org.teavm.model.instructions.ExitInstruction;
import org.teavm.model.instructions.GetFieldInstruction;
import org.teavm.model.instructions.InvocationType;
import org.teavm.model.instructions.InvokeInstruction;

/**
 * Compile-time bytecode adaptation of the original client/libraries, driven by patches/rules.txt.
 *
 * REDIRECT owner name+desc -> newOwner newName
 *     Rewrites every call site to a static method. For instance methods the receiver becomes the
 *     first argument. Used for JDK APIs that TeaVM's class library lacks.
 * BODY owner name+desc -> newOwner newName
 *     Replaces one method body with a call to a static method (receiver first for instance methods).
 *     Used for code paths that need native facilities (Unsafe, OSHI, JNI) in the original.
 * TRACE id owner name+desc
 *     Inserts mcport.rt.patch.Trace.mark(id) at method entry. Pure diagnostics: it only prints a
 *     line to the host page's log so a startup hang or crash can be narrowed to one stage.
 */
public class PortTransformer implements ClassHolderTransformer {
    private static final Map<String, MethodReference> REDIRECTS = new HashMap<>();
    /**
     * REDIRECT_VIRTUAL: like REDIRECT, but only for virtual/interface call sites, so
     * {@code super.m()} keeps its non-virtual meaning, and never inside the target
     * method itself (a wrapper that forwards to the original call must not recurse).
     */
    private static final Map<String, MethodReference> VIRTUAL_REDIRECTS = new HashMap<>();
    private static final Map<String, Map<MethodDescriptor, MethodReference>> BODIES = new HashMap<>();
    private static final Map<String, Integer> APPLIED = new HashMap<>();
    private static final java.util.Set<String> STUB_CLASSES = new java.util.HashSet<>();
    private static final Map<String, java.util.Set<MethodDescriptor>> STUBS = new HashMap<>();
    /** Owner class -> method whose result goes through a static target(result) before it is returned. */
    private static final Map<String, Map<MethodDescriptor, MethodReference>> RETURNS = new HashMap<>();
    /** Helper class -> static method (T owner) that reads a private field of T. */
    private static final Map<String, Map<MethodDescriptor, FieldReference>> GETTERS = new HashMap<>();
    /** Class -> int constant -> static method that supplies the number instead. */
    private static final Map<String, Map<Integer, MethodReference>> CONSTANTS = new HashMap<>();
    private static final java.util.Set<String> ZERO_NATIVES = new java.util.HashSet<>();
    /** owner + "." + name+descriptor -> instrumentation id from a TRACE rule. */
    private static final Map<String, Integer> TRACES = new HashMap<>();
    private static final MethodReference TRACE_METHOD =
            new MethodReference("mcport.rt.patch.Trace", "mark", ValueType.INTEGER, ValueType.VOID);

    static {
        String file = System.getProperty("port.rules");
        if (file != null) {
            try {
                for (String raw : Files.readAllLines(Path.of(file))) {
                    String line = raw.strip();
                    if (line.isEmpty() || line.startsWith("#")) {
                        continue;
                    }
                    String[] p = line.split("\\s+");
                    if (p[0].equals("STUB_CLASS") && p.length == 2) {
                        STUB_CLASSES.add(p[1]);
                        continue;
                    }
                    if (p[0].equals("ZERO_NATIVES") && p.length == 2) {
                        ZERO_NATIVES.add(p[1]);
                        continue;
                    }
                    if (p[0].equals("STUB") && p.length == 3) {
                        STUBS.computeIfAbsent(p[1], k -> new java.util.HashSet<>()).add(MethodDescriptor.parse(p[2]));
                        continue;
                    }
                    if (p[0].equals("TRACE") && p.length == 4) {
                        TRACES.put(p[2] + "." + MethodDescriptor.parse(p[3]), Integer.valueOf(p[1]));
                        continue;
                    }
                    if (p.length != 6 || !p[3].equals("->")) {
                        throw new IllegalArgumentException("bad rule: " + line);
                    }
                    if (p[0].equals("CONSTANT")) {
                        CONSTANTS.computeIfAbsent(p[1], k -> new HashMap<>()).put(Integer.valueOf(p[2]),
                                new MethodReference(p[4], p[5], ValueType.INTEGER));
                        continue;
                    }
                    MethodDescriptor desc = MethodDescriptor.parse(p[2]);
                    if (p[0].equals("GETTER")) {
                        GETTERS.computeIfAbsent(p[1], k -> new HashMap<>()).put(desc, new FieldReference(p[4], p[5]));
                        continue;
                    }
                    if (p[0].equals("RETURN")) {
                        RETURNS.computeIfAbsent(p[1], k -> new HashMap<>()).put(desc,
                                new MethodReference(p[4], p[5], desc.getResultType(), desc.getResultType()));
                        continue;
                    }
                    boolean isStatic = p[0].endsWith("_STATIC");
                    boolean objectReceiver = p[0].endsWith("_OBJECT");
                    String kind = p[0].replace("_STATIC", "").replace("_OBJECT", "");
                    ValueType[] sig = desc.getSignature();
                    ValueType[] target = sig;
                    if (!isStatic) {
                        target = new ValueType[sig.length + 1];
                        target[0] = ValueType.object(objectReceiver ? "java.lang.Object" : p[1]);
                        System.arraycopy(sig, 0, target, 1, sig.length);
                    }
                    MethodReference to = new MethodReference(p[4], p[5], target);
                    if (kind.equals("REDIRECT")) {
                        REDIRECTS.put(p[1] + "." + desc, to);
                    } else if (kind.equals("REDIRECT_VIRTUAL")) {
                        VIRTUAL_REDIRECTS.put(p[1] + "." + desc, to);
                    } else if (kind.equals("BODY")) {
                        BODIES.computeIfAbsent(p[1], k -> new HashMap<>()).put(desc, to);
                    } else {
                        throw new IllegalArgumentException("bad rule kind: " + line);
                    }
                }
            } catch (IOException e) {
                throw new RuntimeException(e);
            }
            Runtime.getRuntime().addShutdownHook(new Thread(() -> {
                synchronized (APPLIED) {
                    APPLIED.forEach((k, v) -> System.out.println("PATCH " + k + " x" + v));
                }
            }));
        }
    }

    private static void count(String key) {
        synchronized (APPLIED) {
            APPLIED.merge(key, 1, Integer::sum);
        }
    }

    @Override
    public void transformClass(ClassHolder cls, ClassHolderTransformerContext context) {
        Map<MethodDescriptor, MethodReference> bodies = BODIES.get(cls.getName());
        // Every BODY/BODY_STATIC rule is required. Report the exact owner+descriptor and
        // fail immediately if the class is present but the descriptor has drifted.
        if (bodies != null) {
            for (Map.Entry<MethodDescriptor, MethodReference> rule : bodies.entrySet()) {
                boolean matched = false;
                for (MethodHolder candidate : cls.getMethods()) {
                    if (candidate.getDescriptor().equals(rule.getKey())) {
                        matched = true;
                        break;
                    }
                }
                System.out.println("PATCH_RULE_MATCH " + cls.getName() + "." + rule.getKey()
                        + " matched=" + matched);
                if (!matched) {
                    throw new IllegalStateException("Required BODY/BODY_STATIC rule did not match: "
                            + cls.getName() + "." + rule.getKey());
                }
            }
        }
        Map<MethodDescriptor, FieldReference> getters = GETTERS.get(cls.getName());
        if (getters != null) {
            for (Map.Entry<MethodDescriptor, FieldReference> rule : getters.entrySet()) {
                MethodHolder getter = cls.getMethod(rule.getKey());
                if (getter == null) {
                    throw new IllegalStateException("Required GETTER rule did not match: "
                            + cls.getName() + "." + rule.getKey());
                }
                getterBody(getter, rule.getValue());
                count("GETTER " + cls.getName() + "." + rule.getKey());
            }
        }
        Map<MethodDescriptor, MethodReference> returns = RETURNS.get(cls.getName());
        if (returns != null) {
            for (Map.Entry<MethodDescriptor, MethodReference> rule : returns.entrySet()) {
                MethodHolder method = cls.getMethod(rule.getKey());
                if (method == null || !wrapReturns(method, rule.getValue())) {
                    throw new IllegalStateException("Required RETURN rule did not match: "
                            + cls.getName() + "." + rule.getKey());
                }
                count("RETURN " + cls.getName() + "." + rule.getKey());
            }
        }
        Map<Integer, MethodReference> constants = CONSTANTS.get(cls.getName());
        if (constants != null) {
            replaceConstants(cls, constants);
        }
        boolean stubAll = STUB_CLASSES.contains(cls.getName());
        java.util.Set<MethodDescriptor> stubs = STUBS.get(cls.getName());
        boolean zeroNatives = ZERO_NATIVES.contains(cls.getName());
        if (bodies != null && (cls.getName().equals("io.netty.buffer.VarHandleByteBufferAccess")
                || cls.getName().equals("io.netty.util.internal.PlatformDependent0"))) {
            for (Map.Entry<MethodDescriptor, MethodReference> rule : bodies.entrySet()) {
                boolean found = false;
                for (MethodHolder candidate : cls.getMethods()) {
                    if (candidate.getDescriptor().equals(rule.getKey())) {
                        found = true;
                        break;
                    }
                }
                System.out.println("PATCH_RULE_DIAG " + cls.getName() + "." + rule.getKey() + " matched=" + found);
            }
            for (MethodHolder candidate : cls.getMethods()) {
                if (candidate.getName().equals("equals") || candidate.getName().equals("hashCodeAscii")
                        || candidate.getName().equals("getShort") || candidate.getName().equals("putShort")
                        || candidate.getName().startsWith("get") || candidate.getName().startsWith("set")) {
                    System.out.println("PATCH_METHOD_DIAG " + cls.getName() + "." + candidate.getDescriptor()
                            + " static=" + candidate.hasModifier(ElementModifier.STATIC));
                }
            }
        }
        for (MethodHolder method : cls.getMethods()) {
            // ZERO_NATIVES is a blanket fallback for natives nothing else covers. An explicit
            // BODY/STUB rule for the same method must win, otherwise rules such as
            // MemoryAccessJNI.getPointerSize() -> 8 or MemoryUtil.getPageSize() are silently
            // replaced by "return 0".
            boolean explicitRule = (bodies != null && bodies.containsKey(method.getDescriptor()))
                    || (stubs != null && stubs.contains(method.getDescriptor()));
            if (zeroNatives && method.hasModifier(ElementModifier.NATIVE)) {
                if (explicitRule) {
                    count("ZERO_NATIVE_SKIPPED_EXPLICIT_RULE " + cls.getName() + "." + method.getDescriptor());
                } else {
                    zeroBody(method);
                    count("ZERO_NATIVE " + cls.getName() + "." + method.getDescriptor());
                    continue;
                }
            }
            if ((stubAll || (stubs != null && stubs.contains(method.getDescriptor())))
                    && !method.hasModifier(ElementModifier.ABSTRACT)) {
                stubBody(method, cls.getName());
                count("STUB " + cls.getName() + "." + method.getDescriptor());
                continue;
            }
            if (bodies != null) {
                MethodReference to = bodies.get(method.getDescriptor());
                if (to != null) {
                    replaceBody(method, to);
                    count("BODY " + cls.getName() + "." + method.getDescriptor());
                    continue;
                }
            }
            Program program = method.getProgram();
            if (program == null || (REDIRECTS.isEmpty() && VIRTUAL_REDIRECTS.isEmpty())) {
                continue;
            }
            MethodReference self = method.getReference();
            for (BasicBlock block : program.getBasicBlocks()) {
                for (Instruction insn : block) {
                    if (insn instanceof InvokeInstruction) {
                        InvokeInstruction invoke = (InvokeInstruction) insn;
                        MethodReference ref = invoke.getMethod();
                        String key = ref.getClassName() + "." + ref.getDescriptor();
                        MethodReference to = REDIRECTS.get(key);
                        if (to != null && to.equals(self)) {
                            // A redirect target may call the method it replaces; never
                            // rewrite that call, or the target would recurse into itself.
                            to = null;
                        }
                        if (to == null && invoke.getType() == InvocationType.VIRTUAL) {
                            MethodReference virtualTo = VIRTUAL_REDIRECTS.get(key);
                            if (virtualTo != null && !virtualTo.equals(self)) {
                                to = virtualTo;
                            }
                        }
                        if (to != null) {
                            List<Variable> args = new ArrayList<>();
                            if (invoke.getInstance() != null) {
                                args.add(invoke.getInstance());
                            }
                            args.addAll(invoke.getArguments());
                            invoke.setInstance(null);
                            invoke.setType(InvocationType.SPECIAL);
                            invoke.setMethod(to);
                            invoke.setArguments(args.toArray(new Variable[0]));
                            count("REDIRECT " + ref);
                        }
                    }
                }
            }
        }
        // Instrumentation pass: method-entry markers for TRACE rules. Independent of the passes
        // above so a traced method can also be redirected/patched.
        String tracePrefix = cls.getName() + ".";
        java.util.Set<String> pendingTraces = new java.util.HashSet<>();
        for (String key : TRACES.keySet()) {
            if (key.startsWith(tracePrefix)) {
                pendingTraces.add(key.substring(tracePrefix.length()));
            }
        }
        for (MethodHolder method : cls.getMethods()) {
            if (!pendingTraces.remove(method.getDescriptor().toString())) {
                continue;
            }
            Integer traceId = TRACES.get(cls.getName() + "." + method.getDescriptor());
            if (insertTrace(method, traceId.intValue())) {
                count("TRACE " + cls.getName() + "." + method.getDescriptor());
            } else {
                System.out.println("TRACE_MISS " + cls.getName() + "." + method.getDescriptor());
            }
        }
        // A typo in a TRACE rule would otherwise look exactly like "that stage was never reached".
        for (String missing : pendingTraces) {
            System.out.println("TRACE_MISS " + cls.getName() + "." + missing);
        }
    }

    /** Every "return x" of the method becomes "return target(x)"; false when it never returns a value. */
    private static boolean wrapReturns(MethodHolder method, MethodReference target) {
        Program program = method.getProgram();
        boolean found = false;
        if (program == null) {
            return false;
        }
        for (BasicBlock block : program.getBasicBlocks()) {
            if (!(block.getLastInstruction() instanceof ExitInstruction)) {
                continue;
            }
            ExitInstruction exit =
                    (ExitInstruction) block.getLastInstruction();
            InvokeInstruction invoke = new InvokeInstruction();
            invoke.setType(InvocationType.SPECIAL);
            invoke.setMethod(target);
            invoke.setArguments(new Variable[] {exit.getValueToReturn()});
            invoke.setReceiver(program.createVariable());
            invoke.setLocation(exit.getLocation());
            exit.insertPrevious(invoke);
            exit.setValueToReturn(invoke.getReceiver());
            found = true;
        }
        return found;
    }

    /** Every CONSTANT rule is required: a number that is not in the class any more stops the build. */
    private static void replaceConstants(ClassHolder cls, Map<Integer, MethodReference> constants) {
        java.util.Set<Integer> missing = new java.util.HashSet<>(constants.keySet());
        for (MethodHolder method : cls.getMethods()) {
            Program program = method.getProgram();
            if (program == null) {
                continue;
            }
            for (BasicBlock block : program.getBasicBlocks()) {
                for (Instruction insn : block) {
                    if (!(insn instanceof org.teavm.model.instructions.IntegerConstantInstruction)) {
                        continue;
                    }
                    org.teavm.model.instructions.IntegerConstantInstruction constant =
                            (org.teavm.model.instructions.IntegerConstantInstruction) insn;
                    MethodReference to = constants.get(constant.getConstant());
                    if (to == null) {
                        continue;
                    }
                    InvokeInstruction invoke = new InvokeInstruction();
                    invoke.setType(InvocationType.SPECIAL);
                    invoke.setMethod(to);
                    invoke.setReceiver(constant.getReceiver());
                    invoke.setLocation(constant.getLocation());
                    constant.replace(invoke);
                    missing.remove(constant.getConstant());
                    count("CONSTANT " + cls.getName() + "." + method.getDescriptor() + " " + constant.getConstant());
                }
            }
        }
        if (!missing.isEmpty()) {
            throw new IllegalStateException("Required CONSTANT rule did not match: " + cls.getName() + " " + missing);
        }
    }

    /**
     * Prepends mcport.rt.patch.Trace.mark(id) to a method body. Constructors get the call after
     * the super() invocation so no instruction observes a partially initialised object.
     */
    private static boolean insertTrace(MethodHolder method, int id) {
        Program program = method.getProgram();
        if (program == null || method.hasModifier(ElementModifier.ABSTRACT)) {
            return false;
        }
        java.util.Iterator<BasicBlock> blocks = program.getBasicBlocks().iterator();
        if (!blocks.hasNext()) {
            return false;
        }
        BasicBlock entry = blocks.next();
        Variable value = program.createVariable();
        org.teavm.model.instructions.IntegerConstantInstruction constant =
                new org.teavm.model.instructions.IntegerConstantInstruction();
        constant.setReceiver(value);
        constant.setConstant(id);
        InvokeInstruction invoke = new InvokeInstruction();
        invoke.setType(InvocationType.SPECIAL);
        invoke.setMethod(TRACE_METHOD);
        invoke.setArguments(new Variable[] {value});

        Instruction anchor = entry.getFirstInstruction();
        if (anchor instanceof InvokeInstruction) {
            InvokeInstruction first = (InvokeInstruction) anchor;
            MethodReference target = first.getMethod();
            if (first.getType() == InvocationType.SPECIAL && target != null
                    && "<init>".equals(target.getName())) {
                anchor.insertNext(constant);
                constant.insertNext(invoke);
                return true;
            }
        }
        entry.addFirst(constant);
        constant.insertNext(invoke);
        return true;
    }

    /** Body becomes: throw new UnsupportedOperationException("<class>.<method> is unavailable in the browser"). */    private static void stubBody(MethodHolder method, String owner) {
        Program program = new Program();
        program.createVariable();
        for (int i = 0; i < method.parameterCount(); i++) {
            program.createVariable();
        }
        BasicBlock block = program.createBasicBlock();
        Variable msg = program.createVariable();
        org.teavm.model.instructions.StringConstantInstruction str =
                new org.teavm.model.instructions.StringConstantInstruction();
        str.setConstant(owner + "." + method.getName() + " is unavailable in the browser port");
        str.setReceiver(msg);
        Variable ex = program.createVariable();
        org.teavm.model.instructions.ConstructInstruction construct =
                new org.teavm.model.instructions.ConstructInstruction();
        construct.setType("java.lang.UnsupportedOperationException");
        construct.setReceiver(ex);
        InvokeInstruction init = new InvokeInstruction();
        init.setType(InvocationType.SPECIAL);
        init.setInstance(ex);
        init.setMethod(new MethodReference("java.lang.UnsupportedOperationException", "<init>",
                ValueType.object("java.lang.String"), ValueType.VOID));
        init.setArguments(msg);
        org.teavm.model.instructions.RaiseInstruction raise = new org.teavm.model.instructions.RaiseInstruction();
        raise.setException(ex);
        block.add(str);
        block.add(construct);
        block.add(init);
        block.add(raise);
        method.getModifiers().remove(ElementModifier.NATIVE);
        method.setProgram(program);
    }

    /** Native method that returns the zero value of its type (native libraries that are never really used). */
    private static void zeroBody(MethodHolder method) {
        Program program = new Program();
        program.createVariable();
        for (int i = 0; i < method.parameterCount(); i++) {
            program.createVariable();
        }
        BasicBlock block = program.createBasicBlock();
        ExitInstruction exit = new ExitInstruction();
        ValueType rt = method.getResultType();
        if (rt != ValueType.VOID) {
            Variable v = program.createVariable();
            if (rt instanceof ValueType.Primitive) {
                switch (((ValueType.Primitive) rt).getKind()) {
                    case LONG: {
                        org.teavm.model.instructions.LongConstantInstruction c = new org.teavm.model.instructions.LongConstantInstruction();
                        c.setReceiver(v);
                        block.add(c);
                        break;
                    }
                    case FLOAT: {
                        org.teavm.model.instructions.FloatConstantInstruction c = new org.teavm.model.instructions.FloatConstantInstruction();
                        c.setReceiver(v);
                        block.add(c);
                        break;
                    }
                    case DOUBLE: {
                        org.teavm.model.instructions.DoubleConstantInstruction c = new org.teavm.model.instructions.DoubleConstantInstruction();
                        c.setReceiver(v);
                        block.add(c);
                        break;
                    }
                    default: {
                        org.teavm.model.instructions.IntegerConstantInstruction c = new org.teavm.model.instructions.IntegerConstantInstruction();
                        c.setReceiver(v);
                        block.add(c);
                        break;
                    }
                }
            } else {
                org.teavm.model.instructions.NullConstantInstruction c = new org.teavm.model.instructions.NullConstantInstruction();
                c.setReceiver(v);
                block.add(c);
            }
            exit.setValueToReturn(v);
        }
        block.add(exit);
        method.getModifiers().remove(ElementModifier.NATIVE);
        method.setProgram(program);
    }

    /** Static method (T owner) -> the value of a field of T that Java code outside T cannot read. */
    private static void getterBody(MethodHolder method, FieldReference field) {
        Program program = new Program();
        program.createVariable();
        Variable owner = program.createVariable();
        Variable result = program.createVariable();
        GetFieldInstruction get = new GetFieldInstruction();
        get.setInstance(owner);
        get.setField(field);
        get.setFieldType(method.getResultType());
        get.setReceiver(result);
        ExitInstruction exit = new ExitInstruction();
        exit.setValueToReturn(result);
        BasicBlock block = program.createBasicBlock();
        block.add(get);
        block.add(exit);
        method.getModifiers().remove(ElementModifier.NATIVE);
        method.setProgram(program);
    }

    private static void replaceBody(MethodHolder method, MethodReference to) {
        Program program = new Program();
        Variable self = program.createVariable();
        List<Variable> args = new ArrayList<>();
        if (!method.hasModifier(ElementModifier.STATIC)) {
            args.add(self);
        }
        for (int i = 0; i < method.parameterCount(); i++) {
            args.add(program.createVariable());
        }
        BasicBlock block = program.createBasicBlock();
        InvokeInstruction invoke = new InvokeInstruction();
        invoke.setType(InvocationType.SPECIAL);
        invoke.setMethod(to);
        invoke.setArguments(args.toArray(new Variable[0]));
        ExitInstruction exit = new ExitInstruction();
        if (method.getResultType() != ValueType.VOID) {
            Variable result = program.createVariable();
            invoke.setReceiver(result);
            exit.setValueToReturn(result);
        }
        block.add(invoke);
        block.add(exit);
        method.getModifiers().remove(ElementModifier.NATIVE);
        method.setProgram(program);
    }
}
