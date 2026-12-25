import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { compileCity, type OsmSnapshot } from "../../src/maps/city-compiler";
import { VEHICLE_KINDS } from "../../src/sim/arena";
import { createIndexedGeometry, parseCity } from "../../src/maps/midtown";
import { createBotBrain, createStreetNav } from "../../src/sim/bots";
import { createCityMatch, MATCH_TICKS, PLAYER_ID } from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_SECONDS, type VehicleKind } from "../../src/sim/contracts";

/** An open field with one street from west to east. */
const origin = { lat: 0, lon: 0 };
const DEGREE_M = 111_320;
const node = (id: number, x: number, z: number) => ({ type: "node" as const, id, lat: -z / DEGREE_M, lon: x / DEGREE_M });
const field = {
  ...compileCity({
    wreckterra: { kind: "openstreetmap", url: "https://example.test", retrievedAt: "2026-12-25T00:00:00.000Z", sha256: "0", bbox: { south: -0.005, west: -0.005, north: 0.005, east: 0.005 }, origin, note: "test" },
    elements: [node(1, -450, 0), node(2, 0, 0), node(3, 450, 0), { type: "way", id: 1, nodes: [1, 2, 3], tags: { highway: "secondary" } }],
  } as OsmSnapshot),
  bounds: { minX: -500, maxX: 500, minZ: -500, maxZ: 500 },
};

/** Speed in metres per second, once a second, with the pedal down from a stop. */
function drive(kind: VehicleKind, where: "street" | "field"): number[] {
  const city = { ...field, spawns: field.spawns.map((s) => ({ ...s, x: where === "street" ? -440 : -400, z: where === "street" ? 0 : 60, heading: Math.PI / 2 })) };
  const match = createCityMatch(city, { seed: 1, playerVehicle: kind, freeDrive: {} });
  const speeds: number[] = [];
  for (let second = 0; second < 8; second += 1) {
    for (let i = 0; i < Math.round(1 / TICK_SECONDS); i += 1) {
      match.submitInput({ v: CONTRACT_VERSION, tick: match.snapshot().tick, playerId: PLAYER_ID, steer: 0, throttle: 1, brake: false });
      match.advance(TICK_SECONDS);
    }
    speeds.push(match.snapshot().vehicles[0]!.speed);
  }
  match.dispose();
  return speeds;
}

it("keeps a car nearly as fast off the road as on it, for every car", () => {
  for (const kind of VEHICLE_KINDS) {
    const [street, open] = [drive(kind, "street"), drive(kind, "field")];
    // The street is still the faster way.
    expect(open.at(-1)! / street.at(-1)!).toBeGreaterThan(0.85);
    expect(open.at(-1)! / street.at(-1)!).toBeLessThan(0.95);
    // And the car picks up speed there as quickly.
    expect(open[0]! / street[0]!).toBeGreaterThan(0.85);
  }
});

/** What a rival does, tick by tick, in a turn that never brings its nose round: at a car beside it, or at one far down the street. */
function throttleInAnEndlessTurn(target: { x: number; z: number }, ticks: number): number[] {
  const match = createCityMatch(field, { seed: 1, bots: 1 });
  const nav = createStreetNav(field, createIndexedGeometry(field));
  const [player, rival] = match.snapshot().vehicles;
  const self = { ...rival!, x: 0, z: 0, heading: 0, speed: 8 };
  const brain = createBotBrain(1);
  const throttles = Array.from({ length: ticks }, (_, tick) =>
    brain.think({ self, vehicles: [{ ...player!, ...target }, self], pickups: [], layout: match.layout, tick, nav }).throttle);
  match.dispose();
  return throttles;
}

it("makes a rival back up when it circles a car, or a street corner, without getting its nose round", () => {
  const beside = throttleInAnEndlessTurn({ x: 8, z: 0 }, 200);
  expect(beside.slice(0, 140).every((t) => t >= 0)).toBe(true);
  expect(beside.slice(140).some((t) => t === -1)).toBe(true);
  // On its way somewhere it gets longer: two whole turns.
  const onTheWay = throttleInAnEndlessTurn({ x: 300, z: 0 }, 480);
  expect(onTheWay.slice(0, 410).every((t) => t >= 0)).toBe(true);
  expect(onTheWay.slice(410).some((t) => t === -1)).toBe(true);
});

it.each(["midtown", "chicago-loop", "sf-downtown", "shibuya"])("keeps travelling rivals on the road itself in %s, at every level", (id) => {
  const city = parseCity(JSON.parse(readFileSync(`public/maps/${id}/city.json`, "utf8")));
  const road = createIndexedGeometry(city);
  for (const difficulty of ["easy", "normal", "hard"] as const) {
    let on = 0;
    let travelled = 0;
    // The first is the seed that every match in the game has.
    for (const seed of [20261124, 2, 3, 4]) {
      const match = createCityMatch(city, { seed, difficulty });
      for (let tick = 0; tick < 25 / TICK_SECONDS; tick += 1) {
        match.advance(TICK_SECONDS);
        const { vehicles, match: state } = match.snapshot();
        if (state.status !== "running") break;
        for (const rival of vehicles) {
          // Near another car it fights, and a fight may leave the road.
          if (!rival.bot || !rival.alive || Math.abs(rival.speed) < 2) continue;
          if (vehicles.some((v) => v !== rival && v.alive && Math.hypot(v.x - rival.x, v.z - rival.z) < 26)) continue;
          travelled += 1;
          if (road.onRoad(rival.x, rival.z)) on += 1;
        }
      }
      match.dispose();
    }
    expect(travelled, difficulty).toBeGreaterThan(2_000);
    expect(on / travelled, `${id}, ${difficulty}`).toBeGreaterThan(0.9);
  }
}, 30_000);

it("lets two cars that circle each other break it up, so a duel is decided in time", () => {
  const city = parseCity(JSON.parse(readFileSync("public/maps/midtown/city.json", "utf8")));
  const nav = createStreetNav(city, createIndexedGeometry(city));
  // In each of these the two went round each other on a square until time ran out, before rivals learned to back up.
  for (const seed of [12, 13, 19]) {
    const match = createCityMatch(city, { seed, bots: 1 });
    const brain = createBotBrain(99);
    for (let tick = 0; tick < MATCH_TICKS && match.snapshot().match.status === "running"; tick += 1) {
      const s = match.snapshot();
      const command = brain.think({ self: s.vehicles[0]!, vehicles: s.vehicles, pickups: s.pickups, layout: match.layout, tick: s.tick, nav });
      match.submitInput({ v: CONTRACT_VERSION, tick: s.tick, playerId: PLAYER_ID, ...command });
      match.advance(TICK_SECONDS);
    }
    expect(match.snapshot().match.status, `seed ${seed}`).not.toBe("running");
    expect(match.snapshot().match.reason, `seed ${seed}`).not.toBe("time-limit");
    match.dispose();
  }
}, 30_000);
