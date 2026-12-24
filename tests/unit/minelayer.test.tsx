import { readFileSync } from "node:fs";
import { cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it } from "vitest";
import { Hud } from "../../src/game/Hud";
import type { CityData } from "../../src/maps/city-compiler";
import { parseCity } from "../../src/maps/midtown";
import { MINELAYER_DROP_RANGE, MINELAYER_KEEP_AWAY } from "../../src/sim/bots";
import {
  createCityMatch, createCombatMatch, MATCH_TICKS, MINE_ARM_TICKS, MINE_DAMAGE, PLAYER_ID, type CityMatchAuthority, type CombatOptions,
} from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_RATE, TICK_SECONDS, type CombatAuthority, type CombatSnapshot, type SimEvent } from "../../src/sim/contracts";
import { difficultyRules, DIFFICULTIES, type Difficulty } from "../../src/sim/difficulty";

afterEach(cleanup);

const midtown = parseCity(JSON.parse(readFileSync("public/maps/midtown/city.json", "utf8")));
const MINELAYER_ID = "bot-3";

function step(match: CombatAuthority, command: { steer?: number; throttle?: number; brake?: boolean; fire?: boolean } = {}): SimEvent[] {
  match.submitInput({ v: CONTRACT_VERSION, playerId: PLAYER_ID, tick: match.snapshot().tick, steer: 0, throttle: 0, brake: false, ...command });
  match.advance(TICK_SECONDS);
  return match.drainEvents();
}

const minelayerOf = (snapshot: CombatSnapshot) => snapshot.vehicles.find((v) => v.role === "minelayer")!;
const playerOf = (snapshot: CombatSnapshot) => snapshot.vehicles.find((v) => v.playerId === PLAYER_ID)!;
const gap = (a: { x: number; z: number }, b: { x: number; z: number }) => Math.hypot(a.x - b.x, a.z - b.z);

/** A long straight street with no buildings: the player at x = 0, bots on the spawns after it, all facing west. */
function street(): CityData {
  const road = { ...midtown.roads[0]!, points: [[-340, 0], [340, 0]] as [number, number][], nodeIds: [1, 2], width: 14 };
  return {
    ...midtown,
    bounds: { minX: -350, maxX: 350, minZ: -350, maxZ: 350 },
    buildings: [], parks: [], sidewalks: [], trees: [], lamps: [], roads: [road],
    graph: { nodes: [{ id: 1, x: -340, z: 0 }, { id: 2, x: 340, z: 0 }], edges: [{ from: 0, to: 1, length: 680, roadId: road.id, width: 14 }] },
    spawns: [{ x: 0, z: 0, heading: -Math.PI / 2 }, ...[-18, 200, 240, 280].map((x) => ({ x, z: 0, heading: -Math.PI / 2 }))],
  };
}

/** The first seed that puts the Minelayer on the spawn just ahead of the player (18 m west, facing away from it). */
function streetMatch(difficulty: Difficulty): CityMatchAuthority {
  const city = street();
  for (let seed = 1; seed < 400; seed += 1) {
    const match = createCityMatch(city, { seed, difficulty });
    if (match.snapshot().vehicles.find((v) => v.playerId === MINELAYER_ID)!.x === -18) return match;
  }
  throw new Error("no seed puts the Minelayer just ahead of the player");
}

it("WRECK-T51: a city match has one minelayer and training, World Drive and the arena have none", () => {
  const parked = { ...midtown.spawns[0]!, vx: 0, vz: 0 };
  for (const { id } of DIFFICULTIES) {
    const options: CombatOptions = { seed: 26, difficulty: id };
    const { vehicles } = createCityMatch(midtown, options).snapshot();
    const found = vehicles.filter((v) => v.role === "minelayer");
    expect(found).toHaveLength(1);
    expect(found[0]!.playerId).toBe(MINELAYER_ID);
    expect(found[0]).toMatchObject({ bot: true, health: found[0]!.maxHealth });
    expect(vehicles.filter((v) => v.role === "rammer")).toHaveLength(1);

    // It keeps the body the seed drew: training from the same seed has the same kind on bot-3 and no role.
    const training = createCityMatch(midtown, { ...options, training: true }).snapshot().vehicles;
    expect(training.some((v) => "role" in v)).toBe(false);
    expect(training.find((v) => v.playerId === MINELAYER_ID)!.kind).toBe(found[0]!.kind);
    expect(training.find((v) => v.playerId === MINELAYER_ID)!.special).toBe(found[0]!.special);
  }
  const drive = createCityMatch(midtown, { seed: 5, freeDrive: { start: parked, encounter: { bots: 2 } } }).snapshot().vehicles;
  expect(drive.some((v) => v.role === "minelayer")).toBe(false);
  expect(createCityMatch(midtown, { seed: 5, freeDrive: { start: parked } }).snapshot().vehicles.some((v) => v.role === "minelayer")).toBe(false);
  expect(createCombatMatch({ seed: 26 }).snapshot().vehicles.some((v) => "role" in v)).toBe(false);
  expect(createCityMatch(midtown, { seed: 26, bots: 3 }).snapshot().vehicles.some((v) => "role" in v)).toBe(false);
});

/** A match played to its end with the same scripted driving every time, collecting events and snapshots before each tick. */
function playOut(options: CombatOptions) {
  const match = createCityMatch(midtown, options);
  const log: { events: SimEvent[]; before: CombatSnapshot }[] = [];
  for (let t = 0; t < MATCH_TICKS && match.snapshot().match.status === "running"; t += 1) {
    const before = match.snapshot();
    const events = step(match, { steer: t % 90 < 30 ? 0.12 : 0, throttle: t % 120 < 80 ? 0.7 : 0, fire: t % 3 === 0 });
    log.push({ events, before });
  }
  return log;
}

it("WRECK-T51: a minelayer never fires and drops mines only behind it after the grace period", () => {
  const level: Difficulty = "normal";
  const rules = difficultyRules(level);
  const options: CombatOptions = { seed: 26, difficulty: level };
  const log = playOut(options);
  const events = log.flatMap((entry) => entry.events);
  expect(events.filter((e) => (e.kind === "shot" || e.kind === "missile-launched") && e.playerId === MINELAYER_ID)).toEqual([]);
  expect(playOut(options).flatMap((entry) => entry.events)).toEqual(events);

  // A scripted drive through a city may never bring the Minelayer into range, so every mine it lays
  // is checked here and the street run below proves it does lay them.
  const check = (tickEvents: SimEvent[], before: CombatSnapshot): number => {
    let laid = 0;
    for (const e of tickEvents) {
      if (e.kind !== "mine-laid" || e.playerId !== MINELAYER_ID) continue;
      laid += 1;
      expect(e.tick).toBeGreaterThanOrEqual(rules.botGraceTicks);
      const me = before.vehicles.find((v) => v.playerId === MINELAYER_ID)!;
      const player = playerOf(before);
      expect(gap(me, player)).toBeLessThanOrEqual(MINELAYER_DROP_RANGE + 2);
      // The player is behind the Minelayer: the bearing to it is within 0.6 rad (plus a tick's turn) of straight back.
      let off = Math.atan2(player.x - me.x, player.z - me.z) - me.heading - Math.PI;
      while (off > Math.PI) off -= Math.PI * 2;
      while (off < -Math.PI) off += Math.PI * 2;
      expect(Math.abs(off)).toBeLessThanOrEqual(0.7);
    }
    return laid;
  };
  let laidInCity = 0;
  for (const { events: tickEvents, before } of log) laidInCity += check(tickEvents, before);

  const match = streetMatch(level);
  const all: SimEvent[] = [];
  let laidOnStreet = 0;
  for (let t = 0; t < 900; t += 1) {
    const before = match.snapshot();
    const tickEvents = step(match, { brake: true });
    all.push(...tickEvents);
    laidOnStreet += check(tickEvents, before);
  }
  expect(laidInCity + laidOnStreet).toBeGreaterThan(0);
  expect(laidOnStreet).toBeGreaterThan(0);
  expect(all.filter((e) => (e.kind === "shot" || e.kind === "missile-launched") && e.playerId === MINELAYER_ID)).toEqual([]);

  // Nothing is laid before the grace period, even with the player right behind it.
  const early = streetMatch(level);
  const first: SimEvent[] = [];
  for (let t = 0; t < rules.botGraceTicks - 1; t += 1) first.push(...step(early, { brake: true }));
  expect(first.filter((e) => e.kind === "mine-laid")).toEqual([]);
  expect(streetMatch(level).snapshot()).toEqual(streetMatch(level).snapshot());
});

it("WRECK-T51: a minelayer's mine deals level-scaled damage and the player's does not", () => {
  for (const { id } of DIFFICULTIES) {
    const rules = difficultyRules(id);
    const match = streetMatch(id);
    // The player holds still until a mine is down, then drives into it.
    const all: SimEvent[] = [];
    let laid = -1;
    let hit: Extract<SimEvent, { kind: "hit" }> | undefined;
    for (let t = 0; t < 1500 && !hit; t += 1) {
      const events = step(match, laid < 0 ? { brake: true } : { throttle: 0.6 });
      all.push(...events);
      if (laid < 0 && events.some((e) => e.kind === "mine-laid" && e.playerId === MINELAYER_ID)) laid = t;
      hit = events.find((e): e is Extract<SimEvent, { kind: "hit" }> => e.kind === "hit" && e.weapon === "mine" && e.targetId === PLAYER_ID);
    }
    expect(laid).toBeGreaterThanOrEqual(rules.botGraceTicks - 1);
    expect(hit).toBeDefined();
    expect(hit).toMatchObject({ playerId: MINELAYER_ID, weapon: "mine", targetId: PLAYER_ID });
    expect(hit!.damage).toBe(Math.round(MINE_DAMAGE * rules.botDamageScale));
    expect(all.filter((e) => e.kind === "hit" && e.weapon === "mine" && e.tick === hit!.tick)).toHaveLength(1);
  }

  // A mine the player laid still deals MINE_DAMAGE, unscaled, to a bot on every level.
  for (const { id } of DIFFICULTIES) {
    const parked = { ...midtown.spawns[0]!, vx: 0, vz: 0 };
    const back = 6;
    const trap = createCityMatch(midtown, {
      seed: 5, difficulty: id,
      freeDrive: { start: parked, followers: [{
        kind: "rivet", x: parked.x - Math.sin(parked.heading) * back, z: parked.z - Math.cos(parked.heading) * back,
        heading: parked.heading, speed: 0, condition: { health: 100, missiles: 0, specialCooldown: 0 },
      }] },
    });
    trap.submitInput({ v: CONTRACT_VERSION, tick: 0, playerId: PLAYER_ID, steer: 0, throttle: 0, brake: true, mine: true });
    trap.advance(TICK_SECONDS);
    const events = trap.drainEvents();
    for (let t = 0; t < MINE_ARM_TICKS + 5; t += 1) events.push(...step(trap, { brake: true }));
    const blast = events.filter((e) => e.kind === "hit" && e.weapon === "mine");
    expect(blast).toHaveLength(1);
    expect(blast[0]).toMatchObject({ playerId: PLAYER_ID, damage: MINE_DAMAGE });
  }
});

it("WRECK-T51: a minelayer keeps away from a player on its tail", () => {
  const level: Difficulty = "hard";
  const match = streetMatch(level);
  // Past the grace period the player drives up onto its tail, then stands still for two seconds.
  for (let t = 0; t < difficultyRules(level).botGraceTicks; t += 1) step(match, { brake: true });
  let near: CombatSnapshot | null = null;
  for (let t = 0; t < 1500 && !near; t += 1) {
    step(match, { throttle: 1 });
    const s = match.snapshot();
    if (gap(minelayerOf(s), playerOf(s)) < MINELAYER_KEEP_AWAY) near = s;
  }
  expect(near).not.toBeNull();
  const onItsTail = gap(minelayerOf(near!), playerOf(near!));
  // It is ahead of the player and the player is behind it.
  const ahead = (minelayerOf(near!).x - playerOf(near!).x) * Math.sin(playerOf(near!).heading) + (minelayerOf(near!).z - playerOf(near!).z) * Math.cos(playerOf(near!).heading);
  expect(ahead).toBeGreaterThan(0);
  for (let t = 0; t < 2 * TICK_RATE; t += 1) step(match, { brake: true });
  const after = match.snapshot();
  expect(gap(minelayerOf(after), playerOf(after))).toBeGreaterThan(onItsTail);
});

function hud(snapshot: CombatSnapshot) {
  return render(createElement(Hud, { snapshot, onRestart: () => undefined, muted: false, onToggleSound: () => undefined }));
}

it("WRECK-T51: the minelayer has its own look and radar marker", () => {
  const snapshot = createCityMatch(midtown, { seed: 26 }).snapshot();
  const view = hud(snapshot);
  expect(screen.getAllByLabelText("Minelayer")).toHaveLength(1);
  expect(screen.getAllByLabelText("Rammer")).toHaveLength(1);
  // The Minelayer's mark is a square, not the gunners' round marker.
  expect(screen.getByLabelText("Minelayer").tagName.toLowerCase()).toBe("rect");
  expect(screen.getByLabelText("Minelayer").getAttribute("fill")).toBe("#ffb000");
  view.unmount();

  const wrecked: CombatSnapshot = {
    ...snapshot,
    vehicles: snapshot.vehicles.map((v) => (v.role === "minelayer" ? { ...v, alive: false, health: 0 } : v)),
  };
  hud(wrecked);
  expect(screen.queryByLabelText("Minelayer")).toBeNull();
  expect(screen.getAllByLabelText("Rammer")).toHaveLength(1);

  // The scene gives the Minelayer its rack and beacon through the `minelayer` prop.
  const scene = readFileSync("src/game/CityScene.tsx", "utf8");
  expect(scene).toContain('minelayer={entry.role === "minelayer"}');
});
