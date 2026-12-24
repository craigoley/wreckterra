import { readFileSync } from "node:fs";
import { cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it } from "vitest";
import { Hud } from "../../src/game/Hud";
import type { CityData } from "../../src/maps/city-compiler";
import { createIndexedGeometry, parseCity } from "../../src/maps/midtown";
import { VEHICLE_SPECS } from "../../src/sim/arena";
import { RAM_CHARGE_RANGE } from "../../src/sim/bots";
import {
  createCityMatch, createCombatMatch, MATCH_TICKS, PLAYER_ID, RAM_COOLDOWN_TICKS, RAM_DAMAGE, RAM_MIN_SPEED, RAM_SLOW,
  type CityMatchAuthority, type CombatOptions,
} from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_SECONDS, type CombatAuthority, type CombatSnapshot, type SimEvent } from "../../src/sim/contracts";
import { difficultyRules, DIFFICULTIES, type Difficulty } from "../../src/sim/difficulty";

afterEach(cleanup);

const midtown = parseCity(JSON.parse(readFileSync("public/maps/midtown/city.json", "utf8")));
const RAMMER_ID = "bot-4";

function step(match: CombatAuthority, command: { steer?: number; throttle?: number; brake?: boolean; fire?: boolean } = {}): SimEvent[] {
  match.submitInput({ v: CONTRACT_VERSION, playerId: PLAYER_ID, tick: match.snapshot().tick, steer: 0, throttle: 0, brake: false, ...command });
  match.advance(TICK_SECONDS);
  return match.drainEvents();
}

/** A long straight street with no buildings: the player at x = 0 facing west, four bots lined up to the east, facing it. */
function street(): CityData {
  const road = { ...midtown.roads[0]!, points: [[-340, 0], [340, 0]] as [number, number][], nodeIds: [1, 2], width: 14 };
  return {
    ...midtown,
    bounds: { minX: -350, maxX: 350, minZ: -350, maxZ: 350 },
    buildings: [], parks: [], sidewalks: [], trees: [], lamps: [], roads: [road],
    graph: { nodes: [{ id: 1, x: -340, z: 0 }, { id: 2, x: 340, z: 0 }], edges: [{ from: 0, to: 1, length: 680, roadId: road.id, width: 14 }] },
    spawns: [{ x: 0, z: 0, heading: -Math.PI / 2 }, ...[60, 100, 140, 180].map((x) => ({ x, z: 0, heading: -Math.PI / 2 }))],
  };
}

/** The first seed whose shuffle puts the Rammer on the spawn nearest the player, so nothing stands between them. */
function streetMatch(difficulty: Difficulty): CityMatchAuthority {
  const city = street();
  for (let seed = 1; seed < 200; seed += 1) {
    const match = createCityMatch(city, { seed, difficulty });
    if (match.snapshot().vehicles.find((v) => v.playerId === RAMMER_ID)!.x === 60) return match;
  }
  throw new Error("no seed puts the Rammer nearest the player");
}

const rammerOf = (snapshot: CombatSnapshot) => snapshot.vehicles.find((v) => v.role === "rammer")!;
const playerOf = (snapshot: CombatSnapshot) => snapshot.vehicles.find((v) => v.playerId === PLAYER_ID)!;
const rams = (events: SimEvent[]) => events.filter((e) => e.kind === "hit" && e.weapon === "ram");

it("WRECK-T43: a city match has one rammer and training and World Drive have none", () => {
  const parked = { ...midtown.spawns[0]!, vx: 0, vz: 0 };
  for (const { id } of DIFFICULTIES) {
    const options: CombatOptions = { seed: 26, difficulty: id };
    const { vehicles } = createCityMatch(midtown, options).snapshot();
    const rammers = vehicles.filter((v) => v.role === "rammer");
    expect(rammers).toHaveLength(1);
    const rammer = rammers[0]!;
    expect(rammer.playerId).toBe(vehicles.filter((v) => v.bot).at(-1)!.playerId);
    expect(rammer).toMatchObject({ kind: "rivet", special: "afterburner", bot: true, health: VEHICLE_SPECS.rivet.maxHealth, maxHealth: VEHICLE_SPECS.rivet.maxHealth });
    // The gunners have no role key; the one other special bot is the Minelayer (WRECK-T51).
    for (const other of vehicles.filter((v) => v !== rammer && v.role !== "minelayer")) expect("role" in other).toBe(false);

    // The Rammer draws nothing of its own: a training match from the same seed has the same spawns and kinds.
    const training = createCityMatch(midtown, { ...options, training: true }).snapshot().vehicles;
    expect(training.some((v) => "role" in v)).toBe(false);
    expect(training.map(({ x, z, heading }) => ({ x, z, heading }))).toEqual(vehicles.map(({ x, z, heading }) => ({ x, z, heading })));
    expect(training.slice(0, 4).map((v) => v.kind)).toEqual(vehicles.slice(0, 4).map((v) => v.kind));
  }

  const drive = createCityMatch(midtown, { seed: 5, freeDrive: { start: parked, encounter: { bots: 2 } } }).snapshot().vehicles;
  expect(drive.filter((v) => v.bot)).toHaveLength(2);
  expect(drive.some((v) => "role" in v)).toBe(false);
  expect(createCityMatch(midtown, { seed: 5, freeDrive: { start: parked } }).snapshot().vehicles.some((v) => "role" in v)).toBe(false);
  expect(createCombatMatch({ seed: 26 }).snapshot().vehicles.some((v) => "role" in v)).toBe(false);
  expect(createCityMatch(midtown, { seed: 26, bots: 3 }).snapshot().vehicles.some((v) => "role" in v)).toBe(false);

  // A restart makes the same Rammer again.
  const again = createCityMatch(midtown, { seed: 26 });
  const before = rammerOf(again.snapshot());
  for (let i = 0; i < 30; i += 1) step(again);
  again.restart();
  expect(rammerOf(again.snapshot())).toEqual(before);
});

it("WRECK-T43: a charging rammer that hits a car deals scaled ram damage once per cooldown", () => {
  // The Rammer reaches a player who sets off at tick 130 on the fall of the grace period (hard: 150 ticks).
  const level: Difficulty = "hard";
  const rules = difficultyRules(level);
  const match = streetMatch(level);
  const all: SimEvent[] = [];
  let rammed: { tick: number; before: CombatSnapshot; after: CombatSnapshot } | null = null;
  for (let t = 0; t < 600 && !(rammed && t > rammed.tick + 3 * RAM_COOLDOWN_TICKS); t += 1) {
    const before = match.snapshot();
    const events = step(match, t >= 130 ? { throttle: 0.5 } : { brake: true });
    all.push(...events);
    const after = match.snapshot();
    if (!rammed && rams(events).length > 0) rammed = { tick: after.tick, before, after };
  }
  expect(rammed).not.toBeNull();
  const { tick, before, after } = rammed!;
  expect(tick).toBeGreaterThanOrEqual(rules.botGraceTicks);
  const first = rams(all.filter((e) => e.tick === tick));
  expect(first).toHaveLength(1);
  expect(first[0]).toMatchObject({ kind: "hit", weapon: "ram", playerId: RAMMER_ID, targetId: PLAYER_ID });
  const dealt = (first[0] as Extract<SimEvent, { kind: "hit" }>).damage;
  expect(dealt).toBeCloseTo(RAM_DAMAGE * rules.botDamageScale, 6);

  // The struck car lost exactly that much (nothing else hit it on that tick) and keeps RAM_SLOW of its speed.
  const others = all.filter((e) => e.tick === tick && e.kind === "hit" && e.targetId === PLAYER_ID && e.weapon !== "ram");
  expect(others).toEqual([]);
  expect(playerOf(before).health - playerOf(after).health).toBeCloseTo(dealt, 6);
  expect(playerOf(before).speed).toBeGreaterThan(RAM_MIN_SPEED * 0.5);
  expect(playerOf(after).speed / playerOf(before).speed).toBeGreaterThan(RAM_SLOW * 0.75);
  expect(playerOf(after).speed / playerOf(before).speed).toBeLessThan(RAM_SLOW * 1.25);

  // Contact on the following ticks, inside the cooldown, deals nothing more.
  const inCooldown = all.filter((e) => e.tick > tick && e.tick < tick + RAM_COOLDOWN_TICKS);
  expect(rams(inCooldown)).toEqual([]);
  for (const e of all.filter((x) => x.kind === "hit" && x.weapon === "ram")) expect(e.tick).toBeGreaterThanOrEqual(rules.botGraceTicks);

  // Against a parked car the Rammer keeps pushing after the cooldown, but at a crawl: only a push, no damage.
  const parked = streetMatch(level);
  const log: { events: SimEvent[]; after: CombatSnapshot }[] = [];
  for (let t = 0; t < 900 && parked.snapshot().match.status === "running"; t += 1) log.push({ events: step(parked, { brake: true }), after: parked.snapshot() });
  const firstRam = log.findIndex((entry) => rams(entry.events).length > 0);
  expect(firstRam).toBeGreaterThanOrEqual(0);
  const crawling = log.filter(({ after }, i) => {
    const gap = Math.hypot(rammerOf(after).x - playerOf(after).x, rammerOf(after).z - playerOf(after).z);
    return i >= firstRam + RAM_COOLDOWN_TICKS && gap < 2.45 && Math.abs(rammerOf(after).speed) < RAM_MIN_SPEED / 2;
  });
  expect(crawling.length).toBeGreaterThanOrEqual(5);
  expect(crawling.flatMap(({ events }) => rams(events))).toEqual([]);

  // A ram that wrecks a car is a wreck by the Rammer, on the same tick.
  const killing = log.find((entry) => entry.events.some((e) => e.kind === "wrecked" && e.playerId === PLAYER_ID));
  expect(killing).toBeDefined();
  expect(rams(killing!.events)).toHaveLength(1);
  expect(killing!.events).toContainEqual(expect.objectContaining({ kind: "wrecked", playerId: PLAYER_ID, byId: RAMMER_ID }));
});

it("WRECK-T43: a ram does nothing before the grace period", () => {
  // Easy waits 420 ticks. A parked player is reached by the Rammer long before that, and at speed.
  const level: Difficulty = "easy";
  const match = streetMatch(level);
  const all: SimEvent[] = [];
  let closest = Infinity;
  let fastestNear = 0;
  for (let t = 0; t < difficultyRules(level).botGraceTicks - 1; t += 1) {
    all.push(...step(match, { brake: true }));
    const snap = match.snapshot();
    const gap = Math.hypot(rammerOf(snap).x - playerOf(snap).x, rammerOf(snap).z - playerOf(snap).z);
    closest = Math.min(closest, gap);
    if (gap < 12) fastestNear = Math.max(fastestNear, Math.abs(rammerOf(snap).speed));
  }
  expect(closest).toBeLessThan(2.6);
  expect(fastestNear).toBeGreaterThan(RAM_MIN_SPEED);
  expect(rams(all)).toEqual([]);
  expect(all.filter((e) => e.kind === "special" && e.playerId === RAMMER_ID)).toEqual([]);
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

it("WRECK-T43: a rammer never fires and charges only after the grace period", () => {
  const geometry = createIndexedGeometry(midtown);
  for (const level of ["normal", "hard"] as const) {
    const options: CombatOptions = { seed: 26, difficulty: level };
    const log = playOut(options);
    const rules = difficultyRules(level);
    const events = log.flatMap((entry) => entry.events);
    expect(events.filter((e) => (e.kind === "shot" || e.kind === "missile-launched") && e.playerId === RAMMER_ID)).toEqual([]);
    for (const { events: tickEvents, before } of log) {
      for (const e of tickEvents) {
        if (e.kind !== "special" || e.playerId !== RAMMER_ID) continue;
        expect(e.tick).toBeGreaterThanOrEqual(rules.botGraceTicks);
        // The state the Rammer decided on: some car within range, in plain sight and nearly dead ahead.
        const me = before.vehicles.find((v) => v.playerId === RAMMER_ID)!;
        const targets = before.vehicles.filter((v) => v.alive && v.playerId !== RAMMER_ID).filter((v) => {
          const gap = Math.hypot(v.x - me.x, v.z - me.z);
          let off = Math.atan2(v.x - me.x, v.z - me.z) - me.heading;
          while (off > Math.PI) off -= Math.PI * 2;
          while (off < -Math.PI) off += Math.PI * 2;
          return gap <= RAM_CHARGE_RANGE && Math.abs(off) <= 0.35 && geometry.clear(me.x, me.z, v.x, v.z);
        });
        expect(targets.length).toBeGreaterThan(0);
      }
    }
    // The same seed replays identically.
    expect(playOut(options).flatMap((entry) => entry.events)).toEqual(events);
  }
  // The charge is not dead code: a Rammer on a clear street lights its afterburner once the grace is over.
  const match = streetMatch("hard");
  const all: SimEvent[] = [];
  for (let t = 0; t < 300; t += 1) all.push(...step(match, { brake: true }));
  const lit = all.filter((e) => e.kind === "special" && e.playerId === RAMMER_ID);
  expect(lit.length).toBeGreaterThan(0);
  expect(lit[0]!.tick).toBeGreaterThanOrEqual(difficultyRules("hard").botGraceTicks);
});

function hud(snapshot: CombatSnapshot) {
  return render(createElement(Hud, { snapshot, onRestart: () => undefined, muted: false, onToggleSound: () => undefined }));
}

it("WRECK-T43: the rammer looks different, shows on the radar and warns when it charges", () => {
  const match = streetMatch("hard");
  let charging: CombatSnapshot | null = null;
  for (let t = 0; t < 300 && !charging; t += 1) {
    step(match, { brake: true });
    const snap = match.snapshot();
    if (rammerOf(snap).boost > 0) charging = snap;
  }
  expect(charging).not.toBeNull();
  const snapshot = charging!;
  const warning = () => screen.queryByText("Rammer charging!");

  // The running match shows the Rammer on the radar, and the warning while it burns at the player.
  const view = hud(snapshot);
  expect(screen.getAllByLabelText("Rammer")).toHaveLength(1);
  expect(warning()).not.toBeNull();
  expect(warning()!.getAttribute("aria-live")).toBe("assertive");
  expect(warning()!.className).toContain("ram-warning");
  view.unmount();

  const edit = (change: Partial<ReturnType<typeof rammerOf>>): CombatSnapshot => ({
    ...snapshot,
    vehicles: snapshot.vehicles.map((v) => (v.role === "rammer" ? { ...v, ...change } : v)),
  });
  const shows = (next: CombatSnapshot) => {
    const { unmount } = hud(next);
    const seen = warning() !== null;
    unmount();
    return seen;
  };
  const rammer = rammerOf(snapshot);
  expect(shows(edit({}))).toBe(true);
  // Turned away, out of boost, out of range or wrecked: no warning.
  expect(shows(edit({ heading: rammer.heading + Math.PI }))).toBe(false);
  expect(shows(edit({ boost: 0 }))).toBe(false);
  expect(shows(edit({ x: rammer.x + 100 }))).toBe(false);
  expect(shows(edit({ alive: false, health: 0 }))).toBe(false);
  // A plain bot with boost raises no warning, and the radar marks it with the round marker only.
  const plain = { ...snapshot, vehicles: snapshot.vehicles.map(({ role: _role, ...v }) => v) } as CombatSnapshot;
  expect(shows(plain)).toBe(false);
  hud(plain);
  expect(screen.queryByLabelText("Rammer")).toBeNull();
});
