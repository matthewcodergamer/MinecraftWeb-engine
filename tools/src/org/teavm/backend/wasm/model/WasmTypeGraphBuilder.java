/*
 *  Copyright 2024 Alexey Andreev.
 *
 *  Licensed under the Apache License, Version 2.0 (the "License");
 *  you may not use this file except in compliance with the License.
 *  You may obtain a copy of the License at
 *
 *       http://www.apache.org/licenses/LICENSE-2.0
 *
 *  Unless required by applicable law or agreed to in writing, software
 *  distributed under the License is distributed on an "AS IS" BASIS,
 *  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 *  See the License for the specific language governing permissions and
 *  limitations under the License.
 */
package org.teavm.backend.wasm.model;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import org.teavm.common.Graph;
import org.teavm.common.GraphBuilder;

final class WasmTypeGraphBuilder {
    private WasmTypeGraphBuilder() {
    }

    static Graph buildTypeGraph(WasmModule module, Iterable<WasmCompositeType> types, int size) {
        var graphBuilder = new GraphBuilder(size);
        var visitor = new GraphBuilderVisitor(module, graphBuilder);
        for (var type : types) {
            visitor.currentIndex = module.types.indexInCollection(type);
            type.acceptVisitor(visitor);
        }

        addNominalStructures(module, types, graphBuilder);

        return graphBuilder.build();
    }

    /**
     * Structures that must stay different although they look the same go into one recursion group, where
     * the position tells them apart. TeaVM compared only the fields' own types, so two classes that each
     * refer to themselves (a list node with a "next", say) looked different to it and were one type to the
     * browser: "instanceof" confused them. TypeShapes finds every pair a browser could take for the same.
     */
    private static void addNominalStructures(WasmModule module, Iterable<WasmCompositeType> types,
            GraphBuilder graphBuilder) {
        var list = new ArrayList<WasmCompositeType>();
        types.forEach(list::add);
        var shapes = TypeShapes.of(module, list, type -> false);
        var byShape = new LinkedHashMap<Integer, List<WasmCompositeType>>();
        for (var i = 0; i < shapes.length; i++) {
            if (list.get(i) instanceof WasmStructure && ((WasmStructure) list.get(i)).isNominal()) {
                byShape.computeIfAbsent(shapes[i], k -> new ArrayList<>()).add(list.get(i));
            }
        }
        for (var same : byShape.values()) {
            for (var i = 0; same.size() > 1 && i < same.size(); i++) {
                graphBuilder.addEdge(module.types.indexInCollection(same.get(i)),
                        module.types.indexInCollection(same.get((i + 1) % same.size())));
            }
        }
    }

    private static class GraphBuilderVisitor implements WasmCompositeTypeVisitor {
        final WasmModule module;
        final GraphBuilder graphBuilder;
        int currentIndex;

        GraphBuilderVisitor(WasmModule module, GraphBuilder graphBuilder) {
            this.module = module;
            this.graphBuilder = graphBuilder;
        }

        @Override
        public void visit(WasmStructure type) {
            if (type.getSupertype() != null) {
                addEdge(type.getSupertype().getReference());
            }
            for (var field : type.getFields()) {
                addEdge(field.getUnpackedType());
            }
        }

        @Override
        public void visit(WasmArray type) {
            addEdge(type.getElementType().asUnpackedType());
        }

        @Override
        public void visit(WasmFunctionType type) {
            for (var supertype : type.getSupertypes()) {
                addEdge(supertype.getReference());
            }
            for (var parameter : type.getParameterTypes()) {
                addEdge(parameter);
            }
            for (var ret : type.getReturnTypes()) {
                addEdge(ret);
            }
        }

        private void addEdge(WasmType type) {
            if (type instanceof WasmType.CompositeReference) {
                var composite = ((WasmType.CompositeReference) type).composite;
                graphBuilder.addEdge(currentIndex, module.types.indexInCollection(composite));
            }
        }
    }
}
