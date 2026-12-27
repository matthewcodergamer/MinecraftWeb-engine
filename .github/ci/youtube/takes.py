"""The gameplay takes of the YouTube video: python3 takes.py url|shots|actions JOB.

Every take is real time and recorded from the live site. The steps are those of scripts/cdp.py.
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "..", "scripts"))
import shorts_plan as p

LIVE = "https://matthewcodergamer-minecraft-browser.static.hf.space/game.html"
VILLAGE = "4531747349467873992"
QUIET = "cmd=/stopsound @s music;cmd=/gamerule send_command_feedback false;wait=11"
LOUD = p.LOUD
G = p.GROUND

JOBS = {
    # name: (seed, game mode, picture scale)
    "loader": (None, None, 1), "chaos": ("2026120600", "creative", 0.8), "worlds": (VILLAGE, "creative", 0.8),
    "dims": ("4833034338", "creative", 0.8), "proof": (VILLAGE, "creative", 1), "window": (VILLAGE, "creative", 1),
    "chaos2": ("2026120600", "creative", 0.8), "dragon2": ("4833034338", "creative", 0.8),
    "proof2": (VILLAGE, "creative", 0.8), "world2": (VILLAGE, "creative", 0.8),
    "village3": (VILLAGE, "creative", 0.8), "nether3": ("4833034338", "creative", 0.8), "basics3": ("2026120600", "creative", 0.8),
    "elytra4": (VILLAGE, "creative", 0.8),
}


def url(job):
    seed, mode, scale = JOBS[job]
    u = LIVE + "?tutorial=0&pacing=unlocked&adaptive=0&rd=6&shaders=%d&scale=%s" % (0 if job in ("loader", "proof") else 1, scale)
    if seed:
        u += "&seed=%s&name=TheVideo&type=normal&mode=%s&commands=1" % (seed, mode)
    return u


def take(name, steps, before=""):
    return ("cmd=/stopsound @s music;wait=1;smooth=30,30;" + before + "statsreset;rec=" + name + ";" + steps + ";recstop;stats=" + name)


SETUP = ("wait=8;cmd=/gamerule fall_damage false;cmd=/gamerule drowning_damage false;cmd=/gamerule advance_time false;"
         "cmd=/gamerule advance_weather false;cmd=/weather clear;cmd=/time set 3000;wait=2")


def stand(goto, yaw, pitch=0, time=3000, mode="survival"):
    """On the ground at a place, with the chunks built and the chat gone."""
    return ";".join(["here;cmd=/gamemode spectator", LOUD, "cmd=/time set %d" % time,
                     "goto=%s@back=0,dy=2,yaw=%d,fy=0" % (goto, yaw) if goto else "wait=0",
                     "settle=90", "cmd=%s %s %s" % (G, yaw, pitch), "wait=2;settle=40", "cmd=/gamemode " + mode, QUIET, "smooth=90,30"])


def mark(tag):
    return "cmd=/summon minecraft:marker ~ ~ ~ {Tags:['%s']};cmd=/tp @e[tag=%s,limit=1] ~ ~ ~ ~ ~" % (tag, tag)


def back(tag):
    return "cmd=/execute at @e[tag=%s,limit=1] run tp @s ~ ~ ~ ~ ~;wait=2" % tag


def swings(n, gap=0.55):
    return ";".join(["btn=left90;wait=%s" % gap] * n)


def give(item, slot="weapon.mainhand", n=1):
    return "cmd=/item replace entity @s %s with minecraft:%s %d" % (slot, item, n)


CENTER = "cmd=/execute align xz run tp @s ~0.5 ~ ~0.5 %s %s"
CLEAR = "cmd=/kill @e[type=!minecraft:player,type=!minecraft:marker]"
RES = "cmd=/effect give @s minecraft:resistance infinite 255 true"


def ahead(tag, blocks):
    """Moves a marker (and the player) along its direction, on the ground."""
    return ("cmd=/execute at @e[tag=%s,limit=1] positioned ^ ^ ^%d positioned over motion_blocking_no_leaves run tp @e[tag=%s,limit=1] ~ ~ ~;wait=1;%s;settle=30"
            % (tag, blocks, tag, back(tag)))


def chaos():
    s = [SETUP, stand("biome:minecraft:sunflower_plains|biome:minecraft:plains|biome:minecraft:meadow", 90), CENTER % (90, 0), RES,
         "cmd=/effect give @s minecraft:strength infinite 2 true;cmd=/difficulty normal", mark("a")]
    # A pile of TNT lit with flint and steel: 4 s of fuse to back away from it.
    pile = "cmd=/fill ~-7 ~ ~-1 ~-5 ~2 ~1 minecraft:tnt;wait=0.5"
    light = "wait=0.8;down=KeyW;wait=0.55;up=KeyW;pan=0,8,0.4;wait=0.5;btn=right90;wait=0.4;down=KeyS;wait=2.4;up=KeyS;pan=0,-8,0.6;wait=6"
    s += [give("flint_and_steel"), pile, "fx=1", take("tnt-1", light), CLEAR, ahead("a", -40), "fx=0", give("flint_and_steel"), pile, take("tnt-0", light), CLEAR]
    s += [ahead("a", -40), give("diamond_sword"), give("shield", "weapon.offhand")]
    husks = "".join("cmd=/summon minecraft:husk ^%d ^ ^%d;" % xz for xz in ((-2, 12), (1, 13), (3, 15), (-4, 16), (0, 18)))
    for fx in (1, 0):
        s += [back("a"), "fx=%d" % fx, take("fight-%d" % fx, "wait=1;btn=right900;wait=1.2;" + swings(7) + ";pan=-14,0,1;" + swings(5) + ";pan=22,0,1.4;" + swings(7), husks), CLEAR]
    s += [back("a"), "fx=1", take("creeper-1", p.MOVES["creeper"], p.PRE["creeper"]), CLEAR, ahead("a", -40)]
    s += ["cmd=/time set 14200;cmd=/weather thunder;wait=8", back("a"),
          take("storm-1", "pan=7,0,14;wait=14", "cmd=/summon minecraft:lightning_bolt ^4 ^ ^26;"), "cmd=/weather clear"]
    return s


def worlds():
    s = [SETUP, "here;cmd=/gamemode spectator", "cmd=/time set 4500;at=25,575@back=34,dy=20,yaw=30,fy=5;settle=120", QUIET, "smooth=90,30"]
    s += ["fx=1;key=F1;wait=1", take("village-air", "down=KeyW;pan=5,0,12;wait=4;up=KeyW;wait=8"), "key=F1", LOUD]
    s += ["cmd=/time set 5000;at=25,575@back=0,dy=2,yaw=30,fy=0;cmd=%s 30 -2;wait=2;settle=40;cmd=/gamemode survival" % G, give("iron_sword"), QUIET, mark("v")]
    s += ["key=F5;wait=0.5", take("village-third", "down=KeyW;down=ControlLeft;pan=8,0,14;tap=Space;wait=2;tap=Space;wait=2;tap=Space;wait=2;tap=Space;wait=2;tap=Space;wait=2;wait=4;up=ControlLeft;up=KeyW"),
          "key=F5;wait=0.3;key=F5", back("v"), take("village-walk", "down=KeyW;pan=8,0,3;wait=3;pan=4,0,3;wait=3;tap=Space;pan=8,0,3;wait=3;up=KeyW;pan=-20,0,2;wait=2.5")]
    s += [back("v"), CENTER % (30, 4), "cmd=/summon minecraft:villager ^ ^ ^2 {NoAI:1b,Rotation:[210f,0f],VillagerData:{profession:'minecraft:farmer',level:2,type:'minecraft:plains'}}",
          "cmd=/give @s minecraft:wheat 64;cmd=/give @s minecraft:emerald 32", take("trade", "wait=1.5;btn=right90;wait=6"), "key=Escape;wait=1", LOUD]
    for i, t in enumerate((5200, 12200)):
        s += ["here;cmd=/gamemode spectator;cmd=/time set %d" % t, "goto=biome:minecraft:cherry_grove@back=30,dy=%d,yaw=%d,fy=6;settle=120" % (14 + 6 * i, 40), QUIET, "smooth=90,30;key=F1;wait=1;fx=0;wait=1",
              take("shaders-%d" % i, "pan=2.5,0,16;wait=3.5;fx=1;wait=4.5;fx=0;wait=1.6;fx=1;wait=6"), "key=F1", LOUD]
    s += ["cmd=/time set 5000;goto=biome:minecraft:warm_ocean|biome:minecraft:lukewarm_ocean@back=6,dy=-5,yaw=30,fy=0;settle=90;cmd=/effect give @s minecraft:night_vision infinite 0 true", QUIET,
          "key=F1;wait=1", take("reef", "down=KeyW;pan=6,1,10;wait=4;up=KeyW;wait=6"), "key=F1", LOUD, "cmd=/effect clear @s"]
    s += ["cmd=/time set 3500;cmd=/gamemode spectator;at=25,575@back=0,dy=40,yaw=30,fy=0;settle=120;cmd=/gamemode survival",
          give("elytra", "armor.chest"), give("firework_rocket", n=64), RES, QUIET, mark("e")]
    up = "cmd=/effect give @s minecraft:slow_falling 4 0 true;cmd=/execute at @e[tag=e,limit=1] run tp @s ~ ~%d ~ 0 %d;wait=0.5;"
    # One loop off camera builds the chunks along the path.
    s += [up % (60, 6) + "tap=Space;pan=20,0,30;wait=30"]
    for k, view, high in ((1, "", 40), (2, "key=F5;wait=0.3;", 45)):
        s += [up % (high, 5) + view + "statsreset;rec=elytra-%d;tap=Space;wait=0.5;btn=right90;pan=20,0,16;wait=7;btn=right90;wait=9;recstop;stats=elytra-%d" % (k, k)]
        s += ["cmd=/execute at @e[tag=e,limit=1] run tp @s ~ ~ ~;wait=2"]
    return s


def dims():
    s = [SETUP]
    sword = [give("netherite_sword"), give("shield", "weapon.offhand"), "cmd=/effect give @s minecraft:fire_resistance infinite 0 true", RES]
    s += ["cmd=/gamemode spectator", LOUD, "cmd=/execute in minecraft:the_end run tp @s 40 90 40 135 8;wait=25;settle=60", QUIET, "fx=0"]
    dragon = "@e[type=minecraft:ender_dragon,limit=1]"
    hover = "cmd=/data merge entity %s {DragonPhase:10};wait=1.5;cmd=/execute at %s run tp @s ^%d ^%d ^%d facing entity %s;"
    face, face2 = hover % (dragon, dragon, 9, 4, -20, dragon), hover % (dragon, dragon, -12, 1, 22, dragon)
    far = "cmd=/data merge entity %s {DragonPhase:0};cmd=/tp @s 34 92 34 facing 0 78 0;wait=2;" % dragon
    s += [take("dragon-far", "pan=-6,0,14;wait=14", far), "key=F1;wait=1", take("dragon-a", "pan=1,0,9;wait=9", face), take("dragon-b", "pan=-1,0,9;wait=9", face2),
          "fx=1;wait=2", take("dragon-fx", "pan=1,0,9;wait=9", face), "fx=0"]
    s += ["cmd=/tp @s 22 74 22 facing 0 76 0;wait=2;cmd=/data merge entity %s {DragonPhase:0};cmd=/damage %s 900 minecraft:player_attack by @s" % (dragon, dragon),
          "statsreset;rec=dragon-death;wait=42;recstop;stats=dragon-death", "key=F1"]
    for i, (where, yaw) in enumerate((("biome:minecraft:crimson_forest", 40), ("structure:minecraft:fortress", 120), ("biome:minecraft:nether_wastes", 60))):
        s += [LOUD, "here;cmd=/gamemode spectator;cmd=/execute in minecraft:the_nether run tp @s 0 120 0;wait=6",
              "goto=%s@abs=1,dy=1,yaw=%d,pitch=4;settle=90;cmd=/gamemode survival" % (where, yaw)] + sword + [QUIET, "fx=%d" % (i % 2),
              take("nether-%d" % i, "pan=8,0,2;wait=2;down=KeyW;pan=-7,0,4;wait=3;tap=Space;wait=2;tap=Space;wait=2;up=KeyW;pan=20,-2,3;wait=3.5")]
    return s


def proof():
    s = [SETUP, stand("biome:minecraft:meadow|biome:minecraft:plains", 90), CENTER % (90, 0), mark("p")]
    s += [take("f3", "key=F3;pan=6,0,9;wait=9;key=F3")]
    s += ["cmd=/gamemode creative;wait=1", back("p"), take("commands", "wait=0.6;cmd=/time set midnight;wait=1.6;cmd=/summon minecraft:lightning_bolt ^ ^ ^14;wait=1.6;cmd=/time set day;wait=1.6")]
    s += [take("inventory", "wait=0.6;char=e;wait=2.5;" + ";".join(["js=(w.__mcSDL.injectWheel(0,-1),1);wait=0.35"] * 8) + ";wait=1"), "key=Escape;wait=1;cmd=/gamemode survival"]
    # A tree three blocks ahead, cut from the ground up.
    s += [back("p"), "cmd=/place feature minecraft:oak ~-3 ~ ~", give("iron_axe"), "cmd=/tp @s ~ ~ ~ 90 24",
          take("chop", "wait=0.4;btn=left700;wait=1;pan=0,-42.6,0.5;wait=0.6;btn=left700;wait=1;pan=0,-44,0.5;wait=0.6;btn=left700;wait=1;pan=0,-35,0.5;wait=0.6;btn=left700;wait=1.1;pan=0,50,1;down=KeyW;wait=1.2;up=KeyW;wait=0.5")]
    # A pillar, one jump and one block at a time.
    s += [ahead("p", -20), give("oak_planks", n=64), "cmd=/tp @s ~ ~ ~ 90 88", take("pillar", ";".join(["tap=Space;wait=0.27;btn=right90;wait=0.55"] * 7) + ";pan=30,-60,1.4;wait=2.5")]
    # Diamonds at the end of a torch-lit tunnel.
    s += ["cmd=/gamemode creative;cmd=/execute at @e[tag=p,limit=1] align xz run tp @s ~0.5 -52 ~0.5 90 2;wait=4",
          "cmd=/fill ~-7 ~-1 ~-2 ~2 ~3 ~2 minecraft:deepslate;cmd=/fill ~-6 ~ ~-1 ~1 ~2 ~1 minecraft:air;cmd=/fill ~-7 ~ ~ ~-7 ~1 ~ minecraft:deepslate_diamond_ore",
          "cmd=/setblock ~-7 ~1 ~1 minecraft:deepslate_diamond_ore;cmd=/setblock ~-3 ~1 ~-1 minecraft:wall_torch[facing=south];cmd=/setblock ~-5 ~1 ~1 minecraft:wall_torch[facing=north]",
          give("diamond_pickaxe"), "cmd=/gamemode survival;wait=2;settle=30", take("diamonds", "wait=0.6;down=KeyW;wait=0.95;up=KeyW;wait=0.3;btn=left1500;wait=1.8;pan=0,30,0.7;wait=0.8;btn=left1500;wait=1.8;pan=0,-24,0.5;down=KeyW;wait=0.8;up=KeyW;wait=1")]
    s += ["cmd=/time set 12300;cmd=/gamemode survival", back("p"), "settle=40;key=F5;wait=0.5", take("third", "down=KeyW;down=ControlLeft;pan=6,0,8;wait=2;tap=Space;wait=2;tap=Space;wait=2;tap=Space;wait=2;up=ControlLeft;up=KeyW;wait=0.5"), "key=F5;wait=0.3;key=F5"]
    return s


# Open ground around the player: a strip of grass, 44 blocks ahead (west), 14 behind.
ARENA = "cmd=/fill ~-44 ~ ~-13 ~14 ~8 ~13 minecraft:air;cmd=/fill ~-44 ~-1 ~-13 ~14 ~-1 ~13 minecraft:grass_block;cmd=/kill @e[type=minecraft:item];wait=2;settle=20"
RECIPES = "cmd=/recipe give @s *;cmd=/gamerule block_drops false"


def chaos2():
    s = [SETUP, RECIPES, stand("biome:minecraft:sunflower_plains|biome:minecraft:plains|biome:minecraft:meadow", 90), CENTER % (90, 0), RES,
         "cmd=/effect give @s minecraft:strength infinite 2 true;cmd=/difficulty normal", mark("a")]
    pile = "cmd=/fill ~-7 ~ ~-1 ~-5 ~2 ~1 minecraft:tnt;wait=0.5"
    light = "wait=0.8;down=KeyW;wait=0.5;up=KeyW;wait=0.2;btn=right90;wait=0.4;down=KeyS;wait=2.6;up=KeyS;wait=6"
    s += [ARENA, give("flint_and_steel"), pile, "wait=6", "fx=1", take("tnt-1", light), CLEAR, ahead("a", -70), CENTER % (90, 0), mark("a2"), "cmd=/kill @e[tag=a]", ARENA]
    s += [give("diamond_sword"), give("shield", "weapon.offhand"), "wait=8"]
    husks = "".join("cmd=/summon minecraft:husk ^%d ^ ^%d;" % xz for xz in ((-2, 14), (1, 15), (3, 17), (-4, 18), (0, 20), (2, 22)))
    for fx in (1, 0):
        s += [back("a2"), "fx=%d" % fx, take("fight-%d" % fx, "wait=1;btn=right900;wait=1.2;" + swings(7) + ";pan=-14,0,1;" + swings(5) + ";pan=22,0,1.4;" + swings(7), husks), CLEAR]
    s += [back("a2"), "fx=1", take("creeper-1", "pan=2,0,3;wait=3;pan=-3,1,4;wait=4;wait=3", "cmd=/summon minecraft:creeper ^ ^ ^10;cmd=/summon minecraft:creeper ^3 ^ ^14 {powered:1b};"), CLEAR]
    s += [ahead("a2", -70), CENTER % (90, 0), mark("a3"), ARENA, give("flint_and_steel"), "wait=8;cmd=/fill ~-14 ~ ~-4 ~-5 ~3 ~4 minecraft:tnt;fx=0", take("tnt-big", light + ";wait=4"), CLEAR]
    s += ["cmd=/time set 11500;cmd=/weather thunder;wait=8", back("a2"), "fx=1",
          take("storm-1", "pan=7,-0.5,12;wait=12", "cmd=/summon minecraft:lightning_bolt ^4 ^ ^26;"), "cmd=/weather clear"]
    return s


def dragon2():
    dragon = "@e[type=minecraft:ender_dragon,limit=1]"
    s = [SETUP, RECIPES, "cmd=/gamemode spectator", LOUD, "cmd=/execute in minecraft:the_end run tp @s 40 90 40 135 8;wait=25;settle=60", QUIET, "fx=0;key=F1;wait=1"]
    hover = "cmd=/data merge entity %s {DragonPhase:10};wait=1;cmd=/execute at %s run tp @s ^%d ^%d ^%d facing entity %s;"
    for i, (a, b, c) in enumerate(((7, 3, -17), (-9, 0, -15), (0, 9, -24))):
        s += ["fx=%d" % (i == 2), take("dragon-%d" % i, "pan=1,0,6;wait=6.5", hover % (dragon, dragon, a, b, c, dragon))]
    s += ["fx=0;cmd=/data merge entity %s {DragonPhase:3};wait=6" % dragon, take("dragon-land", "wait=12", "cmd=/tp @s 17 72 17 facing 0 68 0;")]
    s += ["cmd=/tp @s 20 73 20 facing 0 74 0;wait=2;key=F1;cmd=/damage %s 900 minecraft:player_attack by @s" % dragon, "statsreset;rec=dragon-death;wait=34;recstop;stats=dragon-death"]
    return s


def proof2():
    s = [SETUP, RECIPES, stand("biome:minecraft:meadow|biome:minecraft:plains", 90), CENTER % (90, 0), "cmd=/fill ~-14 ~ ~-7 ~4 ~9 ~7 minecraft:air;cmd=/fill ~-14 ~-1 ~-7 ~4 ~-1 ~7 minecraft:grass_block", mark("p"), "fx=1"]
    s += ["cmd=/place feature minecraft:oak ~-3 ~ ~;cmd=/fill ~-3 ~ ~ ~-3 ~3 ~ minecraft:oak_log", give("iron_axe"), "cmd=/tp @s ~ ~ ~ 90 24;wait=11",
          take("chop", "wait=0.4;btn=left750;wait=1;pan=0,-42.6,0.5;wait=0.6;btn=left750;wait=1;pan=0,-44,0.5;wait=0.6;btn=left750;wait=1;pan=0,-35,0.5;wait=0.6;btn=left750;wait=1.1;pan=0,40,1;down=KeyW;wait=1.2;up=KeyW;wait=0.5")]
    s += [back("p"), "cmd=/fill ~-14 ~ ~-7 ~4 ~9 ~7 minecraft:air", give("oak_planks", n=64), "cmd=/tp @s ~ ~ ~ 90 88;wait=1", take("pillar", ";".join(["tap=Space;wait=0.27;btn=right90;wait=0.6"] * 8) + ";pan=25,-62,1.4;wait=3")]
    s += ["cmd=/gamemode creative", back("p"), take("inventory", "wait=0.6;char=e;wait=2.2;" + ";".join(["js=(w.__mcSDL.injectWheel(0,-1),1);wait=0.3"] * 10) + ";wait=1"), "key=Escape;wait=1"]
    s += [take("commands", "wait=0.4;cmd=/time set midnight;wait=1.2;cmd=/time set day;wait=1.2;cmd=/summon minecraft:lightning_bolt ~-12 ~ ~;wait=2.5"), "wait=8"]
    s += ["cmd=/execute at @e[tag=p,limit=1] align xz run tp @s ~0.5 -52 ~0.5 90 2;wait=4",
          "cmd=/fill ~-8 ~-1 ~-2 ~2 ~3 ~2 minecraft:deepslate;cmd=/fill ~-6 ~ ~-1 ~1 ~2 ~1 minecraft:air;cmd=/fill ~-7 ~ ~ ~-7 ~1 ~ minecraft:deepslate_diamond_ore",
          "cmd=/setblock ~-7 ~1 ~1 minecraft:deepslate_diamond_ore;cmd=/setblock ~-3 ~1 ~-1 minecraft:wall_torch[facing=south];cmd=/setblock ~-5 ~1 ~1 minecraft:wall_torch[facing=north]",
          "cmd=/gamerule block_drops true", give("diamond_pickaxe"), "cmd=/gamemode survival;wait=8;settle=30",
          take("diamonds", "wait=0.6;down=KeyW;wait=0.95;up=KeyW;wait=0.3;btn=left1500;wait=1.8;pan=0,30,0.7;wait=0.8;btn=left1500;wait=1.8;pan=0,-24,0.5;down=KeyW;wait=0.8;up=KeyW;wait=1")]
    return s


def world2():
    """The village on foot, a trade, and the shader switch, from a cleared spot."""
    s = [SETUP, RECIPES, "here;cmd=/gamemode spectator", "cmd=/time set 5000;at=25,575@back=0,dy=2,yaw=30,fy=0;cmd=%s 30 -2;wait=2;settle=60;cmd=/gamemode survival" % G, CENTER % (30, 0), mark("v"),
         "cmd=/summon minecraft:villager ^ ^ ^2.2 {NoAI:1b,Rotation:[210f,0f],VillagerData:{profession:'minecraft:farmer',level:2,type:'minecraft:plains'}}",
         "cmd=/give @s minecraft:wheat 64;cmd=/give @s minecraft:emerald 32", QUIET, "fx=1", take("trade", "wait=1.5;btn=right90;wait=6"), "key=Escape;wait=1;cmd=/kill @e[type=minecraft:villager,distance=..4]"]
    for i, yaw in enumerate((30, 120, 210, 300)):
        s += ["cmd=/tp @s ~ ~ ~ %d 0;wait=1" % yaw, take("village-%d" % i, "down=KeyW;pan=6,0,5;wait=2;tap=Space;wait=2;tap=Space;wait=1.5;up=KeyW;pan=-12,0,2;wait=2"), back("v")]
    return s


SAFE = "cmd=/gamerule immediate_respawn true;%s;cmd=/effect give @s minecraft:fire_resistance infinite 0 true" % RES
ROOM = "cmd=/fill ~-3 ~ ~-3 ~3 ~3 ~3 minecraft:air;cmd=/fill ~-3 ~-1 ~-3 ~3 ~-1 ~3 minecraft:%s"
AROUND = "pan=26,0,14;wait=14"


def village3():
    """A real village: from the air, on foot, a trade, shaders off and on, and a flight over it."""
    s = [SETUP, RECIPES, SAFE, "here;cmd=/gamemode spectator;cmd=/time set 4000",
         "goto=structure:#minecraft:village@back=46,dy=22,yaw=45,fy=0,timeout=200;settle=120", QUIET, "smooth=90,30;fx=1;key=F1;wait=1",
         take("village-air", "down=KeyW;pan=4,0,12;wait=5;up=KeyW;wait=7"), "wait=1",
         take("village-switch", "pan=3,0,16;wait=3.5;fx=0;wait=3;fx=1;wait=3;fx=0;wait=2;fx=1;wait=4"), "key=F1", LOUD]
    s += ["goto=structure:#minecraft:village@back=0,dy=2,yaw=0,fy=0,timeout=200;settle=60;cmd=%s 0 0;wait=2" % G, CENTER % (0, 0), ROOM % "grass_block", "cmd=/gamemode survival",
          "cmd=/tp @s ~ ~ ~ 0 0", mark("v"), "cmd=/kill @e[type=minecraft:item]", QUIET, "smooth=90,30", take("village-around", AROUND), back("v")]
    for i in range(4):
        s += ["cmd=/tp @s ~ ~ ~ %d 0;wait=1" % (i * 90), take("village-walk-%d" % i, "wait=0.3;down=KeyW;" + "wait=0.8;tap=Space;" * 6 + "up=KeyW;wait=1"), back("v")]
    s += [back("v"), give("elytra", "armor.chest"), give("firework_rocket", n=64), QUIET]
    for k, view, high, yaw in ((1, "", 34, 0), (2, "key=F5;wait=0.3;", 40, 180), (3, "", 30, 90)):
        s += ["cmd=/effect give @s minecraft:slow_falling 5 0 true;cmd=/execute at @e[tag=v,limit=1] run tp @s ~ ~%d ~ %d 6;wait=0.6" % (high, yaw),
              view + "statsreset;rec=elytra-%d;wait=0.3;tap=Space;wait=0.5;btn=right90;pan=9,0,16;wait=6;btn=right90;wait=8;recstop;stats=elytra-%d" % (k, k)]
        s += ["cmd=/execute at @e[tag=v,limit=1] run tp @s ~ ~ ~;wait=2" + (";key=F5;wait=0.3;key=F5" if view else "")]
    s += [back("v"), "cmd=/tp @s ~ ~ ~ 0 6;cmd=/item replace entity @s armor.chest with minecraft:air;wait=1", "cmd=/summon minecraft:villager ~ ~ ~2.4 {NoAI:1b,Rotation:[180f,0f],VillagerData:{profession:'minecraft:farmer',level:2,type:'minecraft:plains'}}",
          "cmd=/give @s minecraft:wheat 64;cmd=/give @s minecraft:emerald 32", take("trade", "wait=1.6;btn=right90;wait=6")]
    return s


def nether3():
    s = [SETUP, RECIPES, SAFE, "here;cmd=/gamemode spectator"]
    for i, biome in enumerate(("crimson_forest", "warped_forest", "nether_wastes")):
        s += [LOUD, "cmd=/execute in minecraft:the_nether run tp @s %d 100 %d;wait=8" % (i * 60, i * 60),
              "goto=biome:minecraft:%s@abs=1,dy=1,yaw=0,pitch=0,timeout=120;settle=60;cmd=/spreadplayers ~ ~ 0 30 under 90 false @s;wait=3;settle=60" % biome,
              "cmd=/tp @s ~ ~1 ~ 0 0;wait=1", mark("n%d" % i), QUIET, "fx=1;key=F1;smooth=90,30", take("nether-%d" % i, AROUND), "key=F1"]
        s += [CENTER % (0, 0), ROOM % ("crimson_nylium" if i == 0 else "warped_nylium" if i == 1 else "netherrack"), SAFE, give("netherite_sword"), give("shield", "weapon.offhand"),
              "cmd=/gamemode survival;wait=2;smooth=90,30", mark("m%d" % i)]
        for d in (0, 90, 180):
            s += [back("m%d" % i), "cmd=/tp @s ~ ~ ~ %d 2;wait=1" % d, take("nether-%d-walk-%d" % (i, d), "wait=0.3;down=KeyW;" + "wait=0.8;tap=Space;" * 6 + "up=KeyW;pan=20,0,1.5;wait=2")]
        s += ["cmd=/gamemode spectator;wait=1"]
    return s


def basics3():
    s = [SETUP, take("commands", "wait=0.6;cmd=/time set midnight;wait=2;cmd=/time set day;wait=2"), RECIPES, SAFE,
         stand("biome:minecraft:sunflower_plains|biome:minecraft:plains|biome:minecraft:meadow", 90, 0, 2500), CENTER % (90, 0), ARENA, "cmd=/tp @s ~ ~ ~ 90 0", mark("b"), "fx=1"]
    s += ["cmd=/fill ~-5 ~3 ~-2 ~-1 ~4 ~2 minecraft:oak_leaves;cmd=/fill ~-4 ~5 ~-1 ~-2 ~6 ~1 minecraft:oak_leaves;cmd=/fill ~-3 ~ ~ ~-3 ~4 ~ minecraft:oak_log", give("iron_axe"), "cmd=/tp @s ~ ~ ~ 90 24;wait=11",
          take("chop", "wait=0.4;btn=left750;wait=1;pan=0,-42.6,0.5;wait=0.6;btn=left750;wait=1;pan=0,-44,0.5;wait=0.6;btn=left750;wait=1;pan=0,-35,0.5;wait=0.6;btn=left750;wait=1.1;pan=0,30,1;wait=1.2")]
    s += [back("b"), ARENA, give("diamond_sword"), give("shield", "weapon.offhand"), "cmd=/effect give @s minecraft:strength infinite 2 true;cmd=/difficulty normal;cmd=/time set 11200;wait=2"]
    husks = "".join("cmd=/summon minecraft:husk ~%d ~ ~%d;" % xz for xz in ((-9, 0), (-10, 2), (-11, -2), (-13, 1), (-14, -1), (-16, 0)))
    s += [take("fight", "wait=1.5;" + swings(26, 0.52), husks), CLEAR, back("b")]
    s += ["key=F5;wait=0.5", take("fight-third", "wait=1.5;" + swings(22, 0.52), husks), CLEAR, back("b"),
          take("run-third", "down=KeyW;down=ControlLeft;" + "wait=1;tap=Space;" * 7 + "up=ControlLeft;up=KeyW;wait=1"), "key=F5;wait=0.3;key=F5"]
    s += [LOUD, "here;cmd=/gamemode spectator;cmd=/time set 11900", "goto=biome:minecraft:beach|biome:minecraft:river|biome:minecraft:ocean@back=6,dy=3,yaw=90,fy=0,timeout=120;settle=90", QUIET,
          "cmd=/tp @s ~ ~ ~ 90 4;key=F1;wait=1;smooth=90,30", take("water", AROUND), take("water-switch", "pan=3,0,14;wait=3;fx=0;wait=2.5;fx=1;wait=3;fx=0;wait=2;fx=1;wait=3"), "key=F1"]
    return s


def elytra4():
    """Off a platform high above a village: run, jump, open the wings, rockets."""
    s = [SETUP, RECIPES, SAFE, "fx=1", "cmd=/give @s minecraft:firework_rocket 1"]
    for k, (yaw, view) in enumerate(((45, ""), (135, ""), (225, "key=F5;wait=0.3;"), (315, ""))):
        s += [LOUD, "here;cmd=/gamemode spectator;cmd=/time set %d" % (4000 if k != 2 else 10800),
              "goto=structure:#minecraft:village@back=70,dy=44,yaw=%d,fy=0,timeout=200;settle=120" % yaw,
              "cmd=/fill ~-1 ~-1 ~-1 ~1 ~-1 ~1 minecraft:spruce_planks", CENTER % (yaw, 8), "cmd=/gamemode survival",
              give("elytra", "armor.chest"), give("firework_rocket", n=64), QUIET, "smooth=90,30", view + "wait=0.5",
              take("flight-%d" % k, "wait=0.6;down=KeyW;wait=0.22;tap=Space;wait=0.45;tap=Space;wait=0.2;tap=Space;wait=0.2;tap=Space;up=KeyW;wait=0.3;btn=right90;pan=8,6,3;wait=3.2;btn=right90;pan=-10,-12,4;wait=5;btn=right90;wait=5")]
        if view:
            s += ["key=F5;wait=0.3;key=F5;wait=0.3"]
    return s


MARK = "js=(console.log('[MARK] %s ' + (Date.now() / 1000)), 1)"


def window():
    """Filmed from outside, so every scene leaves a time mark in the log."""
    s = ["js=(w.history.replaceState(null, '', w.location.pathname), w.top.history.replaceState(null, '', '/'), 1)", SETUP, "here;cmd=/gamemode spectator", "cmd=/time set 4500;at=25,575@back=34,dy=18,yaw=30,fy=5;settle=120", QUIET, "smooth=60,30"]
    s += ["fx=1;key=F1;wait=2", MARK % "fly", "down=KeyW;pan=4,0,14;wait=5;up=KeyW;wait=9", MARK % "fly-end", "key=F1", LOUD]
    s += ["cmd=/time set 5000;at=25,575@back=0,dy=2,yaw=30,fy=0;cmd=%s 30 -2;wait=2;settle=40;cmd=/gamemode survival" % G, give("diamond_sword"), give("shield", "weapon.offhand"), QUIET, "smooth=60,30"]
    s += [MARK % "walk", "down=KeyW;pan=8,0,12;wait=4;tap=Space;wait=2;tap=Space;wait=2;tap=Space;wait=2;up=KeyW;wait=2", MARK % "walk-end"]
    s += [MARK % "shaders", "fx=0;wait=2.5;fx=1;wait=2.5;fx=0;wait=2;fx=1;wait=3", MARK % "shaders-end", "cmd=/gamemode creative;wait=11"]
    s += [MARK % "inventory", "char=e;wait=4;key=Escape;wait=1;key=Escape;wait=3", MARK % "pause-end"]
    return s


def shots(job):
    if job == "loader":
        done = "js=(console.log('[READYWALL] ' + (Date.now() / 1000)), 1);wait=6;pan=12,0,4;wait=4.5;recstop"
        net = "js=('[NET] ' + JSON.stringify([w.top, w].map(x => x.performance.getEntriesByType('resource').map(e => [e.name.replace(/.*\\//, '').slice(0, 60), e.transferSize, e.encodedBodySize, Math.round(e.duration)]).filter(e => e[2] > 200000))))"
        return done + ";" + net
    return ";".join({"chaos": chaos, "worlds": worlds, "dims": dims, "proof": proof, "window": window, "chaos2": chaos2, "dragon2": dragon2, "proof2": proof2, "world2": world2, "village3": village3, "nether3": nether3, "basics3": basics3, "elytra4": elytra4}[job]())


def actions(job):
    brain = "document.getElementById('mc-brain').contentWindow"
    if job != "loader":
        return "wait=window.__mc && document.body.classList.contains('java-ui')"
    ready = ("wait=window.__mc && document.body.classList.contains('java-ui');wait=(function(w){ if (!w) return false; var b = String((w.__mc || {})['boot-state'] || '');"
             " return b.indexOf('screen=net.minecraft.client.gui.screens.TitleScreen') >= 0 && b.indexOf('loadFinished=true') >= 0 && ((w.__mcWebGPU || {}).frame || 0) > 10; })(%s)" % brain)
    rec = ("wait=(function(w){ if (!w || !w.__mcWebGPU || !w.__mcWebGPU.startRecording) return false; if (!w.__mwRec) { w.__mwRec = w.__mcWebGPU.startRecording({ fps: 60 });"
           " console.log('[RECWALL] ' + (Date.now() / 1000) + ' ' + JSON.stringify(w.__mwRec)); } return true; })(%s)" % brain)
    create = "wait=(function(w){ return String((w.__mc || {})['screen-buttons'] || '').indexOf('CreateWorldScreen') >= 0; })(%s)" % brain
    return ";".join([ready, rec, "pause=2;castoff;pause=3;click=Singleplayer@TitleScreen", create,
                     "pause=2;cycle=Allow Cheats|Allow Cheats: ON;pause=1;click=Create New World@CreateWorldScreen"])


if __name__ == "__main__":
    print({"url": url, "shots": shots, "actions": actions}[sys.argv[1]](sys.argv[2]))
