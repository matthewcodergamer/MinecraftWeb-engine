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
    "com.mojang.renderpearl.frontend.FrontendRenderPass",
    "com.mojang.renderpearl.api.commands.RenderPass",
    "net.minecraft.client.renderer.MappableRingBuffer",
    "net.minecraft.client.renderer.DynamicUniformStorage",
    "net.minecraft.util.profiling.InactiveProfiler",
    "net.minecraft.util.profiling.Profiler",
    "net.minecraft.util.profiling.ProfilerFiller",
    "net.minecraft.world.level.entity.EntityTickList",
    "net.minecraft.world.level.NaturalSpawner$SpawnState",
]
# Class-name patterns whose member lists are printed when found in the jar.
SIGNATURE_PATTERNS = [
    r"^net/minecraft/client/renderer/chunk/[A-Za-z]+(\$[A-Za-z]+)?\.class$",
    r"^net/minecraft/client/renderer/.*(Section|DrawGroup|ChunkSections)[A-Za-z$]*\.class$",
]
# (class, method-name regex) pairs whose call graphs are printed.
CALL_GRAPHS = [
    ("net.minecraft.client.renderer.LevelRenderer", r"(?i)section|chunk|terrain|drawgroup|prepare|compile"),
    ("net.minecraft.client.renderer.chunk.SectionRenderDispatcher", r".*"),
    ("com.mojang.renderpearl.frontend.FrontendRenderPass", r"(?i)draw|setIndex|setVertex|setUniform"),
    ("net.minecraft.world.level.NaturalSpawner", r"(?i)createState|spawnCategoryForPosition|mobsAt|getRoughBiome|spawnForChunk|canSpawn|isValidSpawnPostitionForType|isValidPositionForMob|getRandomSpawnMobAt|canSpawnMobAt"),
    ("net.minecraft.world.attribute.EnvironmentAttributeSystem", r".*"),
    ("net.minecraft.world.attribute.EnvironmentAttributeReader", r".*"),
    ("net.minecraft.world.attribute.EnvironmentAttributeMap", r".*"),
    ("net.minecraft.world.attribute.modifier.MobSpawnSettingsModifier$Overlay", r".*"),
    ("net.minecraft.world.level.biome.BiomeManager", r"(?i)getBiome|getNoiseBiome"),
    ("net.minecraft.server.level.ServerChunkCache", r"(?i)tickChunks|tick\b|tickSpawningChunk|collectTickingChunks"),
    ("net.minecraft.server.level.ServerLevel", r"(?i)tick|guardEntityTick"),
    ("net.minecraft.world.level.chunk.ChunkGenerator", r"(?i)getMobsAt"),
    ("net.minecraft.world.level.Level", r"(?i)guardEntityTick"),
    ("net.minecraft.world.level.entity.EntityTickList", r".*"),
    ("net.minecraft.util.profiling.Profiler", r".*"),
    ("net.minecraft.server.MinecraftServer", r"(?i)^tickServer$|^tickChildren$|^runServer$|waitUntilNextTick|haveTime"),
    ("net.minecraft.client.renderer.chunk.ChunkSectionsToRender", r".*"),
    ("net.minecraft.client.renderer.chunk.ChunkSectionLayerGroup", r".*"),
    ("net.minecraft.client.renderer.SectionOcclusionGraph", r"(?i)update|schedule"),
]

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


if __name__ == "__main__":
    main()
