import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { jumpLift, rampPose } from "../../src/game/CityScene";
import type { CityData } from "../../src/maps/city-compiler";
import { createIndexedGeometry, parseCity } from "../../src/maps/midtown";
import { CITY_RAMPS, RAMP_CLEAR_M, cityRamps } from "../../src/sim/city-ramps";
import { createCityMatch, MATCH_TICKS, PLAYER_ID, RAMP_AIR_TICKS, type CityMatchAuthority, type CombatOptions } from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_SECONDS, type SimEvent } from "../../src/sim/contracts";
import { DIFFICULTIES } from "../../src/sim/difficulty";

const midtown = parseCity(JSON.parse(readFileSync("public/maps/midtown/city.json", "utf8")));
const RAMP_MIN_SPEED = 6;

/** A straight street along x with no buildings, wide enough to cross: the player's spawn is the caller's, the bots start far east. */
function street(player: { x: number; z: number; heading: number }, width = 80, half = 340): CityData {
  const road = { ...midtown.roads[0]!, points: [[-half, 0], [half, 0]] as [number, number][], nodeIds: [1, 2], width };
  return {
    ...midtown,
    bounds: { minX: -350, maxX: 350, minZ: -350, maxZ: 350 },
    buildings: [], parks: [], sidewalks: [], trees: [], lamps: [], roads: [road],
    graph: { nodes: [{ id: 1, x: -half, z: 0 }, { id: 2, x: half, z: 0 }], edges: [{ from: 0, to: 1, length: 2 * half, roadId: road.id, width }] },
    spawns: [player, ...[300, 310, 320, 330].map((x) => ({ x, z: 0, heading: -Math.PI / 2 }))],
  };
}

function step(match: CityMatchAuthority, throttle: number, steer = 0): SimEvent[] {
  match.submitInput({ v: CONTRACT_VERSION, playerId: PLAYER_ID, tick: match.snapshot().tick, steer, throttle, brake: false });
  match.advance(TICK_SECONDS);
  return match.drainEvents();
}

const player = (match: CityMatchAuthority) => match.snapshot().vehicles[0]!;

it("WRECK-T62: city ramps lie along long real streets clear of spawns and pads", () => {
  const { pads } = createCityMatch(midtown, { seed: 1 }).layout;
  const ramps = cityRamps(midtown, pads);
  expect(ramps).toHaveLength(CITY_RAMPS);
  expect(cityRamps(midtown, pads)).toEqual(ramps);

  const geometry = createIndexedGeometry(midtown);
  const { bounds } = midtown;
  for (const ramp of ramps) {
    expect(geometry.onRoad(ramp.x, ramp.z)).toBe(true);
    expect(geometry.solidAt(ramp.x, ramp.z)).toBe(false);
    expect(ramp.x).toBeGreaterThan(bounds.minX);
    expect(ramp.x).toBeLessThan(bounds.maxX);
    expect(ramp.z).toBeGreaterThan(bounds.minZ);
    expect(ramp.z).toBeLessThan(bounds.maxZ);
    for (const other of [...midtown.spawns, ...pads]) expect(Math.hypot(other.x - ramp.x, other.z - ramp.z)).toBeGreaterThanOrEqual(RAMP_CLEAR_M);
    // It lies along a long, wide street: some edge of at least 50 m and 8 m runs through its centre in its heading, either way.
    const along = midtown.graph.edges.some((edge) => {
      const a = midtown.graph.nodes[edge.from]!;
      const b = midtown.graph.nodes[edge.to]!;
      const length = Math.hypot(b.x - a.x, b.z - a.z);
      const offLine = Math.abs((b.x - a.x) * (ramp.z - a.z) - (b.z - a.z) * (ramp.x - a.x)) / length;
      const heading = Math.atan2(b.x - a.x, b.z - a.z);
      return length >= 50 && edge.width >= 8 && offLine < 0.01 && Math.abs(Math.cos(ramp.heading! - heading)) > 0.9999;
    });
    expect(along).toBe(true);
  }
  // The ramps keep clear of one another, and the first is a short drive from where the player starts.
  for (const [i, a] of ramps.entries()) for (const b of ramps.slice(i + 1)) expect(Math.hypot(a.x - b.x, a.z - b.z)).toBeGreaterThanOrEqual(RAMP_CLEAR_M);
  const start = midtown.spawns[0]!;
  expect(Math.hypot(ramps[0]!.x - start.x, ramps[0]!.z - start.z)).toBeGreaterThanOrEqual(30);

  // A city whose streets are all short has no ramps.
  const short = street({ x: 0, z: 0, heading: 0 }, 14, 20);
  expect(cityRamps(short, [])).toEqual([]);
});

it("WRECK-T62: a car driven up a city ramp at speed leaves the ground and lands further down the street", () => {
  const match = createCityMatch(street({ x: -60, z: 0, heading: Math.PI / 2 }), { seed: 62 });
  const [ramp] = match.layout.ramps;
  expect(ramp).toMatchObject({ x: 0, z: 0, heading: Math.PI / 2 });

  let launches = 0;
  let takeoff: number | null = null;
  let airTicks = 0;
  let landed: number | null = null;
  for (let t = 0; t < 600 && landed === null; t += 1) {
    const events = step(match, 1);
    launches += events.filter((e) => e.kind === "launch" && e.playerId === PLAYER_ID).length;
    const car = player(match);
    if (car.airborne > 0) {
      takeoff ??= car.x;
      airTicks += 1;
    } else if (takeoff !== null) landed = car.x;
  }
  expect(launches).toBe(1);
  expect(airTicks).toBe(RAMP_AIR_TICKS);
  expect(takeoff).not.toBeNull();
  expect(Math.abs(takeoff!)).toBeLessThanOrEqual(ramp!.halfZ + 1);
  expect(landed).toBeGreaterThan(takeoff! + 5);
});

it("WRECK-T62: a slow car or a car crossing a ramp side-on stays on the ground", () => {
  // Slow: a governor holds the car under the launch speed all the way across the ramp.
  const slow = createCityMatch(street({ x: -60, z: 0, heading: Math.PI / 2 }), { seed: 62 });
  let crossed = false;
  let fastest = 0;
  for (let t = 0; t < 1500 && !crossed; t += 1) {
    const events = step(slow, player(slow).speed < 4 ? 1 : 0);
    expect(events.filter((e) => e.kind === "launch")).toHaveLength(0);
    expect(player(slow).airborne).toBe(0);
    fastest = Math.max(fastest, player(slow).speed);
    crossed = player(slow).x > 4;
  }
  expect(crossed).toBe(true);
  expect(fastest).toBeLessThan(RAMP_MIN_SPEED);

  // Side-on: at full throttle, across the ramp at 90 degrees to it.
  const across = createCityMatch(street({ x: 0, z: -35, heading: 0 }), { seed: 62 });
  const [ramp] = across.layout.ramps;
  expect(ramp).toMatchObject({ x: 0, z: 0 });
  let overRamp = 0;
  let top = 0;
  for (let t = 0; t < 600 && player(across).z < 20; t += 1) {
    const events = step(across, 1);
    expect(events.filter((e) => e.kind === "launch")).toHaveLength(0);
    const car = player(across);
    expect(car.airborne).toBe(0);
    if (Math.abs(car.x) <= ramp!.halfZ && Math.abs(car.z) <= ramp!.halfX) { overRamp += 1; top = Math.max(top, car.speed); }
  }
  expect(overRamp).toBeGreaterThan(0);
  expect(top).toBeGreaterThanOrEqual(RAMP_MIN_SPEED);
});

it("WRECK-T62: every level match has ramps and Training and World Drive have none", () => {
  for (const { id } of DIFFICULTIES) {
    expect(createCityMatch(midtown, { seed: 62, difficulty: id }).layout.ramps).toHaveLength(CITY_RAMPS);
  }
  const start = midtown.spawns[0]!;
  const drive = { start: { x: start.x, z: start.z, heading: start.heading, vx: 0, vz: 0 } };
  expect(createCityMatch(midtown, { seed: 62, training: true }).layout.ramps).toEqual([]);
  expect(createCityMatch(midtown, { seed: 62, freeDrive: drive }).layout.ramps).toEqual([]);
  expect(createCityMatch(midtown, { seed: 62, freeDrive: { ...drive, encounter: { bots: 2 } } }).layout.ramps).toEqual([]);
});

it("WRECK-T62: the scene draws each ramp along its street and a launched car rises and falls in an arc", () => {
  const { ramps } = createCityMatch(midtown, { seed: 62 }).layout;
  for (const ramp of ramps) expect(rampPose(ramp)).toEqual({ x: ramp.x, z: ramp.z, rotationY: ramp.heading });
  // A ramp without a heading (the arena's) is drawn axis-aligned.
  expect(rampPose({ x: 3, z: 4, halfX: 1, halfZ: 2 })).toEqual({ x: 3, z: 4, rotationY: 0 });

  expect(jumpLift(0)).toEqual({ lift: 0, pitch: 0 });
  const peak = jumpLift(RAMP_AIR_TICKS / 2);
  expect(peak.lift).toBeCloseTo(1.4, 9);
  const early = jumpLift(RAMP_AIR_TICKS * 0.75);
  const late = jumpLift(RAMP_AIR_TICKS * 0.25);
  expect(early.lift).toBeGreaterThan(0);
  expect(early.lift).toBeLessThan(peak.lift);
  expect(late.lift).toBeGreaterThan(0);
  expect(late.lift).toBeLessThan(peak.lift);
  // The nose is up early (negative) and down late.
  expect(early.pitch).toBeLessThan(0);
  expect(late.pitch).toBeGreaterThan(0);
  expect(jumpLift(RAMP_AIR_TICKS).pitch).toBeCloseTo(-0.12, 9);
});

/** Training and World Drive as they were on main before ramps, hashed from the snapshot and events of a scripted drive. */
function traceHash(options: CombatOptions): string {
  const match = createCityMatch(midtown, options);
  const runs = [match.snapshot()];
  const events = match.drainEvents();
  expect(match.layout.ramps).toEqual([]);
  const launches: SimEvent[] = [];
  for (let tick = 0; tick < 1800; tick += 1) {
    // Each tick's events are drained here and, as when the pins were taken, kept out of the hash.
    launches.push(...step(match, tick % 120 < 90 ? 1 : 0.3, tick % 90 < 30 ? 0.15 : 0).filter((e) => e.kind === "launch"));
    // No ramp, so no car ever leaves the ground: the ramp code is inert here.
    expect(match.snapshot().vehicles.every((car) => car.airborne === 0)).toBe(true);
    if (tick % 100 === 0) runs.push(match.snapshot());
  }
  expect(launches).toEqual([]);
  events.push(...match.drainEvents());
  return createHash("sha256").update(JSON.stringify([runs, events, match.snapshot()], (_key, value) => typeof value === "number" ? Number(value.toFixed(6)) : value)).digest("hex");
}

it("WRECK-T62: Training and World Drive replay exactly as before", () => {
  const start = midtown.spawns[0]!;
  const drive = { start: { x: start.x, z: start.z, heading: start.heading, vx: 0, vz: 0 } };
  // Both pins are the CI run's values at WRECK-T62's head: the pins first written from main did not match CI (the
  // scripted drive differed from the one they were taken with). Neither mode loads a ramp (cityPlace skips cityRamps
  // for Training and World Drive, and their driveCity path is unchanged with no ramps), and traceHash checks that
  // no car leaves the ground and no launch comes. Taken again when Midtown's map gained its missing landmarks; src/sim
  // did not change then. Taken again on purpose when cars became nearly as fast off the road as on it, and rivals stopped circling.
  // Every pin here was taken again on purpose when the match got its own sine and cosine (src/sim/exact-math.ts), so that it is the same on every device.
  expect(traceHash({ seed: 26, training: true })).toBe("e01a4bda7be1d2df28427c2cd6cde7e4a33a015d6e899c3c2c69a5aec977bf4f");
  // WRECK-T74 re-pinned World Drive's part on purpose: a bot's shockwave now follows the level. Training's part is unchanged.
  expect(traceHash({ seed: 26, freeDrive: { ...drive, encounter: { bots: 2 } } })).toBe("b4e345dded935bd2d9809bf22a84800ee0a89aecc45b524fef0debff470d0e72");
  expect(MATCH_TICKS).toBeGreaterThan(1800);
}, 30_000);
