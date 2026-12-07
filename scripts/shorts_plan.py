#!/usr/bin/env python3
"""Scene plan for the YouTube Shorts batches (shorts-batch.yml).

Every scene lists its takes (each filmed once, in real time, from the same marked
spot) and the Shorts that make_shorts.py cuts from them: single takes with their own
hook text, or two takes joined by a wipe (shaders OFF vs ON, DAY vs NIGHT).

  python3 scripts/shorts_plan.py shots BATCH JOB   -> cdp.py --shots string for that job
  python3 scripts/shorts_plan.py list  BATCH JOB   -> the scene ids of that job, one per line
  python3 scripts/shorts_plan.py seed  BATCH JOB   -> the world seed for that job
  python3 scripts/shorts_plan.py all               -> every scene of every batch as JSON

Batches (5 jobs each, one world per job):
  1, 2  20 biomes x 4 looks (noon walk, sunset pano, sunrise skyline, third person):
        shaders ON, shaders OFF and an OFF -> ON wipe
  3     five popular seeds: spawn, nearest village, cherry grove, ruined portal,
        outpost and mountains of each, with the seed on screen
  4     structure tours (villages, mansion, temples, monument...), the Nether,
        DAY vs NIGHT wipes, creepers, TNT and thunderstorms

Take styles (all real time, about 22 s):
  walk     first person survival with HUD: glance, walk, hop, sprint-jump, turn around
  third    third person (F5) walk with a slow turn
  pano     standing cinematic: HUD hidden, slow 300 degree turn
  skyline  20 blocks up, HUD hidden, slow turn with a gentle tilt
  reveal   camera framed on a structure from 40 blocks out, slow sweep across it
  creeper  a creeper and a charged creeper walk up and explode (player has Resistance)
  tnt      a stack of four TNT goes off in front of the player
  storm    thunderstorm at dusk, slow turn
"""
import json, sys

JOBS_PER_BATCH = 5

# Single expressions: the cdp.py step list is split on semicolons.
SHADERS_ON = ("js=((p,on)=>(p?(on=p.toggle(),on||(on=p.toggle()),'shaders='+on):'shaders=none'))"
              "(w.__mcShaderPacks)")
SHADERS_OFF = ("js=((p,on)=>(p?(on=p.toggle(),on&&(on=p.toggle()),'shaders='+on):'shaders=none'))"
               "(w.__mcShaderPacks)")
GROUND = "/execute positioned over motion_blocking_no_leaves run tp @s ~ ~ ~"
# goto= and the ground probe read the server's chat answers, so command feedback is on
# while the camera is placed and off (with a wait for the chat to fade) before filming.
LOUD = "cmd=/gamerule send_command_feedback true"
QUIET = "cmd=/gamerule send_command_feedback false;wait=11"

MOVES = {
    "walk": ("pan=10,1,1.8;wait=1.8;down=KeyW;pan=-7,0,3;wait=3;tap=Space;pan=6,0,2;wait=2;"
             "down=ControlLeft;tap=Space;wait=1.3;tap=Space;wait=1.3;pan=-10,0,1.5;wait=1.5;tap=Space;wait=1.3;"
             "up=ControlLeft;pan=8,-2,2;wait=2;up=KeyW;pan=-14,2,2.5;wait=2.5;"
             "pan=40,0,0.6;wait=0.6;pan=95,0,1.3;wait=1.3;pan=35,0,0.6;wait=1.6"),
    "third": "down=KeyW;pan=6,0,9;wait=9;tap=Space;wait=1;pan=-8,0,6;wait=6;up=KeyW;pan=14,0,5.5;wait=6",
    "pano": "pan=13.5,0,22;wait=22.4",
    "skyline": "pan=-9,0.9,22;wait=22.4",
    "reveal": "pan=-60,0,0.4;wait=0.5;pan=2.4,0.15,21;wait=21.4",
    "creeper": "pan=2,0,3;wait=3;pan=-3,1,4;wait=4;pan=4,-1,4;wait=4;pan=-5,0,4;wait=4;pan=6,0,4;wait=5",
    "tnt": "pan=1.5,0.5,8;wait=8;pan=-2,0,7;wait=7;pan=4,-0.5,6;wait=6.5",
    "storm": "pan=6,1,22;wait=22.4",
    "adventure": ("pan=5,0,1.2;down=KeyW;wait=1.4;pan=-5,0,1.8;wait=1.8;"
                  "down=ControlLeft;down=KeyW;pan=7,-1,2.4;wait=2.4;tap=Space;wait=0.6;"
                  "pan=-10,1,1.1;wait=1.1;up=ControlLeft;down=KeyW;wait=1.5;up=KeyW;"
                  "pan=28,-4,1.2;wait=1.2;down=KeyW;wait=1;up=KeyW;"
                  "btn=right900;wait=1;btn=left140;wait=0.45;btn=left140;wait=0.45;"
                  "btn=right500;wait=0.6;down=ControlLeft;down=KeyW;pan=-16,2,2.2;wait=2.2;"
                  "tap=Space;wait=0.5;up=ControlLeft;up=KeyW;pan=35,0,1.2;wait=1.2;"
                  "down=KeyW;wait=1.3;up=KeyW;pan=-22,1,1.4;wait=1.4"),
}
BEFORE = {"third": "key=F5;wait=1;", "pano": "key=F1;wait=1;", "skyline": "key=F1;wait=1;",
          "reveal": "key=F1;wait=1;", "storm": "key=F1;wait=1;"}
# Typed just before recording starts (a command typed during a take would show the chat
# box in the clip): the explosions are timed by fuses and creeper walking distance.
PRE = {
    "adventure": ("cmd=/item replace entity @s weapon.mainhand with minecraft:iron_sword;"
                 "cmd=/item replace entity @s weapon.offhand with minecraft:shield;"
                 "cmd=/item replace entity @s armor.head with minecraft:iron_helmet;"
                 "cmd=/item replace entity @s armor.chest with minecraft:iron_chestplate;"
                 "cmd=/item replace entity @s armor.legs with minecraft:iron_leggings;"
                 "cmd=/item replace entity @s armor.feet with minecraft:iron_boots;"
                 "cmd=/effect give @s minecraft:resistance 99999 0 true;"
                 "cmd=/summon minecraft:zombie ^ ^ ^10;cmd=/summon minecraft:zombie ^2 ^ ^14;"),
    "creeper": "cmd=/summon minecraft:creeper ^ ^ ^10;cmd=/summon minecraft:creeper ^4 ^ ^15 {powered:1b};",
    "tnt": ("cmd=/summon minecraft:tnt ^ ^ ^9 {fuse:110,Passengers:[{id:'minecraft:tnt',fuse:150},"
            "{id:'minecraft:tnt',fuse:190},{id:'minecraft:tnt',fuse:230}]};"),
}
AFTER = {"third": ";key=F5;wait=0.5;key=F5", "pano": ";key=F1", "skyline": ";key=F1",
         "reveal": ";key=F1", "storm": ";key=F1",
         "adventure": ";cmd=/kill @e[type=minecraft:zombie,distance=..40];cmd=/effect clear @s"}

HOOKS = {
    "seed": ["Save this seed:\n{what}", "Best 26.3 seed?\n{what}", "Type this seed\nright now", "This seed is INSANE"],
    "structure": ["I found a {what}\nin a browser", "{what}\nin a browser tab", "POV: you find a\n{what}"],
    "nether": ["The Nether...\nin a browser tab", "{what}\nrunning in Chrome", "Minecraft Nether\nno download"],
    "daynight": ["DAY vs NIGHT\nwith shaders", "Wait for the night...", "Same spot.\nDay vs night."],
    "creeper": ["POV: a creeper\nfinds you in Chrome", "Creeper vs\nmy browser tab", "Don't look behind you..."],
    "tnt": ["TNT... in a\nweb browser", "Can a browser\nhandle this?", "4 TNT in a\nbrowser tab"],
    "storm": ["Thunderstorm\nwith shaders", "Minecraft rain\nin a browser", "Shaders in the rain"],
    "adventure": ["Sword and shield.\nNo scripted camera.", "Real survival run\nwith shaders", "A zombie found me..."],
}


def hook(kind, i, **kw):
    pool = HOOKS[kind]
    return pool[i % len(pool)].format(**kw)


def single(take, name, hook_text, label, title, description=""):
    return {"type": "single", "take": take, "name": name, "hook": hook_text, "label": label,
            "title": title, "description": description}


def compare(a, b, name, hook_text, label_a, label_b, title, description=""):
    return {"type": "compare", "a": a, "b": b, "name": name, "hook": hook_text, "labelA": label_a,
            "labelB": label_b, "title": title, "description": description}


def two_takes(style):
    return [{"suffix": "on", "shaders": True, "moves": style}, {"suffix": "off", "shaders": False, "moves": style}]


# ----------------------------------------------------------------- batches 1 and 2
BIOMES = [
    ("cherry_grove", "Cherry Grove"), ("meadow", "Meadow"), ("sunflower_plains", "Sunflower Plains"),
    ("flower_forest", "Flower Forest"), ("old_growth_birch_forest", "Birch Forest"), ("dark_forest", "Dark Forest"),
    ("jungle", "Jungle"), ("bamboo_jungle", "Bamboo Jungle"), ("desert", "Desert"), ("badlands", "Badlands"),
    ("savanna", "Savanna"), ("snowy_plains", "Snowy Plains"), ("ice_spikes", "Ice Spikes"),
    ("jagged_peaks", "Mountains"), ("old_growth_spruce_taiga", "Giant Taiga"), ("mangrove_swamp", "Mangrove Swamp"),
    ("pale_garden", "Pale Garden"), ("stony_peaks", "Stony Peaks"), ("warm_ocean", "Warm Ocean"),
    ("frozen_peaks", "Frozen Peaks"),
]
# (time of day ticks, label, style)
VARIANTS = [(6000, "noon", "walk"), (12300, "sunset", "pano"), (23300, "sunrise", "skyline"), (4000, "morning", "third")]
HOOKS_ON = ["Minecraft Java\nin a WEB BROWSER", "No download.\nJust a browser tab.", "This is Minecraft\nrunning in Chrome",
            "Real Minecraft Java\nwith shaders", "Minecraft 26.3\nin your browser"]
HOOKS_OFF = ["Vanilla Minecraft\nin a browser tab", "Minecraft Java\nno install needed", "Click PLAY.\nThat's it."]


def onoff_scenes():
    out = []
    # Interleaved so every job gets a mix of biomes and styles.
    for vi, (ticks, label, style) in enumerate(VARIANTS):
        for bi, (biome, name) in enumerate(BIOMES):
            # Water-only biomes are poor for walking: film them from above instead.
            st = "skyline" if biome == "warm_ocean" and style in ("walk", "third") else style
            where = "%s %s" % (name, label)
            n = len(out) + 1
            out.append({
                "id": "{}-{}".format(biome.replace("_", "-"), label), "name": name, "label": label,
                "place": {"goto": "biome:minecraft:" + biome, "time": ticks, "style": st},
                "yaw": (bi * 47 + vi * 90) % 360 - 180,
                "takes": two_takes(st),
                "outputs": [
                    single("on", "shaders-on", HOOKS_ON[n % len(HOOKS_ON)], "SHADERS ON  |  " + where.upper(),
                           "Minecraft Java with shaders... in a web browser (%s)" % where),
                    single("off", "shaders-off", HOOKS_OFF[n % len(HOOKS_OFF)], "SHADERS OFF  |  " + where.upper(),
                           "Vanilla Minecraft Java running in a browser tab (%s)" % where),
                    compare("off", "on", "off-vs-on", "Shaders OFF vs ON\nin a web browser", "SHADERS OFF", "SHADERS ON",
                            "Minecraft shaders OFF vs ON - running in a browser (%s)" % where),
                ],
            })
    return out


# ----------------------------------------------------------------- batch 3: popular seeds
SEEDS = [
    ("8667245532688270355", "cherry grove spawn"),
    ("-8773448492846440583", "dripstone cherry cliffs"),
    ("-4507223816094295067", "ancient cherry village"),
    ("-8033528170994066441", "trial chamber and village"),
    ("2614453614016840431", "trail and trial"),
]
# (key, goto targets, name shown, style, time)
SEED_SPOTS = [
    ("spawn", None, "Spawn", "skyline", 6000),
    ("village", "structure:#minecraft:village", "Village", "reveal", 6000),
    ("cherry", "biome:minecraft:cherry_grove|biome:minecraft:meadow|biome:minecraft:flower_forest", "Cherry Grove", "walk", 5000),
    ("portal", "structure:minecraft:ruined_portal", "Ruined Portal", "reveal", 12000),
    ("outpost", "structure:minecraft:pillager_outpost|structure:minecraft:desert_pyramid", "Pillager Outpost", "reveal", 6000),
    ("peaks", "biome:minecraft:jagged_peaks|biome:minecraft:snowy_slopes|biome:minecraft:frozen_peaks|biome:minecraft:stony_peaks",
     "Mountains", "skyline", 12300),
]


def seed_scenes():
    out = []
    for si, (seed, nick) in enumerate(SEEDS):
        for pi, (key, goto, what, style, ticks) in enumerate(SEED_SPOTS):
            n = si * len(SEED_SPOTS) + pi
            desc = "Seed: %s (Java Edition 26.3)" % seed
            place = {"goto": goto, "time": ticks, "style": style}
            if style == "reveal":
                place.update({"back": 44, "dy": 24, "fy": 4})
            outputs = [single("on", "seed", hook("seed", n, what=what.upper()), "SEED: " + seed,
                              "Minecraft seed %s - %s (shaders, in a browser)" % (seed, what), desc)]
            takes = [{"suffix": "on", "shaders": True, "moves": style}]
            if key in ("spawn", "village"):
                takes.append({"suffix": "off", "shaders": False, "moves": style})
                outputs.append(compare("off", "on", "seed-off-vs-on", "%s on this seed\nshaders OFF vs ON" % what.upper(),
                                       "SHADERS OFF", "SHADERS ON",
                                       "Seed %s - %s, shaders OFF vs ON" % (seed, what), desc))
            out.append({"id": "seed{}-{}".format(si + 1, key), "name": what, "label": nick, "seed": seed,
                        "place": place, "yaw": (n * 61) % 360 - 180, "takes": takes, "outputs": outputs})
    return out


# ----------------------------------------------------------------- batch 4: variety
STRUCTURES = [
    ("village_plains", "Plains Village"), ("village_desert", "Desert Village"), ("village_savanna", "Savanna Village"),
    ("village_snowy", "Snowy Village"), ("village_taiga", "Taiga Village"), ("mansion", "Woodland Mansion"),
    ("desert_pyramid", "Desert Temple"), ("jungle_pyramid", "Jungle Temple"), ("pillager_outpost", "Pillager Outpost"),
    ("igloo", "Igloo"), ("swamp_hut", "Witch Hut"), ("shipwreck_beached", "Shipwreck"),
    ("monument", "Ocean Monument"), ("ruined_portal", "Ruined Portal"), ("trail_ruins", "Trail Ruins"),
]
NETHER = [
    ("biome:minecraft:crimson_forest", "Crimson Forest"), ("biome:minecraft:warped_forest", "Warped Forest"),
    ("biome:minecraft:soul_sand_valley", "Soul Sand Valley"), ("biome:minecraft:basalt_deltas", "Basalt Deltas"),
    ("biome:minecraft:nether_wastes", "Nether Wastes"), ("structure:minecraft:fortress", "Nether Fortress"),
    ("structure:minecraft:bastion_remnant", "Bastion Remnant"),
]
DAYNIGHT = [("cherry_grove", "Cherry Grove"), ("meadow", "Meadow"), ("snowy_plains", "Snowy Plains"),
            ("desert", "Desert"), ("old_growth_birch_forest", "Birch Forest"), ("jagged_peaks", "Mountains"),
            ("sunflower_plains", "Sunflower Plains"), ("savanna", "Savanna")]
CHAOS = [("creeper", "plains", "Plains"), ("creeper", "cherry_grove", "Cherry Grove"),
         ("creeper", "snowy_plains", "Snowy Plains"), ("tnt", "desert", "Desert"), ("tnt", "meadow", "Meadow"),
         ("storm", "dark_forest", "Dark Forest"), ("storm", "jagged_peaks", "Mountains"),
         ("storm", "old_growth_spruce_taiga", "Giant Taiga")]
CHAOS_TITLES = {"creeper": "Creeper jumpscare in Minecraft... running in a web browser",
                "tnt": "TNT explosion in Minecraft Java - in a web browser",
                "storm": "Minecraft thunderstorm with shaders (%s) - in a browser"}


def slug(text):
    return text.lower().replace(" ", "-").replace("_", "-")


def variety_scenes():
    out = []
    for i, (sid, what) in enumerate(STRUCTURES):
        out.append({
            "id": "struct-" + slug(sid), "name": what, "label": "structure",
            "place": {"goto": "structure:minecraft:" + sid, "time": 12000 if i % 3 == 2 else 6000, "style": "reveal",
                      "back": 42, "dy": 22, "fy": 3},
            "yaw": (i * 53) % 360 - 180, "takes": two_takes("reveal"),
            "outputs": [
                single("on", "tour", hook("structure", i, what=what.upper()), "SHADERS ON",
                       "I found a %s... in a web browser (Minecraft Java)" % what),
                compare("off", "on", "off-vs-on", what.upper() + "\nshaders OFF vs ON", "SHADERS OFF", "SHADERS ON",
                        "%s shaders OFF vs ON - Minecraft in a browser" % what),
            ],
        })
    for i, (goto, what) in enumerate(NETHER):
        out.append({
            "id": "nether-" + slug(what), "name": what, "label": "nether", "nether": True,
            "place": {"goto": goto, "style": "pano", "abs": True},
            "yaw": (i * 71) % 360 - 180, "takes": two_takes("pano"),
            "outputs": [
                single("on", "nether", hook("nether", i, what=what.upper()), "THE NETHER  |  SHADERS ON",
                       "The Nether (%s) running in a web browser" % what),
                single("off", "nether-vanilla", hook("nether", i + 1, what=what.upper()), "THE NETHER  |  " + what.upper(),
                       "Minecraft %s - no download, just a browser" % what),
            ],
        })
    for i, (biome, what) in enumerate(DAYNIGHT):
        out.append({
            "id": "daynight-" + slug(biome), "name": what, "label": "day vs night",
            "place": {"goto": "biome:minecraft:" + biome, "time": 6000, "style": "skyline"},
            "yaw": (i * 83) % 360 - 180,
            "takes": [{"suffix": "day", "shaders": True, "moves": "skyline", "time": 6000},
                      {"suffix": "night", "shaders": True, "moves": "skyline", "time": 18000}],
            "outputs": [
                compare("day", "night", "day-vs-night", hook("daynight", i), "DAY", "NIGHT",
                        "Minecraft DAY vs NIGHT with shaders (%s) - in a browser" % what),
                single("night", "night", "Minecraft at night\nwith shaders", what.upper() + "  |  NIGHT",
                       "Minecraft at night with shaders (%s) in a web browser" % what),
            ],
        })
    for i, (kind, biome, what) in enumerate(CHAOS):
        storm = kind == "storm"
        title = CHAOS_TITLES[kind] % what if storm else CHAOS_TITLES[kind]
        out.append({
            "id": "%s-%s" % (kind, slug(biome)), "name": what, "label": kind, "chaos": not storm,
            "place": {"goto": "biome:minecraft:" + biome, "time": 14200 if storm else 6000,
                      "style": "skyline" if storm else "walk", "weather": "thunder" if storm else "clear"},
            "yaw": (i * 97) % 360 - 180,
            "takes": [{"suffix": "on", "shaders": True, "moves": kind}],
            "outputs": [single("on", kind, hook(kind, i), what.upper(), title)],
        })
    return out


# ----------------------------------------------------------------- batch 5: first-person survival adventure
ADVENTURE_BIOMES = [
    ("meadow", "Meadow"), ("cherry_grove", "Cherry Grove"),
    ("old_growth_spruce_taiga", "Old Growth Taiga"), ("dark_forest", "Dark Forest"),
    ("savanna", "Savanna"), ("jagged_peaks", "Jagged Peaks"),
    ("bamboo_jungle", "Bamboo Jungle"), ("stony_peaks", "Stony Peaks"),
    ("river", "River Valley"), ("sunflower_plains", "Sunflower Plains"),
]


def adventure_scenes():
    out = []
    for i, (biome, what) in enumerate(ADVENTURE_BIOMES):
        place = {"goto": "biome:minecraft:" + biome, "time": 6000 + (i % 3) * 350,
                 "style": "adventure"}
        takes = [
            {"suffix": "on", "shaders": True, "moves": "adventure"},
            {"suffix": "off", "shaders": False, "moves": "adventure"},
        ]
        out.append({
            "id": "adventure-" + slug(biome), "name": what, "label": "survival adventure",
            "adventure": True, "place": place, "yaw": (i * 43 + 17) % 360 - 180,
            "takes": takes,
            "outputs": [
                single("on", "sword-shield-shaders", hook("adventure", i), "SURVIVAL | SWORD + SHIELD | SHADERS",
                       "Minecraft survival adventure with sword and shield (%s) - Java in a browser" % what),
                single("off", "sword-shield-vanilla", "Vanilla survival. Sword ready.", "SURVIVAL | SWORD + SHIELD | VANILLA",
                       "Vanilla Minecraft survival with sword and shield (%s)" % what),
                compare("off", "on", "shaders-comparison", "Same adventure.\nVanilla vs shaders.", "VANILLA", "SHADERS ON",
                        "Minecraft survival gameplay shaders comparison (%s)" % what),
            ],
        })
    return out


# ----------------------------------------------------------------- batches and jobs
def job_scenes(batch, job):
    if batch in (1, 2):
        start = ((batch - 1) * JOBS_PER_BATCH + job) * 8
        return onoff_scenes()[start:start + 8]
    if batch == 3:
        per = len(SEED_SPOTS)
        return seed_scenes()[job * per:(job + 1) * per]
    if batch == 4:
        v = variety_scenes()
        groups = [v[0:8], v[8:15], v[15:22], v[22:30], v[30:38]]
        return groups[job] if 0 <= job < len(groups) else []
    if batch == 5:
        v = adventure_scenes()
        return v[job * 2:(job + 1) * 2] if 0 <= job < 5 else []
    return []


def first_index(batch, job):
    """Number of the job's first scene minus one (file names start with it)."""
    if batch in (1, 2):
        return ((batch - 1) * JOBS_PER_BATCH + job) * 8
    if batch == 5:
        return 500 + job * 10
    return batch * 100 + job * 10


def job_seed(batch, job):
    if batch == 3:
        return SEEDS[job][0]
    if batch == 5:
        return str(2026120700 + job)
    return str(2026120600 + batch * 10 + job)


def take_shots(name, take, back):
    moves = take["moves"]
    s = [back, SHADERS_ON if take.get("shaders", True) else SHADERS_OFF]
    if "time" in take:
        s.append("cmd=/time set %d" % take["time"])
    s.append("wait=2;smooth=90,30;" + BEFORE.get(moves, "") + PRE.get(moves, "") + "statsreset;shot=" + name + "-start;rec=" + name + ";" + MOVES[moves]
             + ";shot=" + name + "-finish;recstop;stats=" + name + AFTER.get(moves, ""))
    s.append("js=('[TAKESCREEN] {} ' + ((String((w.__mc || {{}})['boot-state'] || '').match(/screen=\\S+/) "
             "|| ['screen=?'])[0]))".format(name))
    return s


def scene_shots(index, sc):
    tag = "mws{}".format(index)
    p = sc["place"]
    yaw = sc["yaw"]
    style = p.get("style", "pano")
    pitch = -12 if style == "skyline" else 0
    framed = "back" in p   # camera framed on a structure by goto (place_camera)
    # Teleport in spectator so the player cannot fall through chunks that are still
    # generating; settle until terrain stops changing, then place the camera.
    s = ["here;cmd=/gamemode spectator", LOUD]
    if sc.get("nether"):
        s.append("cmd=/execute in minecraft:the_nether run tp @s 0 120 0;wait=8")
    if "time" in p:
        s.append("cmd=/time set %d" % p["time"])
    if not sc.get("nether"):
        s.append("cmd=/weather %s" % p.get("weather", "clear"))
    if p.get("goto"):
        if p.get("abs"):
            opts = "abs=1,dy=3,yaw={},pitch=8".format(yaw)
        elif framed:
            opts = "back={},dy={},yaw={},fy={}".format(p["back"], p.get("dy", 24), yaw, p.get("fy", 4))
        else:
            opts = "back=0,dy=2,yaw={},fy=0".format(yaw)
        s.append("goto={}@{}".format(p["goto"], opts))
    s.append("settle=120")
    if not framed and not p.get("abs"):
        s.append("cmd={} {} {}".format(GROUND, yaw, pitch))
        if style == "skyline":
            s.append("cmd=/tp @s ~ ~20 ~ {} {}".format(yaw, pitch))
    s.append("wait=2;settle=60")
    survival = style in ("walk", "third", "adventure")
    if survival:
        s.append("cmd=/gamemode survival")
    if sc.get("chaos"):
        s.append("cmd=/difficulty normal;cmd=/effect give @s minecraft:resistance infinite 255 true")
    if sc.get("adventure"):
        s.append("cmd=/difficulty normal;cmd=/gamerule doMobSpawning false")
    # The marker keeps the camera's position and direction: every take starts from it.
    s.append("cmd=/summon minecraft:marker ~ ~ ~ {{Tags:['{}']}};cmd=/tp @e[tag={},limit=1] ~ ~ ~ ~ ~".format(tag, tag))
    s.append(QUIET)
    s.append("smooth=150,30;wait=1")
    back = "cmd=/execute at @e[tag={},limit=1] run tp @s ~ ~ ~ ~ ~;wait=2".format(tag)
    for take in sc["takes"]:
        s.extend(take_shots("{:03d}-{}-{}".format(index, sc["id"], take["suffix"]), take, back))
    if sc.get("chaos"):
        s.append("cmd=/kill @e[type=minecraft:creeper];cmd=/kill @e[type=minecraft:tnt];"
                 "cmd=/effect clear @s;cmd=/difficulty normal")
    if p.get("weather", "clear") != "clear":
        s.append("cmd=/weather clear")
    if sc.get("nether"):
        s.append("cmd=/execute in minecraft:overworld run tp @s 0 160 0;wait=4")
    s.append(SHADERS_ON)
    return ";".join(s)


def job_shots(batch, job):
    setup = ("cmd=/gamerule fall_damage false;cmd=/gamerule drowning_damage false;"
             "cmd=/gamerule advance_time false;cmd=/gamerule advance_weather false;"
             "cmd=/weather clear;wait=2")
    first = first_index(batch, job)
    return ";".join([setup] + [scene_shots(first + i + 1, sc) for i, sc in enumerate(job_scenes(batch, job))])


def all_scenes():
    out = []
    for b in (1, 2, 3, 4, 5):
        for j in range(JOBS_PER_BATCH):
            for i, sc in enumerate(job_scenes(b, j)):
                d = dict(sc, index=first_index(b, j) + i + 1, batch=b, job=j)
                out.append(d)
    return out


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "all"
    if mode == "all":
        print(json.dumps(all_scenes(), indent=1))
    elif mode == "list":
        for sc in job_scenes(int(sys.argv[2]), int(sys.argv[3])):
            print(sc["id"])
    elif mode == "seed":
        print(job_seed(int(sys.argv[2]), int(sys.argv[3])))
    elif mode == "shots":
        print(job_shots(int(sys.argv[2]), int(sys.argv[3])))
