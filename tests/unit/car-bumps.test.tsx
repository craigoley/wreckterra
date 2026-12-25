import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { BUMP_SPARK_SPEED, effectsFromEvents, shakeFromEvents } from "../../src/game/CombatEffects";
import { cuesFor } from "../../src/game/sound";
import type { CityData } from "../../src/maps/city-compiler";
import { parseCity } from "../../src/maps/midtown";
import { createCityMatch, PLAYER_ID, type CityMatchAuthority } from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_SECONDS, type CombatVehicleState, type SimEvent } from "../../src/sim/contracts";

const midtown = parseCity(JSON.parse(readFileSync("public/maps/midtown/city.json", "utf8")));
const CONTACT = 2.4; // two vehicle radii: cars closer than this overlap
const IMPACT_MIN_SPEED = 3;

/** A long straight street with no buildings: the player at x = 0 facing east, four bots on it facing west. */
function street(): CityData {
  const road = { ...midtown.roads[0]!, points: [[-340, 0], [340, 0]] as [number, number][], nodeIds: [1, 2], width: 14 };
  return {
    ...midtown,
    bounds: { minX: -350, maxX: 350, minZ: -350, maxZ: 350 },
    buildings: [], parks: [], sidewalks: [], trees: [], lamps: [], roads: [road],
    graph: { nodes: [{ id: 1, x: -340, z: 0 }, { id: 2, x: 340, z: 0 }], edges: [{ from: 0, to: 1, length: 680, roadId: road.id, width: 14 }] },
    spawns: [{ x: 0, z: 0, heading: Math.PI / 2 }, ...[40, 100, 140, 180].map((x) => ({ x, z: 0, heading: -Math.PI / 2 }))],
  };
}

function step(match: CityMatchAuthority, throttle: number, steer = 0): SimEvent[] {
  match.submitInput({ v: CONTRACT_VERSION, playerId: PLAYER_ID, tick: match.snapshot().tick, steer, throttle, brake: false });
  match.advance(TICK_SECONDS);
  return match.drainEvents();
}

type Impact = Extract<SimEvent, { kind: "impact" }>;
const carImpacts = (events: readonly SimEvent[]): Impact[] =>
  events.filter((e): e is Impact => e.kind === "impact" && "otherId" in e);
const gap = (a: CombatVehicleState, b: CombatVehicleState) => Math.hypot(a.x - b.x, a.z - b.z);
const find = (vehicles: readonly CombatVehicleState[], id: string) => vehicles.find((v) => v.playerId === id)!;

it("WRECK-T44: two cars that meet at speed each get one impact naming the other car", () => {
  const match = createCityMatch(street(), { seed: 3, training: true });
  for (let t = 0; t < 400; t += 1) {
    const before = match.snapshot().vehicles;
    const events = step(match, 1);
    const bumps = carImpacts(events).filter((e) => e.playerId === PLAYER_ID || e.otherId === PLAYER_ID);
    if (bumps.length === 0) continue;

    // The player met a bot: one impact for each car, on the same tick, each naming the other.
    const after = match.snapshot().vehicles;
    expect(bumps).toHaveLength(2);
    const [first, second] = bumps as [Impact, Impact];
    expect(first.playerId).toBe(second.otherId);
    expect(first.otherId).toBe(second.playerId);
    expect(new Set([first.playerId, first.otherId])).toContain(PLAYER_ID);
    expect(first.tick).toBe(second.tick);
    expect(first.speed).toBeGreaterThanOrEqual(IMPACT_MIN_SPEED);
    expect(second.speed).toBe(first.speed);

    // They were apart the tick before, and the push left them just touching at the midpoint the events report.
    const a = find(after, first.playerId);
    const b = find(after, second.playerId);
    expect(gap(find(before, a.playerId), find(before, b.playerId))).toBeGreaterThanOrEqual(CONTACT);
    expect(gap(a, b)).toBeCloseTo(CONTACT, 6);
    expect(first.x).toBeCloseTo((a.x + b.x) / 2, 6);
    expect(first.z).toBeCloseTo((a.z + b.z) / 2, 6);
    expect(second.x).toBe(first.x);
    expect(second.z).toBe(first.z);

    // The cars still lose speed to the contact: the player was on full throttle yet slowed down.
    expect(find(after, PLAYER_ID).speed).toBeLessThan(find(before, PLAYER_ID).speed * 0.95);
    return;
  }
  throw new Error("the player never met a bot");
});

it("WRECK-T44: a slow touch, a contact that stays and a wrecked car give no new impact", () => {
  const touchingTicks = { slow: 0, stays: 0 };
  let wrecks = 0;
  let bumps = 0;
  for (const [seed, training] of [[3, true], [4, false], [5, false], [6, true], [7, false]] as const) {
    const match = createCityMatch(street(), { seed, training, difficulty: "hard" });
    const parted = new Map<string, number>();
    const last = new Map<string, number>();
    const wreckedAt = new Map<string, number>();
    const touching = new Set<string>();
    for (let t = 0; t < 1500; t += 1) {
      const events = step(match, t % 300 < 200 ? 1 : 0);
      const { vehicles, tick } = match.snapshot();
      for (const e of events) if (e.kind === "wrecked") { wrecks += 1; wreckedAt.set(e.playerId, e.tick); }
      const impacts = carImpacts(events);
      const now = new Set<string>();
      for (let i = 0; i < vehicles.length; i += 1) {
        for (let j = i + 1; j < vehicles.length; j += 1) {
          const key = `${vehicles[i]!.playerId}|${vehicles[j]!.playerId}`;
          if (!vehicles[i]!.alive || !vehicles[j]!.alive) continue;
          if (gap(vehicles[i]!, vehicles[j]!) > CONTACT + 1e-6) parted.set(key, tick);
          else now.add(key);
        }
      }
      for (const key of now) {
        if (touching.has(key)) touchingTicks.stays += 1;
        else if (!impacts.some((e) => `${e.playerId}|${e.otherId}` === key)) touchingTicks.slow += 1;
      }
      touching.clear();
      for (const key of now) touching.add(key);

      for (const e of impacts) {
        bumps += 1;
        // Only a bump at speed, and never twice without the cars parting in between.
        expect(e.speed).toBeGreaterThanOrEqual(IMPACT_MIN_SPEED);
        const key = e.playerId < e.otherId! ? `${e.playerId}|${e.otherId}` : `${e.otherId}|${e.playerId}`;
        const previous = last.get(key);
        if (e.playerId < e.otherId!) {
          if (previous !== undefined) expect(parted.get(key) ?? -1).toBeGreaterThan(previous);
          last.set(key, tick);
        }
        // A car wrecked on an earlier tick takes no part in a bump.
        for (const id of [e.playerId, e.otherId!]) expect(wreckedAt.get(id) ?? Number.POSITIVE_INFINITY).toBeGreaterThanOrEqual(e.tick);
      }
    }
  }
  // The scenarios really had slow touches, long contacts, wrecks and bumps to check.
  expect(touchingTicks.slow).toBeGreaterThan(0);
  expect(touchingTicks.stays).toBeGreaterThan(0);
  expect(wrecks).toBeGreaterThan(0);
  expect(bumps).toBeGreaterThan(0);

  // A wall hit still emits an impact with no car in it: none of the three car keys is on the event.
  const match = createCityMatch(midtown, { seed: 1, training: true });
  const walls: Impact[] = [];
  for (let t = 0; t < 1500 && walls.length === 0; t += 1) {
    walls.push(...step(match, 1, -0.3).filter((e): e is Impact => e.kind === "impact" && e.playerId === PLAYER_ID && !("otherId" in e)));
  }
  expect(walls.length).toBeGreaterThan(0);
  for (const wall of walls) {
    expect(Object.keys(wall).sort()).toEqual(["kind", "playerId", "speed", "tick", "v"]);
  }
});

const stamp = { v: CONTRACT_VERSION, tick: 9 };
const bump = (playerId: string, otherId: string, speed: number): SimEvent =>
  ({ ...stamp, kind: "impact", playerId, speed, otherId, x: 12, z: -4 });
const pair = (a: string, b: string, speed: number): SimEvent[] => [bump(a, b, speed), bump(b, a, speed)];
const noLock = { before: null, after: null };
const scene = { vehicles: [{ playerId: PLAYER_ID, x: 0, z: 0 }, { playerId: "bot-1", x: 12, z: -4 }, { playerId: "bot-2", x: 12, z: -4 }], pickups: [] };

it("WRECK-T44: a bump plays one thud and shows sparks where the cars met", () => {
  expect(BUMP_SPARK_SPEED).toBe(8);

  // The player and a bot: the paired events give one impact cue, an own cue, and one burst at the midpoint.
  const playerBump = pair(PLAYER_ID, "bot-1", 12);
  const cues = cuesFor(playerBump, PLAYER_ID, noLock, scene);
  expect(cues).toEqual([{ kind: "impact", volume: 0.75, pitch: 1 }]);
  expect(effectsFromEvents(playerBump)).toEqual([{ kind: "sparks", tick: 9, x: 12, z: -4 }]);
  // The same bump listed the other way round reads the same.
  expect(cuesFor([...playerBump].reverse(), PLAYER_ID, noLock, scene)).toEqual(cues);
  expect(effectsFromEvents([...playerBump].reverse())).toHaveLength(1);

  // Two bots: one remote cue, quieter than the player's own, and one burst.
  const botBump = pair("bot-1", "bot-2", 12);
  const remote = cuesFor(botBump, PLAYER_ID, noLock, scene);
  expect(remote).toHaveLength(1);
  expect(remote[0]).toMatchObject({ kind: "impact", pitch: 1 });
  expect(remote[0]!.volume).toBeLessThan(0.75);
  expect(effectsFromEvents(botBump)).toEqual([{ kind: "sparks", tick: 9, x: 12, z: -4 }]);

  // A bump under the spark speed throws no sparks, and one under the thud speed is silent too.
  expect(effectsFromEvents(pair(PLAYER_ID, "bot-1", BUMP_SPARK_SPEED - 0.1))).toEqual([]);
  expect(cuesFor(pair(PLAYER_ID, "bot-1", 7.9), PLAYER_ID, noLock, scene)).toEqual([]);
  // A wall impact still plays its own thud and draws no sparks.
  const wall: SimEvent = { ...stamp, kind: "impact", playerId: PLAYER_ID, speed: 20 };
  expect(cuesFor([wall], PLAYER_ID, noLock, scene)).toEqual([{ kind: "impact", volume: 0.75, pitch: 1 }]);
  expect(effectsFromEvents([wall])).toEqual([]);
});

it("WRECK-T44: a bump shakes the camera only when the player's car is in it", () => {
  const hard = shakeFromEvents(pair(PLAYER_ID, "bot-1", 20), PLAYER_ID);
  expect(hard).toBeGreaterThan(0);
  expect(shakeFromEvents(pair("bot-1", PLAYER_ID, 20), PLAYER_ID)).toBe(hard);
  expect(shakeFromEvents(pair("bot-1", "bot-2", 20), PLAYER_ID)).toBe(0);

  // The same in a match: on the tick the player drives into a bot, the match's own events shake the camera.
  const match = createCityMatch(street(), { seed: 3, training: true });
  for (let t = 0; t < 400; t += 1) {
    const events = step(match, 1);
    const { vehicles } = match.snapshot();
    const me = find(vehicles, PLAYER_ID);
    if (!vehicles.some((v) => v.bot && gap(v, me) <= CONTACT + 1e-6)) continue;
    expect(shakeFromEvents(events, PLAYER_ID)).toBeGreaterThan(0);
    return;
  }
  throw new Error("the player never met a bot");
});
