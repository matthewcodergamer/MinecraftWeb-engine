#!/usr/bin/env python3
"""Print call graphs of selected Minecraft client methods (diagnostics).

For interoperability debugging of the browser port: which methods a vanilla
method calls and which fields it touches, plus class member signatures. It
prints no method bodies, constants or shader code, only member references.

Usage: python3 scripts/inspect_vanilla.py <client.jar>
"""
import re
import subprocess
import sys
import zipfile

JAR = sys.argv[1]

# Classes whose member lists (signatures only) are printed.
SIGNATURE_CLASSES = [
    "com.mojang.renderpearl.api.device.DeviceFeatures",
    "com.mojang.renderpearl.api.buffers.TransientMemory",
    "com.mojang.blaze3d.vertex.StagingBuffer",
    "com.mojang.blaze3d.vertex.UberGpuBuffer",
    "com.mojang.blaze3d.vertex.TlsfAllocator",
    "net.minecraft.client.renderer.DynamicGpuData",
    "net.minecraft.client.renderer.DynamicGpuData$IndexedDraw",
    "com.mojang.blaze3d.systems.RenderSystem$AutoStorageIndexBuffer",
    "net.minecraft.world.attribute.EnvironmentAttribute",
    "net.minecraft.world.attribute.EnvironmentAttributeMap",
    "net.minecraft.world.attribute.EnvironmentAttributeSystem$ValueSampler",
    "net.minecraft.world.attribute.modifier.MobSpawnSettingsModifier",
    "net.minecraft.world.level.biome.MobSpawnSettings",
    "net.minecraft.world.level.PotentialCalculator",
]
SIGNATURE_PATTERNS = [
    r"^com/mojang/blaze3d/vertex/(StagingBuffer|UberGpuBuffer|TlsfAllocator)\$[A-Za-z0-9]+\.class$",
    r"^net/minecraft/world/attribute/modifier/MobSpawnSettingsModifier\$[A-Za-z0-9]+\.class$",
    r"^net/minecraft/world/attribute/EnvironmentAttributeMap\$[A-Za-z0-9]+\.class$",
]
CALL_GRAPHS = [
    ("com.mojang.blaze3d.vertex.StagingBuffer", r".*"),
    ("com.mojang.blaze3d.vertex.StagingBuffer$Uploader", r".*"),
    ("com.mojang.blaze3d.vertex.UberGpuBuffer", r".*"),
    ("net.minecraft.client.renderer.chunk.SectionRenderDispatcher$RenderSection", r"(?i)addSectionBuffersToUberBuffer|UploadCallback|releaseSectionMesh|setSectionMesh|checkSectionMesh|lambda"),
    ("net.minecraft.client.renderer.chunk.SectionRenderDispatcher$RenderSection$CompileTask", r"doTask"),
    ("net.minecraft.client.renderer.chunk.SectionRenderDispatcher$RenderSection$ResortTransparencyTask", r"doTask"),
    ("net.minecraft.client.renderer.chunk.SectionRenderDispatcher", r"(?i)runTask|getRenderSectionSlice|lambda"),
    ("net.minecraft.client.renderer.LevelRenderer", r"(?i)isChunkRenderingUsingMultiDrawIndirect|renderLevel|lambda\$addMainPass|addMainPass|<init>|endFrame|uploadTerrain"),
    ("net.minecraft.client.renderer.chunk.ChunkSectionsToRender", r"(?i)renderGroup|renderLayers"),
    ("net.minecraft.client.renderer.chunk.ChunkSectionsToRender$DrawSeparate", r"render"),
    ("net.minecraft.client.renderer.chunk.ChunkSectionsToRender$DrawIndirect", r"render"),
    ("net.minecraft.client.renderer.DynamicGpuData", r"(?i)writeChunk|writeTerrain|endFrame|reset"),
    ("com.mojang.blaze3d.systems.RenderSystem$AutoStorageIndexBuffer", r".*"),
    ("com.mojang.renderpearl.frontend.FrontendRenderPass", r"drawMultipleIndexed"),
    ("net.minecraft.world.attribute.EnvironmentAttributeSystem", r".*"),
    ("net.minecraft.world.attribute.EnvironmentAttributeReader", r".*"),
    ("net.minecraft.world.level.biome.BiomeManager", r".*"),
    ("net.minecraft.server.level.ServerChunkCache", r"(?i)tick"),
    ("net.minecraft.world.level.NaturalSpawner", r".*"),
    ("net.minecraft.world.attribute.EnvironmentAttributeMap", r".*"),
    ("net.minecraft.world.attribute.EnvironmentAttributeMap$Entry", r".*"),
    ("net.minecraft.world.attribute.EnvironmentAttributeSystem$ValueSampler", r".*"),
    ("net.minecraft.world.attribute.EnvironmentAttribute", r"(?i)isPositional|isFullResolution|isSpatially|defaultValue"),
    ("net.minecraft.world.attribute.modifier.MobSpawnSettingsModifier", r".*"),
    ("net.minecraft.world.attribute.modifier.MobSpawnSettingsModifier$Overlay", r".*"),
    ("net.minecraft.world.level.biome.MobSpawnSettings", r"(?i)getMobSpawnCost|getMobs|<init>"),
    ("net.minecraft.world.level.PotentialCalculator", r".*"),
    ("net.minecraft.world.level.chunk.ChunkGenerator", r"(?i)getMobsAt"),
    ("net.minecraft.server.level.ServerLevel", r"(?i)^tick$|tickChunk|tickCustomSpawners|guardEntityTick|lambda\$tick"),
    ("net.minecraft.world.level.LocalMobCapCalculator", r".*"),
]

# Members whose callers are listed (classes under these package prefixes are scanned).
CALLERS_OF = [
    "uploadTerrainBuffersToGpu",
    "prepareChunkRenders",
    "createFence",
]
CALLER_SCAN = ("net/minecraft/client/", "com/mojang/blaze3d/")

MEMBER_REF = re.compile(r"//\s*(Method|InterfaceMethod|Field)\s+(\S+)")
OPS = ("invokevirtual", "invokeinterface", "invokestatic", "invokespecial", "invokedynamic",
       "getfield", "putfield", "getstatic", "putstatic")


def javap(args):
    r = subprocess.run(["javap", "-cp", JAR] + args, capture_output=True, text=True)
    return r.stdout if r.returncode == 0 else ""


def print_signatures(cls):
    out = javap(["-p", cls])
    if not out:
        print(f"## {cls}: not found")
        return
    print(f"## members of {cls}")
    for line in out.splitlines()[1:]:
        line = line.strip()
        if line and line != "}":
            print("   " + line)


def print_call_graph(cls, method_re):
    out = javap(["-c", "-p", cls])
    if not out:
        print(f"## {cls}: not found")
        return
    rx = re.compile(method_re)
    keep, seen = False, []
    for line in out.splitlines():
        stripped = line.strip()
        header = re.match(r"^\s{2}(?!\s)(.*\(.*\).*);$", line)
        if header:
            sig = header.group(1)
            name = re.search(r"([A-Za-z0-9_$<>]+)\(", sig)
            keep = bool(name and rx.search(name.group(1)))
            if keep:
                print(f"## {cls} :: {sig}")
                seen = []
            continue
        if not keep:
            continue
        m = re.match(r"^\s*\d+:\s*(\w+)", line)
        if not m or m.group(1) not in OPS:
            continue
        ref = MEMBER_REF.search(line)
        target = ref.group(2) if ref else stripped.split("//")[-1].strip()
        entry = f"{m.group(1)} {target}"
        if entry in seen:
            continue
        seen.append(entry)
        print("   " + entry)


def main():
    with zipfile.ZipFile(JAR) as z:
        names = z.namelist()
    print(f"# jar entries: {len(names)}")
    shader_like = [n for n in names if re.search(r"(?i)shaders/.*(terrain|chunk|section)", n)]
    print("# shader entries (names only): " + ", ".join(sorted(shader_like)[:40]))
    classes = set(SIGNATURE_CLASSES)
    for n in names:
        for pat in SIGNATURE_PATTERNS:
            if re.match(pat, n):
                classes.add(n[:-6].replace("/", "."))
    for cls in sorted(classes):
        print_signatures(cls)
    for cls, rx in CALL_GRAPHS:
        print_call_graph(cls, rx)
    print_callers(names)


def print_callers(names):
    """Which methods (in a few packages) reference each member of CALLERS_OF."""
    targets = [n for n in names if n.endswith(".class") and n.startswith(CALLER_SCAN)]
    hits = {m: [] for m in CALLERS_OF}
    for i in range(0, len(targets), 200):
        batch = [n[:-6].replace("/", ".") for n in targets[i:i + 200]]
        out = javap(["-c", "-p"] + batch)
        cls, method = None, None
        for line in out.splitlines():
            if line.startswith(("public ", "class ", "final ", "abstract ", "interface ", "enum ")) or re.match(r"^\S.*(class|interface|enum) ", line):
                m = re.search(r"(?:class|interface|enum)\s+(\S+)", line)
                cls = m.group(1) if m else cls
                continue
            header = re.match(r"^\s{2}(?!\s)(.*\(.*\).*);$", line)
            if header:
                method = header.group(1)
                continue
            ref = MEMBER_REF.search(line)
            if ref:
                for name in CALLERS_OF:
                    if re.search(r"(^|[./])" + re.escape(name) + ":", ref.group(2)):
                        entry = f"{cls} :: {method}"
                        if entry not in hits[name]:
                            hits[name].append(entry)
    for name, callers in hits.items():
        print(f"## callers of {name}")
        for c in callers[:40]:
            print("   " + c)


if __name__ == "__main__":
    main()
