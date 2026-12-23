package org.teavm.backend.wasm.intrinsics;

import java.util.Map;
import org.teavm.ast.InvocationExpr;
import org.teavm.backend.wasm.model.instruction.WasmFloatType;
import org.teavm.backend.wasm.model.instruction.WasmFloatUnaryOperation;
import org.teavm.backend.wasm.model.instruction.WasmInstructionBuilder;

/**
 * Math.floor, ceil, sqrt and rint as single WebAssembly instructions. Each has exactly Java's result
 * for every input: f64.nearest rounds halves to even, as Math.rint must (TeaVM's own rounds them away
 * from zero).
 */
public class MathUnaryIntrinsic implements WasmGCInlineIntrinsic {
    static final Map<String, WasmFloatUnaryOperation> OPERATIONS = Map.of(
            "floor", WasmFloatUnaryOperation.FLOOR,
            "ceil", WasmFloatUnaryOperation.CEIL,
            "sqrt", WasmFloatUnaryOperation.SQRT,
            "rint", WasmFloatUnaryOperation.NEAREST);

    @Override
    public void apply(InvocationExpr invocation, WasmGCInlineIntrinsicContext context,
            WasmInstructionBuilder builder) {
        context.generate(builder, invocation.getArguments().get(0));
        builder.floatUnary(WasmFloatType.FLOAT64, OPERATIONS.get(invocation.getMethod().getName()));
    }
}
