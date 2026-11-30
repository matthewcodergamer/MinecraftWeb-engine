/*
 *  Copyright 2026 Alexey Andreev.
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
package org.teavm.backend.wasm.dependencies;

import java.lang.ref.Reference;
import java.lang.ref.ReferenceQueue;
import java.lang.ref.WeakReference;
import org.teavm.dependency.AbstractDependencyListener;
import org.teavm.dependency.DependencyAgent;
import org.teavm.dependency.DependencyNode;
import org.teavm.dependency.MethodDependency;
import org.teavm.model.MethodReference;

/**
 * Port copy of TeaVM 0.16.0's listener (shadows the jar class: build/tools comes first on
 * the classpath). Upstream links ReferenceQueue.supply(Reference) with only
 * java.lang.ref.WeakReference flowing into its parameter, so the analysis believes poll()
 * never returns a subclass. Code that polls a queue and uses its own reference class,
 * like Guava's MapMakerInternalMap draining WeakValueReferenceImpl entries (the
 * ResourceKey intern map), was then compiled against an empty type set and trapped with
 * "dereferencing a null pointer" the first time a collected reference was drained.
 * Here every reference constructed with a queue (the real receiver types of
 * WeakReference(Object, ReferenceQueue)) also flows into supply().
 */
public class WasmGCReferenceQueueDependency extends AbstractDependencyListener {
    private DependencyNode valueNode;
    private DependencyNode queuedRefs;
    private MethodDependency supply;
    private boolean refQueuePassedToRef;
    private boolean refQueuePoll;

    @Override
    public void started(DependencyAgent agent) {
        valueNode = agent.createNode();
        queuedRefs = agent.createNode();
    }

    @Override
    public void methodReached(DependencyAgent agent, MethodDependency method) {
        if (method.getMethod().getOwnerName().equals("java.lang.ref.WeakReference")) {
            switch (method.getMethod().getName()) {
                case "<init>":
                    if (method.getMethod().parameterCount() == 2) {
                        refQueuePassedToRef = true;
                        method.getVariable(0).connect(queuedRefs);
                        checkRefQueue(agent);
                    }
                    method.getVariable(1).connect(valueNode);
                    break;
                case "get":
                    valueNode.connect(method.getResult());
                    break;
            }
        } else if (method.getMethod().getOwnerName().equals(ReferenceQueue.class.getName())) {
            if (method.getMethod().getName().equals("poll")) {
                refQueuePoll = true;
                checkRefQueue(agent);
            }
        }
    }

    private void checkRefQueue(DependencyAgent agent) {
        if (refQueuePassedToRef && refQueuePoll && supply == null) {
            supply = agent.linkMethod(new MethodReference(ReferenceQueue.class, "supply", Reference.class, void.class));
            supply.propagate(0, ReferenceQueue.class).propagate(1, WeakReference.class);
            queuedRefs.connect(supply.getVariable(1));
            supply.use();
        }
    }
}
