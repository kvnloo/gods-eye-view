#!/usr/bin/env python3
"""Deterministic T0 synthetic corpus for the JEV shadow intent router (UX-08/25).

Six classes, one per routing decision GEV makes about an utterance heard in a shared
room (GEV voice + kvnloo/ripple Loro-CRDT room with humans and agents):

  direct      act now: an imperative to GEV that maps to one GEV view tool
              (camera, layer, time, track, street level, visual style).
  manipulate  edit shared room/world state: annotations, pins, relief plan,
              USACiv policy levers, ripple canvas cards.
  query       an information request GEV can answer from its layers.
  delegate    hand work to an agent (becomes an AODL `delegation` to an executor).
  ask         addressed to the system but GEV must ask back before acting:
              a missing required argument, or an irreversible room-wide action
              that needs a humanGate confirmation.
  ignore      not for the system: human-to-human chatter, backchannel, agent
              status chatter, talk *about* GEV, and commands in reported speech.

Inputs are only synthetic text built from public GEV action schemas
(src/voice/actionSchemas.js, layerManifest.js) and public AODL HOTL 0.2 kinds.
No transcripts, no owner logs.

Generalisation is measured, not assumed: each core template, each slot value
(places, names, layers, agents...) and each prefix/suffix variant is assigned to
exactly one of train / val / heldout pools. Held-out text therefore uses
templates and slot values the model never saw. Exact-duplicate texts across
splits are dropped.

  python3 corpus_gen.py --out-dir data            # writes train/val/heldout jsonl + manifest
  python3 corpus_gen.py --out-dir data --check    # regenerate and compare hashes
"""
from __future__ import annotations

import argparse
import hashlib
import json
import random
import sys
from pathlib import Path

LABELS = ("direct", "manipulate", "query", "delegate", "ask", "ignore")
SPLITS = ("train", "val", "heldout")
SIZES = {"train": 60000, "val": 2000, "heldout": 2000}
SEED = 20261216
GENERATOR_VERSION = "jev-corpus-v2"

# ---------------------------------------------------------------- slot pools
PLACES = """tokyo paris london dubai austin new york san francisco washington berlin madrid rome cairo
nairobi lagos mumbai delhi singapore sydney melbourne toronto vancouver mexico city lima bogota
santiago buenos aires sao paulo rio de janeiro istanbul athens moscow kyiv warsaw prague vienna
zurich geneva amsterdam brussels copenhagen oslo stockholm helsinki reykjavik dublin lisbon
seoul beijing shanghai hong kong taipei manila jakarta bangkok hanoi kathmandu karachi tehran
riyadh doha tel aviv beirut addis ababa khartoum kinshasa johannesburg cape town casablanca
tunis algiers accra dakar anchorage honolulu denver chicago miami seattle boston phoenix
houston dallas atlanta detroit montreal havana panama city quito la paz montevideo auckland
perth brisbane osaka kyoto busan ulaanbaatar almaty tashkent baku tbilisi yerevan
beira chimanimani sindhupalchok port au prince san juan new orleans galveston tampa""".split("\n")
PLACES = [p.strip() for line in PLACES for p in line.split("  ") if p.strip()]
PLACES = " ".join(PLACES).split(" ")
# re-join known multiword places
_MULTI = ["new york", "san francisco", "mexico city", "buenos aires", "sao paulo", "rio de janeiro",
          "tel aviv", "addis ababa", "cape town", "hong kong", "panama city", "la paz", "port au prince",
          "san juan", "new orleans"]


def _places() -> list[str]:
    words = " ".join(PLACES)
    out = []
    for m in _MULTI:
        words = words.replace(m, m.replace(" ", "_"))
    for w in words.split():
        out.append(w.replace("_", " "))
    return sorted(set(out))


LAYERS = ["flights", "military aircraft", "ships", "satellites", "earthquakes", "wildfires",
          "weather radar", "cctv cameras", "traffic", "gnss interference", "power outages",
          "storms", "volcanoes", "air quality", "sea ice", "night lights", "borders",
          "rail lines", "ports", "cell towers", "flood extent", "relief depots", "road outages",
          "hex grid", "population", "elevation contours", "transit", "buildings", "clouds",
          "lightning", "ais vessels", "drone sightings"]
STYLES = ["night vision", "thermal", "crt", "noir", "satellite", "photoreal", "flat", "terrain"]
ENTITIES = ["the iss", "flight ua 902", "that tanker", "the cargo ship", "air force one",
            "the hubble", "flight dl 44", "the coast guard cutter", "starlink 3021",
            "that helicopter", "the ferry", "flight ba 117", "the research vessel", "flight af 66",
            "the medevac flight", "noaa 19", "the container ship", "flight qf 12"]
AGENTS = ["scout", "relief planner", "atlas", "hermes", "cartographer", "analyst", "tek",
          "neon", "sentinel", "courier", "archivist", "civ advisor", "weather bot", "matt",
          "pathfinder", "ledger", "scribe", "oracle", "lookout", "runner"]
HUMANS = ["alice", "bob", "carmen", "dev", "erin", "farah", "gus", "hana", "ivan", "jules",
          "kofi", "lena", "mateo", "nina", "omar", "priya", "quinn", "rosa", "sam", "tariq",
          "uma", "victor", "wen", "ximena", "yusuf", "zoe", "arjun", "bea", "cole", "dara"]
TOPICS = ["flood exposure", "shipping delays", "wildfire spread", "airport congestion",
          "earthquake damage", "power grid stress", "port closures", "refugee routes",
          "crop stress", "heat risk", "road outages", "supply shortfalls", "storm surge",
          "satellite coverage gaps", "air traffic anomalies", "relief coverage"]
POLICIES = ["carbon tax", "transit funding", "housing density", "levee budget", "solar subsidy",
            "water rationing", "evacuation budget", "grid storage", "wildfire thinning",
            "seawall height", "ev mandate", "farm subsidy"]
NUMBERS = ["5", "10", "12", "15", "20", "25", "30", "40", "50", "60", "75", "80", "90", "100",
           "two", "three", "five", "ten", "twenty"]
TIMES = ["yesterday", "last night", "noon utc", "six hours ago", "this morning", "last week",
         "midnight", "an hour ago", "monday", "2 pm", "dawn", "sunset"]
CARDS = ["the risk card", "the todo card", "the flood note", "the budget card", "that sticky",
         "the depot list", "the plan card", "the timeline card", "the map card", "the summary card"]
OBJECTS = ["the depot", "the pin", "the marker", "the route", "the polygon", "the label",
           "the staging area", "the shelter", "the supply cache", "the arrow"]
NUMERIC_FIELDS = ["altitude", "speed", "heading", "magnitude", "depth", "wind speed",
                  "temperature", "population", "elevation", "vessel count"]

# ---------------------------------------------------------------- templates per label
# {place} {layer} {style} {entity} {agent} {human} {topic} {policy} {num} {time} {card} {obj} {field}
T = {
    "direct": [
        "fly to {place}", "take me to {place}", "go to {place}", "show me {place}",
        "jump over to {place}", "head to {place}", "fly over {place} close up",
        "zoom in", "zoom out", "zoom in a bit", "zoom way out", "zoom into {place}",
        "turn on {layer}", "turn off {layer}", "show {layer}", "hide {layer}",
        "enable the {layer} layer", "disable the {layer} layer", "switch on {layer}",
        "toggle {layer}", "put {layer} on the map", "get rid of the {layer} layer",
        "track {entity}", "follow {entity}", "stop tracking", "lock onto {entity}",
        "tilt the camera down", "rotate the globe", "spin the globe left", "look straight down",
        "go back to the whole globe", "reset the view to the globe", "frame {place} from overhead",
        "switch to {style} mode", "use the {style} style", "set the visual style to {style}",
        "show street level in {place}", "drop me to street view at {place}",
        "rewind to {time}", "set the time to {time}", "play time forward", "pause the clock",
        "open the layers menu", "close the panel", "open stories", "show the hud",
        "fly the route from {place} to {place2}", "orbit {place}", "pan north", "pan east a little",
        "center on {entity}", "focus on {place}", "move the camera to {place}",
        "take us over {place} at night", "bring up {layer} over {place}",
        "go to {place} and turn on {layer}", "zoom to {place} overview",
    ],
    "manipulate": [
        "drop a pin on {place}", "pin {place}", "add a marker at {place}",
        "annotate {place} as {topic}", "draw a circle around {place}", "label this {topic}",
        "move {obj} to {place}", "delete {obj}", "rename {obj} to {topic}", "drag {obj} north",
        "add a relief depot in {place}", "put a supply cache near {place}",
        "move {num} tons of supplies to {place}", "reassign the trucks to {place}",
        "close the road into {place} in the plan", "mark the bridge in {place} as out",
        "raise the {policy} to {num}", "lower the {policy} by {num} percent",
        "set {policy} to {num}", "bump the {policy} a little", "cut the {policy} in half",
        "add a card for {topic}", "move {card} into the done column", "group these cards under {topic}",
        "link {card} to {card2}", "color {card} red", "pin {card} to the top",
        "write {topic} on the board", "add a sticky that says check {place}",
        "attach the {layer} snapshot to {card}", "split {card} into two",
        "highlight {place} in yellow", "connect {place} and {place2} with an arrow",
        "shade the flood zone around {place}", "add {place} to the evacuation list",
        "move the staging area east of {place}", "save this view to the board",
        "tag {obj} as urgent", "set the shelter capacity to {num}",
    ],
    "query": [
        "how many flights are over {place}", "what is that ship", "what am i looking at",
        "how many earthquakes today", "what's the {field} of {entity}", "where is {entity} now",
        "when is the next iss pass over {place}", "when does {entity} pass overhead",
        "which {layer} are near {place}", "is there any {layer} near {place}",
        "what's the weather in {place}", "how big was the quake near {place}",
        "what time is it in {place}", "how far is {place} from {place2}",
        "which layers are on", "what's the current view", "how many {layer} are visible",
        "what's the highest {field} in view", "who operates {entity}",
        "what's the status of the relief depots", "how much supply is left at {place}",
        "what does the {policy} do to {topic}", "what was the {field} at {time}",
        "list the {layer} in view", "are there outages in {place}", "which roads into {place} are closed",
        "how many people live in {place}", "what's the unmet need in {place}",
        "what changed since {time}", "is {entity} military", "where's the nearest port to {place}",
        "can you tell me what {card} says", "what are the open cards on the board",
    ],
    "delegate": [
        "have {agent} research {topic} in {place}", "ask {agent} to write up {topic}",
        "{agent}, compile a report on {topic}", "get {agent} to monitor {layer} over {place}",
        "assign {topic} to {agent}", "hand {card} to {agent}", "let {agent} handle {topic}",
        "can {agent} draft a briefing on {place}", "send {agent} to dig into {topic}",
        "put {agent} on {topic} overnight", "spin up an agent to watch {place} for {layer}",
        "delegate the {topic} analysis to {agent}", "have an agent summarize {card}",
        "{agent} please rerun the relief plan for {place}", "tell {agent} to optimize the {policy}",
        "get an agent to ping me if {layer} show up near {place}",
        "{agent} take {topic} and come back with options", "queue a job for {agent} on {topic}",
        "kick off a sweep on {policy} with {agent}", "ask {agent} to fact check {card}",
        "have {agent} pull the {layer} history for {place}", "make {agent} own {card}",
        "have {agent} and {agent2} split {topic}", "farm out {topic} to an agent",
    ],
    "ask": [
        "fly to", "turn on the", "zoom to uh", "track", "go to the", "show me the",
        "set the {policy} to", "move it", "put it over there", "change it", "make it bigger",
        "do the thing from before", "turn that off", "the other one", "same as last time",
        "add a depot", "move the supplies", "rename it", "switch it", "send it",
        "delete everything", "clear all the annotations for everyone", "wipe the board",
        "reset the whole room", "remove every pin", "delete all the cards",
        "reset the civ sim to defaults", "throw away the relief plan", "undo everything we did today",
        "kick everyone out of the room", "make it go back", "fix it", "do that again but different",
        "can you uh", "show me", "open", "set it to {num}", "move {num} tons", "take me there",
        "erase every annotation on {place}", "delete the whole {topic} board",
    ],
    "ignore": [
        "lol that's wild", "{human}, did you get lunch", "okay", "mm hm", "yeah", "right right",
        "hang on my dog is barking", "sorry i was muted", "can everyone hear me",
        "{human} what do you think", "i think {place} is the bigger risk honestly",
        "yesterday i told it to fly to {place}", "last time someone turned on {layer} it lagged",
        "the globe looks great today", "gev is kind of slow on my laptop",
        "{agent} just finished indexing", "{agent}: report on {topic} is done",
        "{agent} is still thinking", "status update from {agent}: {num} items processed",
        "i was going to say zoom in but never mind", "we could fly to {place} later maybe",
        "{human} said to track {entity} tomorrow", "brb", "thanks {human}", "good point {human}",
        "nice", "hmm", "wait what", "i love the {style} look", "my coffee is cold",
        "{human} can you share your screen", "let's take five", "did anyone see the game",
        "i'm reading about {topic} in {place}", "{human} you're on mute",
        "that reminds me of {place}", "should we order food", "{agent} reports {layer} sync ok",
        "the meeting got moved to {time}", "uh", "ok cool", "same", "agreed",
    ],
}

# Compositional templates (v2): verb x frame products per label. Every verb occurs in many
# frames and every frame with many verbs, so a held-out template is a *new combination* of
# parts that also appear (in other combinations) in train. The same surface verbs deliberately
# cross labels (move/put/assign/set/show...): the label is decided by the frame, not the verb.
def _x(verbs, frames):
    return [f"{v} {f}".strip() for v in verbs for f in frames]


COMPOSED = {
    "direct": (
        _x(["fly to", "take me to", "go to", "move the camera to", "jump to", "head over to",
            "zoom to", "center the view on", "bring the camera to", "focus the globe on",
            "swing the camera over to", "pan over to"],
           ["{place}", "{place} from above", "downtown {place}", "the coast near {place}",
            "{place} at street level", "the port of {place}"]) +
        _x(["turn on", "show", "switch on", "enable", "bring up", "display", "put up", "light up",
            "turn off", "hide", "switch off", "disable", "remove", "clear"],
           ["{layer}", "the {layer} layer", "{layer} over {place}", "{layer} on the globe",
            "the {layer} overlay"]) +
        _x(["track", "follow", "lock onto", "lock the camera on", "keep the camera on", "chase",
            "move the camera onto", "center on", "stay with"],
           ["{entity}", "{entity} from behind", "{entity} closely"]) +
        _x(["switch to", "set the view to", "change the look to", "go"],
           ["{style} mode", "{style} view", "{style}"]) +
        _x(["rewind to", "jump the clock to", "set the clock to", "scrub back to", "move time to"],
           ["{time}", "{time} over {place}"])
    ),
    "manipulate": (
        _x(["move", "drag", "shift", "put", "relocate", "slide", "push"],
           ["{obj} to {place}", "{obj} north of {place}", "{obj} closer to {place}",
            "{card} into the done column", "{card} next to {card2}", "{num} tons of supplies to {place}"]) +
        _x(["add", "drop", "place", "create", "put", "draw"],
           ["a pin on {place}", "a marker at {place}", "a relief depot in {place}",
            "a card for {topic}", "a note about {topic} on {card}", "a circle around {place}",
            "an arrow from {place} to {place2}", "a shelter near {place}"]) +
        _x(["set", "raise", "lower", "change", "bump", "drop", "increase", "decrease"],
           ["the {policy} to {num}", "the {policy} by {num} percent", "the shelter capacity to {num}",
            "the depot stock at {place} to {num}"]) +
        _x(["assign", "link", "attach", "tag", "label", "group", "pin"],
           ["{card} to {card2}", "{obj} as urgent", "{card} under {topic}", "{place} as {topic}",
            "the {layer} snapshot to {card}"]) +
        _x(["delete", "rename", "recolor", "split", "archive", "duplicate"],
           ["{obj}", "{card}", "{card} to {topic}", "the pin on {place}"])
    ),
    "query": (
        _x(["how many", "what", "which", "are there any", "count the"],
           ["{layer} are near {place}", "{layer} are in view", "{layer} are over {place} right now",
            "{layer} showed up since {time}"]) +
        _x(["what's", "what is", "tell me", "show me what", "do you know"],
           ["the {field} of {entity}", "the weather in {place}", "the {field} at {place}",
            "the status of {card}", "the {policy} set to", "going on in {place}"]) +
        _x(["where is", "when does", "who operates", "is", "what kind of thing is"],
           ["{entity}", "{entity} headed", "{entity} near {place}", "{entity} over {place}"]) +
        _x(["how far is", "how long to get from", "what's the distance from"],
           ["{place} from {place2}", "{place} to {place2}"]) +
        _x(["what changed in", "summarize", "what does the board say about", "any news on"],
           ["{place} since {time}", "{topic}", "{topic} in {place}", "{card}"])
    ),
    "delegate": (
        _x(["have {agent}", "ask {agent} to", "get {agent} to", "tell {agent} to", "let {agent}",
            "send {agent} to", "{agent},", "{agent} please", "can {agent}", "have an agent",
            "spin up an agent to", "assign {agent} to"],
           ["research {topic} in {place}", "write up {topic}", "monitor {layer} over {place}",
            "draft a briefing on {place}", "rerun the relief plan for {place}",
            "optimize the {policy}", "fact check {card}", "pull the {layer} history for {place}",
            "watch {place} overnight", "summarize {card}", "compare {place} and {place2}"]) +
        _x(["assign", "hand", "give", "delegate", "farm out", "pass"],
           ["{topic} to {agent}", "{card} to {agent}", "the {topic} analysis to {agent}",
            "{topic} to an agent"])
    ),
    "ask": (
        # a required argument is missing: GEV must ask back
        _x(["fly to", "take me to", "go to", "zoom to", "move the camera to", "turn on", "show",
            "hide", "track", "follow", "move", "put", "add", "drop", "set", "raise", "lower",
            "rename", "assign", "send", "have", "attach", "link", "switch to"],
           ["", "the", "uh", "it", "that", "there", "the thing", "it over there", "the one from before"]) +
        # irreversible room-wide actions: need a human gate
        _x(["delete", "clear", "wipe", "reset", "remove", "erase", "throw away", "undo"],
           ["everything", "all the cards", "every pin", "all annotations for everyone",
            "the whole board", "the whole room", "all of {place}'s annotations",
            "the entire relief plan", "the civ sim to defaults"])
    ),
    "ignore": (
        _x(["{human},", "hey {human}", "{human} did you", "{human} can you", "honestly {human}",
            "wait {human}"],
           ["get lunch", "see the game", "share your screen", "hear me", "think {place} is worse",
            "want coffee", "read the {topic} memo", "mute yourself"]) +
        # reported speech / talk about GEV (contains command words, but not a command)
        _x(["yesterday i told it to", "last time someone asked it to", "{human} said to",
            "i almost said", "remember when we had it", "we could maybe later", "the demo had it",
            "i read that people", "my kid always tells it to"],
           ["fly to {place}", "turn on {layer}", "track {entity}", "move {obj} to {place}",
            "assign {topic} to {agent}", "delete everything", "zoom to {place}"]) +
        # agent status chatter
        _x(["{agent}:", "status from {agent}:", "{agent} reports", "update from {agent}:"],
           ["{topic} report done", "{num} items processed", "{layer} sync ok", "still working",
            "indexing {place}", "queue empty"]) +
        _x(["lol", "hmm", "okay", "yeah", "nice", "brb", "uh", "agreed", "same", "mm hm", "right"],
           ["", "that's wild", "true", "fair", "one sec", "i guess"])
    ),
}
for _lab, _tpls in COMPOSED.items():
    T[_lab] = sorted(set(T[_lab]) | set(_tpls))

# addressing prefixes and suffixes (directed at the system). Only applied to
# direct/manipulate/query/delegate/ask; ignore uses its own human-chat framing.
SYS_PREFIX = ["", "", "", "gev ", "hey gev ", "gev, ", "ok gev ", "computer ", "please ",
              "can you ", "could you ", "i need you to ", "let's ", "quick, ", "yo gev ",
              "alright gev ", "hey globe ", "gev please ", "would you ", "go ahead and ",
              "um ", "uh ", "so ", "now ", "next ", "hey ", "okay so ", "right, "]
SYS_SUFFIX = ["", "", "", " please", " now", " thanks", " for me", " quickly", " real quick",
              " when you can", " right away", " if you can", " ok", " thank you", " asap",
              " for the room", " for everyone", " again", " too", " as well"]
QUERY_PREFIX = ["", "", "", "gev ", "hey gev ", "gev, ", "quick question ", "do you know ",
                "can you tell me ", "tell me ", "i wonder ", "any idea ", "um ", "so ",
                "hey ", "ok gev ", "computer ", "remind me ", "out of curiosity "]


def _split_pool(items: list[str], salt: str, frac=(0.70, 0.15, 0.15)) -> dict[str, list[str]]:
    """Deterministically assign each item to exactly one split by hash."""
    pools = {s: [] for s in SPLITS}
    for it in sorted(set(items)):
        h = int(hashlib.sha256(f"{salt}|{it}".encode()).hexdigest()[:8], 16) / 0xFFFFFFFF
        s = "train" if h < frac[0] else ("val" if h < frac[0] + frac[1] else "heldout")
        pools[s].append(it)
    for s in SPLITS:  # every pool needs at least two entries
        if len(pools[s]) < 2:
            donors = sorted(pools["train"])
            pools[s].extend(donors[:2])
    return pools


def _asr_noise(rng: random.Random, text: str) -> str:
    r = rng.random()
    if r < 0.06:  # stutter a word
        w = text.split()
        if w:
            i = rng.randrange(len(w))
            w.insert(i, w[i])
            text = " ".join(w)
    elif r < 0.10:  # filler insertion
        w = text.split()
        i = rng.randrange(len(w) + 1)
        w.insert(i, rng.choice(["uh", "um", "like", "you know"]))
        text = " ".join(w)
    # no word-dropping noise: truncating a slot would change the gold label
    if rng.random() < 0.15:
        text = text.capitalize()
    if rng.random() < 0.2:
        text += rng.choice([".", "?", "!", ""])
    return text


class Generator:
    def __init__(self, seed: int = SEED):
        self.seed = seed
        places = _places()
        self.pools = {
            "place": _split_pool(places, "place"),
            "layer": _split_pool(LAYERS, "layer"),
            "style": _split_pool(STYLES, "style", (0.6, 0.2, 0.2)),
            "entity": _split_pool(ENTITIES, "entity"),
            "agent": _split_pool(AGENTS, "agent"),
            "human": _split_pool(HUMANS, "human"),
            "topic": _split_pool(TOPICS, "topic"),
            "policy": _split_pool(POLICIES, "policy"),
            "num": _split_pool(NUMBERS, "num"),
            "time": _split_pool(TIMES, "time"),
            "card": _split_pool(CARDS, "card"),
            "obj": _split_pool(OBJECTS, "obj"),
            "field": _split_pool(NUMERIC_FIELDS, "field"),
            "sys_prefix": _split_pool(SYS_PREFIX[3:], "sysp"),
            "sys_suffix": _split_pool(SYS_SUFFIX[3:], "syss"),
            "query_prefix": _split_pool(QUERY_PREFIX[3:], "qp"),
        }
        # core templates: ~70/15/15 per label
        self.templates = {lab: _split_pool(T[lab], f"tpl-{lab}") for lab in LABELS}

    def _fill(self, rng: random.Random, tpl: str, split: str) -> str:
        p = self.pools
        vals = {}
        for key in ("place", "layer", "style", "entity", "agent", "human", "topic", "policy",
                    "num", "time", "card", "obj", "field"):
            vals[key] = rng.choice(p[key][split])
        vals["place2"] = rng.choice([x for x in p["place"][split] if x != vals["place"]] or p["place"][split])
        vals["agent2"] = rng.choice([x for x in p["agent"][split] if x != vals["agent"]] or p["agent"][split])
        vals["card2"] = rng.choice([x for x in p["card"][split] if x != vals["card"]] or p["card"][split])
        return tpl.format(**vals)

    def _speaker(self, rng: random.Random, label: str, tpl: str, split: str) -> str:
        p = self.pools
        if label == "ignore" and tpl.startswith("{agent}"):
            return f"agent {rng.choice(p['agent'][split])}"
        # agents may also address GEV (multi-agent room); ~15% of system-directed turns
        if label in ("direct", "query", "manipulate") and rng.random() < 0.15:
            return f"agent {rng.choice(p['agent'][split])}"
        if label == "ignore" and rng.random() < 0.1:
            return f"agent {rng.choice(p['agent'][split])}"
        return f"human {rng.choice(p['human'][split])}"

    def example(self, rng: random.Random, label: str, split: str) -> dict:
        tpl = rng.choice(self.templates[label][split])
        core = self._fill(rng, tpl, split)
        if label in ("direct", "manipulate", "delegate"):
            pre = rng.choice(SYS_PREFIX[:3] + self.pools["sys_prefix"][split])
            suf = rng.choice(SYS_SUFFIX[:3] + self.pools["sys_suffix"][split])
            text = f"{pre}{core}{suf}"
        elif label == "query":
            pre = rng.choice(QUERY_PREFIX[:3] + self.pools["query_prefix"][split])
            text = f"{pre}{core}"
        elif label == "ask":
            pre = rng.choice(SYS_PREFIX[:3] + self.pools["sys_prefix"][split])
            text = f"{pre}{core}"
        else:
            text = core
        text = _asr_noise(rng, " ".join(text.split()))
        speaker = self._speaker(rng, label, tpl, split)
        return {"speaker": speaker, "text": text, "label": label, "template": tpl}

    def build(self) -> dict[str, list[dict]]:
        out: dict[str, list[dict]] = {}
        seen: set[str] = set()
        # held-out first, then val, then train, so train never contains an eval text
        for split in ("heldout", "val", "train"):
            rng = random.Random(f"{self.seed}|{split}")
            n = SIZES[split]
            rows: list[dict] = []
            per = [n // len(LABELS) + (1 if i < n % len(LABELS) else 0) for i in range(len(LABELS))]
            for lab, k in zip(LABELS, per):
                got, tries = 0, 0
                while got < k:
                    tries += 1
                    if tries > k * 200:
                        raise RuntimeError(f"cannot fill {split}/{lab}: {got}/{k} unique")
                    ex = self.example(rng, lab, split)
                    key = model_input(ex).lower()
                    # train may repeat texts within itself; eval splits are unique and disjoint
                    if key in seen and (split != "train" or key in self._eval_keys):
                        continue
                    if split != "train":
                        seen.add(key)
                    rows.append(ex)
                    got += 1
            if split != "train":
                self._eval_keys = set(seen)
            rng.shuffle(rows)
            for i, r in enumerate(rows):
                r["id"] = f"{split}-{i:05d}"
            out[split] = rows
        return out

    _eval_keys: set[str] = set()


def model_input(ex: dict) -> str:
    """The exact string the router sees: '<speaker kind> <name>: <text>'."""
    return f"{ex['speaker']}: {ex['text']}"


def write(out_dir: Path, data: dict[str, list[dict]]) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    manifest = {"generator": GENERATOR_VERSION, "seed": SEED, "labels": list(LABELS), "splits": {}}
    for split in SPLITS:
        lines = []
        for r in data[split]:
            lines.append(json.dumps({"id": r["id"], "input": model_input(r), "label": r["label"],
                                     "template": r["template"]}, sort_keys=True, separators=(",", ":")))
        blob = ("\n".join(lines) + "\n").encode()
        (out_dir / f"{split}.jsonl").write_bytes(blob)
        counts = {lab: sum(1 for r in data[split] if r["label"] == lab) for lab in LABELS}
        manifest["splits"][split] = {"n": len(lines), "sha256": hashlib.sha256(blob).hexdigest(),
                                     "counts": counts,
                                     "templates": len({r["template"] for r in data[split]})}
    # disjointness receipts
    tpl = {s: {(r["label"], r["template"]) for r in data[s]} for s in SPLITS}
    txt = {s: {model_input(r).lower() for r in data[s]} for s in SPLITS}
    manifest["disjoint"] = {
        "template_overlap_train_heldout": len(tpl["train"] & tpl["heldout"]),
        "template_overlap_train_val": len(tpl["train"] & tpl["val"]),
        "text_overlap_train_heldout": len(txt["train"] & txt["heldout"]),
        "text_overlap_train_val": len(txt["train"] & txt["val"]),
        "text_overlap_val_heldout": len(txt["val"] & txt["heldout"]),
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, indent=1, sort_keys=True) + "\n")
    return manifest


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--out-dir", type=Path, default=Path("data"))
    ap.add_argument("--check", action="store_true", help="regenerate and compare with existing manifest")
    a = ap.parse_args(argv)
    data = Generator().build()
    if a.check:
        old = json.loads((a.out_dir / "manifest.json").read_text())
        tmp = Path(a.out_dir) / ".check"
        new = write(tmp, data)
        ok = all(old["splits"][s]["sha256"] == new["splits"][s]["sha256"] for s in SPLITS)
        print("MATCH" if ok else "MISMATCH")
        return 0 if ok else 1
    m = write(a.out_dir, data)
    print(json.dumps({s: m["splits"][s]["sha256"] for s in SPLITS}, indent=1))
    print(json.dumps(m["disjoint"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
