import { readFileSync } from "node:fs";
import { cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it } from "vitest";
import { Hud } from "../../src/game/Hud";
import type { CityData } from "../../src/maps/city-compiler";
import { parseCity } from "../../src/maps/midtown";
import { MINELAYER_DROP_RANGE, MINELAYER_KEEP_AWAY } from "../../src/sim/bots";
import {
  createCityMatch, createCombatMatch, MATCH_TICKS, MINE_DAMAGE, PLAYER_ID, type CityMatchAuthority, type CombatOptions,
} from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_SECONDS, type CombatAuthority, type CombatSnapshot, type SimEvent } from "../../src/sim/contracts";
import { difficultyRules, DIFFICULTIES, type Difficulty } from "../../src/sim/difficulty";

afterEach(cleanup);

const midtown = parseCity(JSON.parse(readFileSync("public/maps/midtown/city.json", "utf8")));
const MINELAYER_ID = "bot-3";

function step(match: CombatAuthority, command: { steer?: number; throttle?: number; brake?: boolean; fire?: boolean } = {}): SimEvent[] {
  match.submitInput({ v: CONTRACT_VERSION, playerId: PLAYER_ID, tick: match.snapshot().tick, steer: 0, throttle: 0, brake: false, ...command });
  match.advance(TICK_SECONDS);
  return match.drainEvents();
}

/** A long straight street with no buildings: the player at x = 0 facing east, the bots further east on the same street. */
function street(spots: number[]): CityData {
  const road = { ...midtown.roads[0]!, points: [[-340, 0], [340, 0]] as [number, number][], nodeIds: [1, 2], width: 14 };
  return {
    ...midtown,
    bounds: { minX: -350, maxX: 350, minZ: -350, maxZ: 350 },
    buildings: [], parks: [], sidewalks: [], trees: [], lamps: [], roads: [road],
    graph: { nodes: [{ id: 1, x: -340, z: 0 }, { id: 2, x: 340, z: 0 }], edges: [{ from: 0, to: 1, length: 680, roadId: road.id, width: 14 }] },
    spawns: [{ x: 0, z: 0, heading: Math.PI / 2 }, ...spots.map((x) => ({ x, z: 0, heading: Math.PI / 2 }))],
  };
}

/** The first seed whose shuffle puts the Minelayer on the street spot at `x`. */
function streetMatch(difficulty: Difficulty, x: number, spots = [x, 300, 320, 340]): CityMatchAuthority {
  const city = street(spots);
  for (let seed = 1; seed < 400; seed += 1) {
    const match = createCityMatch(city, { seed, difficulty });
    if (match.snapshot().vehicles.find((v) => v.playerId === MINELAYER_ID)!.x === x) return match;
  }
  throw new Error("no seed puts the Minelayer there");
}

const minelayerOf = (snapshot: CombatSnapshot) => snapshot.vehicles.find((v) => v.role === "minelayer")!;
const playerOf = (snapshot: CombatSnapshot) => snapshot.vehicles.find((v) => v.playerId === PLAYER_ID)!;
const gapOf = (snapshot: CombatSnapshot) => Math.hypot(minelayerOf(snapshot).x - playerOf(snapshot).x, minelayerOf(snapshot).z - playerOf(snapshot).z);
const mineHits = (events: SimEvent[]) => events.filter((e): e is Extract<SimEvent, { kind: "hit" }> => e.kind === "hit" && e.weapon === "mine");

it("WRECK-T51: a city match has one minelayer and training, World Drive and the arena have none", () => {
  const parked = { ...midtown.spawns[0]!, vx: 0, vz: 0 };
  for (const { id } of DIFFICULTIES) {
    const options: CombatOptions = { seed: 26, difficulty: id };
    const { vehicles } = createCityMatch(midtown, options).snapshot();
    const layers = vehicles.filter((v) => v.role === "minelayer");
    expect(layers).toHaveLength(1);
    expect(layers[0]!.playerId).toBe(MINELAYER_ID);
    expect(layers[0]).toMatchObject({ bot: true, alive: true });
    expect(vehicles.filter((v) => v.role === "rammer")).toHaveLength(1);
    // The Minelayer keeps the body the rng drew: training from the same seed has the same kind on bot-3.
    const training = createCityMatch(midtown, { ...options, training: true }).snapshot().vehicles;
    expect(training.some((v) => "role" in v)).toBe(false);
    expect(training.find((v) => v.playerId === MINELAYER_ID)).toMatchObject({ kind: layers[0]!.kind, special: layers[0]!.special, maxHealth: layers[0]!.maxHealth });
    // Gunners have no role key.
    for (const v of vehicles.filter((x) => x.role === undefined)) expect("role" in v).toBe(false);
  }
  const drive = createCityMatch(midtown, { seed: 5, freeDrive: { start: parked, encounter: { bots: 2 } } }).snapshot().vehicles;
  expect(drive.some((v) => "role" in v)).toBe(false);
  expect(createCombatMatch({ seed: 26 }).snapshot().vehicles.some((v) => "role" in v)).toBe(false);
  expect(createCityMatch(midtown, { seed: 26, bots: 3 }).snapshot().vehicles.some((v) => v.role === "minelayer")).toBe(false);

  // A restart makes the same Minelayer again.
  const again = createCityMatch(midtown, { seed: 26 });
  const before = minelayerOf(again.snapshot());
  for (let i = 0; i < 30; i += 1) step(again);
  again.restart();
  expect(minelayerOf(again.snapshot())).toEqual(before);
});

/** A match played to its end with the same scripted driving every time. */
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

/** Whether `target` lies within `range` of `from` and within `cone` radians of straight behind it. */
function behind(from: { x: number; z: number; heading: number }, target: { x: number; z: number }, range: number, cone: number): boolean {
  let off = Math.atan2(target.x - from.x, target.z - from.z) - from.heading;
  while (off > Math.PI) off -= Math.PI * 2;
  while (off < -Math.PI) off += Math.PI * 2;
  return Math.hypot(target.x - from.x, target.z - from.z) <= range && Math.PI - Math.abs(off) <= cone;
}

it("WRECK-T51: a minelayer never fires and drops mines only behind it after the grace period", () => {
  let dropped = 0;
  let streetDrops = 0;
  // A parked player (the street scenario) is what a Minelayer runs from, so it is the one that drops.
  for (const level of ["easy", "normal", "hard"] as const) {
    const rules = difficultyRules(level);
    const matches = [
      { street: false, play: () => playOut({ seed: 26, difficulty: level }) },
      {
        street: true,
        play: () => {
          const match = streetMatch(level, 60);
          const log: { events: SimEvent[]; before: CombatSnapshot }[] = [];
          for (let t = 0; t < 900; t += 1) {
            const before = match.snapshot();
            log.push({ events: step(match, { brake: true }), before });
          }
          return log;
        },
      },
    ];
    for (const { street, play } of matches) {
      const log = play();
      const events = log.flatMap((entry) => entry.events);
      expect(events.filter((e) => (e.kind === "shot" || e.kind === "missile-launched") && e.playerId === MINELAYER_ID)).toEqual([]);
      for (const { events: tickEvents, before } of log) {
        for (const e of tickEvents) {
          if (e.kind !== "mine-laid" || e.playerId !== MINELAYER_ID) continue;
          dropped += 1;
          if (street) streetDrops += 1;
          expect(e.tick).toBeGreaterThanOrEqual(rules.botGraceTicks);
          // The state it decided on: a car it hunts within range and behind it. In the street scenario only the player is near.
          const me = minelayerOf(before);
          const victims = before.vehicles.filter((v) => v.alive && v.playerId !== MINELAYER_ID);
          expect(victims.some((v) => behind(me, v, MINELAYER_DROP_RANGE, 0.6))).toBe(true);
          if (street) expect(behind(me, playerOf(before), MINELAYER_DROP_RANGE, 0.6)).toBe(true);
        }
      }
      // The same seed replays identically.
      expect(play().flatMap((entry) => entry.events)).toEqual(events);
    }
  }
  expect(dropped).toBeGreaterThan(0);
  expect(streetDrops).toBeGreaterThan(0);
}, 120_000);

/** Steer the player's car at a point, at a steady throttle. */
function driveAt(match: CombatAuthority, x: number, z: number): SimEvent[] {
  const me = playerOf(match.snapshot());
  let error = Math.atan2(x - me.x, z - me.z) - me.heading;
  while (error > Math.PI) error -= Math.PI * 2;
  while (error < -Math.PI) error += Math.PI * 2;
  return step(match, { steer: Math.max(-1, Math.min(1, -error * 2.5)), throttle: 0.6 });
}

it("WRECK-T51: a minelayer's mine deals level-scaled damage and the player's does not", () => {
  const scaled = new Set<number>();
  for (const level of ["easy", "normal", "hard"] as const) {
    const match = streetMatch(level, 60);
    // The player sits still until the Minelayer has laid a mine, then drives onto it.
    let laid: { x: number; z: number } | undefined;
    const hits: ReturnType<typeof mineHits> = [];
    for (let t = 0; t < 1500 && hits.length === 0; t += 1) {
      laid ??= match.snapshot().mines?.find((m) => m.ownerId === MINELAYER_ID);
      const events = laid ? driveAt(match, laid.x, laid.z) : step(match, { brake: true });
      hits.push(...mineHits(events));
    }
    expect(laid).toBeDefined();
    expect(hits).toHaveLength(1);
    const damage = Math.round(MINE_DAMAGE * difficultyRules(level).botDamageScale);
    expect(hits[0]).toMatchObject({ kind: "hit", playerId: MINELAYER_ID, targetId: PLAYER_ID, weapon: "mine", damage });
    expect(damage).toBeLessThan(MINE_DAMAGE);
    scaled.add(damage);
  }
  // Each level scales it differently.
  expect(scaled.size).toBe(3);

  // A mine the player laid still deals the full MINE_DAMAGE to a bot, on any level.
  for (const level of ["easy", "hard"] as const) {
    const spawn = midtown.spawns[0]!;
    const back = 25;
    const trap = createCityMatch(midtown, {
      seed: 5,
      difficulty: level,
      freeDrive: {
        start: { ...spawn, vx: 0, vz: 0 },
        followers: [{
          kind: "rivet", x: spawn.x - Math.sin(spawn.heading) * back, z: spawn.z - Math.cos(spawn.heading) * back,
          heading: spawn.heading, speed: 0, condition: { health: 100, missiles: 0, specialCooldown: 0 },
        }],
      },
    });
    const all = step(trap, { brake: true, ...{ mine: true } as object });
    for (let i = 0; i < 400 && mineHits(all).length === 0; i += 1) all.push(...step(trap, { brake: true }));
    expect(mineHits(all)[0]).toMatchObject({ playerId: PLAYER_ID, targetId: "bot-1", weapon: "mine", damage: MINE_DAMAGE });
  }
}, 60_000);

it("WRECK-T51: a minelayer keeps away from a player on its tail", () => {
  for (const spot of [15, 60]) {
    const level: Difficulty = "hard";
    const grace = difficultyRules(level).botGraceTicks;
    const match = streetMatch(level, spot);
    const gaps: number[] = [];
    for (let t = 0; t < 900; t += 1) {
      step(match, { brake: true });
      gaps.push(gapOf(match.snapshot()));
    }
    // From the first tick after the grace period that finds it inside the keep-away distance...
    const close = gaps.findIndex((gap, t) => t + 1 >= grace && gap < MINELAYER_KEEP_AWAY);
    expect(close).toBeGreaterThanOrEqual(0);
    // ...the distance grows over the next two seconds, and it never closes in on the player like a gunner.
    expect(gaps[close + 2 * 60]!).toBeGreaterThan(gaps[close]!);
    expect(Math.min(...gaps.slice(close))).toBeGreaterThan(MINELAYER_KEEP_AWAY / 2);
  }
});

function hud(snapshot: CombatSnapshot) {
  return render(createElement(Hud, { snapshot, onRestart: () => undefined, muted: false, onToggleSound: () => undefined }));
}

it("WRECK-T51: the minelayer has its own look and radar marker", () => {
  const snapshot = createCityMatch(midtown, { seed: 26 }).snapshot();
  const view = hud(snapshot);
  expect(screen.getAllByLabelText("Minelayer")).toHaveLength(1);
  expect(screen.getAllByLabelText("Rammer")).toHaveLength(1);
  view.unmount();

  // A wrecked Minelayer's marker is gone, and the Rammer's stays.
  const wrecked = { ...snapshot, vehicles: snapshot.vehicles.map((v) => (v.role === "minelayer" ? { ...v, alive: false, health: 0 } : v)) };
  hud(wrecked);
  expect(screen.queryByLabelText("Minelayer")).toBeNull();
  expect(screen.getAllByLabelText("Rammer")).toHaveLength(1);
  cleanup();

  // Without the role a bot gets the round marker only.
  hud({ ...snapshot, vehicles: snapshot.vehicles.map(({ role: _role, ...v }) => v) } as CombatSnapshot);
  expect(screen.queryByLabelText("Minelayer")).toBeNull();
});
