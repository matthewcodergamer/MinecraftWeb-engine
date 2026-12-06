#!/usr/bin/env python3
"""Scene plan for the YouTube Shorts batches (shorts-batch.yml).

Each scene is filmed twice from the same marked spot and camera path: once with
the Complementary Shaders Reimagined port on, once with shaders off. make_shorts.py
turns every scene into three vertical Shorts: shaders ON, shaders OFF, and an
OFF -> ON wipe.

  python3 scripts/shorts_plan.py shots BATCH JOB   -> cdp.py --shots string for that job
  python3 scripts/shorts_plan.py list  BATCH JOB   -> the scene ids of that job, one per line
  python3 scripts/shorts_plan.py all               -> every scene as JSON (for titles)

Styles (all real time, about 22 s per take):
  walk      first person survival with HUD: glance, walk, hop, sprint-jump, turn around
  third     third person (F5) walk with a slow turn
  pano      standing cinematic: HUD hidden, slow 300 degree turn
  skyline   20 blocks up, HUD hidden, slow turn with a gentle tilt
"""
import json, sys

BIOMES = [
    ("cherry_grove", "Cherry Grove"),
    ("meadow", "Meadow"),
    ("sunflower_plains", "Sunflower Plains"),
    ("flower_forest", "Flower Forest"),
    ("old_growth_birch_forest", "Birch Forest"),
    ("dark_forest", "Dark Forest"),
    ("jungle", "Jungle"),
    ("bamboo_jungle", "Bamboo Jungle"),
    ("desert", "Desert"),
    ("badlands", "Badlands"),
    ("savanna", "Savanna"),
    ("snowy_plains", "Snowy Plains"),
    ("ice_spikes", "Ice Spikes"),
    ("jagged_peaks", "Mountains"),
    ("old_growth_spruce_taiga", "Giant Taiga"),
    ("mangrove_swamp", "Mangrove Swamp"),
    ("pale_garden", "Pale Garden"),
    ("stony_peaks", "Stony Peaks"),
    ("warm_ocean", "Warm Ocean"),
    ("frozen_peaks", "Frozen Peaks"),
]

# (time of day ticks, label, style)
VARIANTS = [
    (6000, "noon", "walk"),
    (12300, "sunset", "pano"),
    (23300, "sunrise", "skyline"),
    (4000, "morning", "third"),
]

SCENES_PER_JOB = 8
JOBS_PER_BATCH = 5


def scenes():
    out = []
    # Interleave so every job gets a mix of biomes and styles.
    for vi, (ticks, label, style) in enumerate(VARIANTS):
        for bi, (biome, name) in enumerate(BIOMES):
            # Water-only biomes are poor for walking: film them from above instead.
            st = style
            if biome == "warm_ocean" and style in ("walk", "third"):
                st = "skyline"
            out.append({
                "id": "{}-{}".format(biome.replace("_", "-"), label),
                "biome": biome, "name": name, "time": ticks, "label": label, "style": st,
                "yaw": (bi * 47 + vi * 90) % 360 - 180,
            })
    return out


def job_scenes(batch, job):
    all_scenes = scenes()
    start = ((batch - 1) * JOBS_PER_BATCH + job) * SCENES_PER_JOB
    return all_scenes[start:start + SCENES_PER_JOB]


# Single expressions: the cdp.py step list is split on semicolons.
SHADERS_ON = ("js=((p,on)=>(p?(on=p.toggle(),on||(on=p.toggle()),'shaders='+on):'shaders=none'))"
              "(w.__mcShaderPacks)")
SHADERS_OFF = ("js=((p,on)=>(p?(on=p.toggle(),on&&(on=p.toggle()),'shaders='+on):'shaders=none'))"
               "(w.__mcShaderPacks)")
GROUND = "/execute positioned over motion_blocking_no_leaves run tp @s ~ ~ ~"

MOVES = {
    "walk": ("pan=10,1,1.8;wait=1.8;down=KeyW;pan=-7,0,3;wait=3;tap=Space;pan=6,0,2;wait=2;"
             "down=ControlLeft;tap=Space;wait=1.3;tap=Space;wait=1.3;pan=-10,0,1.5;wait=1.5;tap=Space;wait=1.3;"
             "up=ControlLeft;pan=8,-2,2;wait=2;up=KeyW;pan=-14,2,2.5;wait=2.5;"
             "pan=40,0,0.6;wait=0.6;pan=95,0,1.3;wait=1.3;pan=35,0,0.6;wait=1.6"),
    "third": ("down=KeyW;pan=6,0,9;wait=9;tap=Space;wait=1;pan=-8,0,6;wait=6;up=KeyW;pan=14,0,5.5;wait=6"),
    "pano": "pan=13.5,0,22;wait=22.4",
    "skyline": "pan=-9,0.9,22;wait=22.4",
}
BEFORE = {"walk": "", "third": "key=F5;wait=1;", "pano": "key=F1;wait=1;", "skyline": "key=F1;wait=1;"}
AFTER = {"walk": "", "third": ";key=F5;wait=0.5;key=F5", "pano": ";key=F1", "skyline": ";key=F1"}


def scene_shots(index, sc):
    tag = "mws{}".format(index)
    yaw = sc["yaw"]
    pitch = -12 if sc["style"] == "skyline" else 0
    s = []
    # Teleport in spectator so the player cannot fall through chunks that are still
    # generating; settle until terrain stops changing, then place the camera.
    s.append("here;cmd=/gamemode spectator;cmd=/time set {}".format(sc["time"]))
    s.append("goto=biome:minecraft:{}@back=0,dy=2,yaw={},fy=0".format(sc["biome"], yaw))
    s.append("settle=120;cmd={} {} {}".format(GROUND, yaw, pitch))
    if sc["style"] == "skyline":
        s.append("cmd=/tp @s ~ ~20 ~ {} {}".format(yaw, pitch))
    s.append("wait=2;settle=60")
    if sc["style"] in ("walk", "third"):
        s.append("cmd=/gamemode survival")
    s.append("cmd=/summon minecraft:marker ~ ~ ~ {{Tags:['{}']}};smooth=150,30;wait=1".format(tag))
    back = "cmd=/execute at @e[tag={},limit=1] run tp @s ~ ~ ~ {} {};wait=2".format(tag, yaw, pitch)
    for variant, toggle in (("on", SHADERS_ON), ("off", SHADERS_OFF)):
        name = "{:03d}-{}-{}".format(index, sc["id"], variant)
        s.append(back)
        s.append(toggle)
        s.append("wait=2;smooth=20,30;" + BEFORE[sc["style"]] + "statsreset;rec=" + name + ";" + MOVES[sc["style"]]
                 + ";recstop;stats=" + name + AFTER[sc["style"]])
        s.append("js=('[TAKESCREEN] {} ' + ((String((w.__mc || {{}})['boot-state'] || '').match(/screen=\\S+/) "
                 "|| ['screen=?'])[0]))".format(name))
    s.append(SHADERS_ON.replace("js=", "js=", 1))
    return ";".join(s)


def job_shots(batch, job):
    first = ((batch - 1) * JOBS_PER_BATCH + job) * SCENES_PER_JOB
    setup = ("cmd=/gamerule fall_damage false;cmd=/gamerule drowning_damage false;"
             "cmd=/gamerule advance_time false;cmd=/gamerule advance_weather false;"
             "cmd=/weather clear;cmd=/gamerule send_command_feedback false;wait=2")
    return ";".join([setup] + [scene_shots(first + i + 1, sc) for i, sc in enumerate(job_scenes(batch, job))])


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "all"
    if mode == "all":
        print(json.dumps(scenes(), indent=1))
    elif mode == "list":
        for sc in job_scenes(int(sys.argv[2]), int(sys.argv[3])):
            print(sc["id"])
    elif mode == "shots":
        print(job_shots(int(sys.argv[2]), int(sys.argv[3])))
