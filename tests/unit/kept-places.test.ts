// @vitest-environment node
import { expect, it } from "vitest";
import { buildTileCity } from "../../src/maps/build-tile-city";
import type { CityData } from "../../src/maps/city-compiler";
import { fetchTileFeatures } from "../../src/maps/live-tiles";
import { createIndexedGeometry } from "../../src/maps/midtown";
import { lowWalls, type Scenery } from "../../src/maps/scenery";
import { LIVE_HALF_SIZE_M } from "../../src/maps/tile-city";
import { createBotBrain, createStreetNav } from "../../src/sim/bots";
import { CITY_PAD_RADIUS, createCityMatch, PLAYER_ID } from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_RATE, TICK_SECONDS } from "../../src/sim/contracts";
import { VEHICLE_RADIUS } from "../../src/sim/world";
import { fetchFrom, keptPlaces, type KeptPlace } from "../places/replay";

/** What each place was kept for. Losing it means that the game stopped drawing it at real addresses. */
const KNOWN_FOR: Record<string, (scenery: Scenery, city: CityData) => Record<string, boolean>> = {
  "Bibury, England": (s) => ({ "a stream to drive through": s.streams!.water.length > 0, "stone walls and hedges": s.things!.length > 50 }),
  "Zhouzhuang, China": (s) => ({ canals: s.water.length > 10, "bridges over them": s.decks.length > 0 }),
  "Copacabana, Rio de Janeiro": (s, city) => ({ "a beach": s.shore!.wet.length > 0, "tall buildings": city.buildings.some((b) => b.height > 30) }),
  "Fort Pitt, Pittsburgh": (s, city) => ({ rivers: s.water.length > 0, "bridges with steel above the deck": s.spans.length > 0, "a fountain": s.fountains.length > 0, trees: city.trees.length > 100 }),
};

const build = async (place: KeptPlace): Promise<CityData> => {
  const tiles = await fetchTileFeatures({ center: place.center, halfSizeM: LIVE_HALF_SIZE_M }, { fetchImpl: fetchFrom(place), waiting: new Promise(() => undefined) });
  const built = buildTileCity(tiles, place.center);
  if (!built.ok) throw new Error(`${place.name}: ${built.reason}`);
  return built.city;
};

/** Every square metre that a car can get to from a start, found by spreading out from it. */
function reached(city: CityData, from: { x: number; z: number }): (x: number, z: number, within: number) => boolean {
  const { minX, maxX, minZ, maxZ } = city.bounds;
  const [wide, deep] = [Math.floor(maxX - minX), Math.floor(maxZ - minZ)];
  const geometry = createIndexedGeometry(city);
  const known = new Uint8Array(wide * deep);
  const next = [Math.floor(from.z - minZ) * wide + Math.floor(from.x - minX)];
  known[next[0]!] = 1;
  while (next.length > 0) {
    const at = next.pop()!;
    const [x, z] = [at % wide, Math.floor(at / wide)];
    for (const [i, k] of [[x + 1, z], [x - 1, z], [x, z + 1], [x, z - 1]] as const) {
      if (i < 1 || k < 1 || i >= wide - 1 || k >= deep - 1 || known[k * wide + i]) continue;
      if (geometry.wallDistance(minX + i + 0.5, minZ + k + 0.5, VEHICLE_RADIUS) < VEHICLE_RADIUS) continue;
      known[k * wide + i] = 1;
      next.push(k * wide + i);
    }
  }
  return (x, z, within) => {
    for (let k = Math.max(0, Math.floor(z - minZ - within)); k < Math.min(deep, z - minZ + within); k += 1) {
      for (let i = Math.max(0, Math.floor(x - minX - within)); i < Math.min(wide, x - minX + within); i += 1) {
        if (known[k * wide + i] && Math.hypot(minX + i + 0.5 - x, minZ + k + 0.5 - z) <= within) return true;
      }
    }
    return false;
  };
}

/** Rivals alone in one spot this long are stuck. */
const STUCK_SECONDS = 45;
const STUCK_REACH_M = 12;
const ALONE_M = 40;

it("the kept places are the ones this test knows", () => {
  expect(keptPlaces().map((place) => place.name)).toEqual(Object.keys(KNOWN_FOR).sort());
});

it.each(keptPlaces())("$name has what it is known for, and a car can reach every start and pickup", async (place) => {
  const city = await build(place);
  expect(Object.entries(KNOWN_FOR[place.name]!(city.scenery!, city)).filter(([, there]) => !there)).toEqual([]);
  const { vehicles, pickups } = createCityMatch(city, { seed: 1 }).snapshot();
  const canReach = reached(city, vehicles[0]!);
  expect(vehicles).toHaveLength(5);
  expect(pickups).toHaveLength(4);
  expect(vehicles.filter((car) => !canReach(car.x, car.z, VEHICLE_RADIUS * 2))).toEqual([]);
  expect(pickups.filter((pad) => !canReach(pad.x, pad.z, CITY_PAD_RADIUS))).toEqual([]);
  // A walled spot on the way to nowhere would make the search above say yes to anything.
  const inWater = createIndexedGeometry(city).inLowWall(vehicles[0]!.x, vehicles[0]!.z);
  expect(inWater).toBe(false);
});

it.each(keptPlaces())("whole matches at $name start a fight at once, and no rival gets stuck", async (place) => {
  const city = await build(place);
  const nav = createStreetNav(city, createIndexedGeometry(city));
  const faults: string[] = [];
  for (const seed of [1, 2, 3]) {
    const match = createCityMatch(city, { seed });
    const brain = createBotBrain(99);
    const trails = new Map<string, { x: number; z: number }[]>();
    let firstHit = Infinity;
    let s = match.snapshot();
    while (s.match.status === "running") {
      const command = brain.think({ self: s.vehicles[0]!, vehicles: s.vehicles, pickups: s.pickups, layout: match.layout, tick: s.tick, nav });
      match.submitInput({ v: CONTRACT_VERSION, tick: s.tick, playerId: PLAYER_ID, ...command });
      match.advance(TICK_SECONDS);
      if (firstHit === Infinity && match.drainEvents().some((event) => event.kind === "hit")) firstHit = s.tick / TICK_RATE;
      s = match.snapshot();
      if (s.tick % TICK_RATE !== 0) continue;
      for (const car of s.vehicles.filter((v) => v.bot && v.alive)) {
        const alone = s.vehicles.every((v) => v === car || !v.alive || Math.hypot(v.x - car.x, v.z - car.z) > ALONE_M);
        const trail = alone ? [...(trails.get(car.playerId) ?? []).filter((p) => Math.hypot(p.x - car.x, p.z - car.z) < STUCK_REACH_M), { x: car.x, z: car.z }] : [];
        trails.set(car.playerId, trail);
        if (trail.length === STUCK_SECONDS) faults.push(`seed ${seed}: ${car.role ?? "gunner"} stuck at ${Math.round(car.x)}, ${Math.round(car.z)}`);
      }
    }
    if (firstHit > 15) faults.push(`seed ${seed}: the first hit came after ${firstHit} s`);
  }
  expect(faults).toEqual([]);
});
