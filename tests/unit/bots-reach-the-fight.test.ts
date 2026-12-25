import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { CityData } from "../../src/maps/city-compiler";
import { createIndexedGeometry, parseCity } from "../../src/maps/midtown";
import { createStreetNav } from "../../src/sim/bots";
import { createCityMatch } from "../../src/sim/combat";

const cities = ["midtown", "chicago-loop", "sf-downtown", "shibuya"].map((id) =>
  ({ id, city: parseCity(JSON.parse(readFileSync(`public/maps/${id}/city.json`, "utf8"))) }));

/** A street from west to east through a 20 m building, and a way round it to the north when `wayRound` is set. */
function streetThroughBuilding(wayRound: boolean): CityData {
  const nodes = [[-60, 0], [60, 0], [-60, 40], [60, 40]].map(([x, z], id) => ({ id, x: x!, z: z! }));
  const links = wayRound ? [[0, 1], [0, 2], [2, 3], [3, 1]] : [[0, 1]];
  const edges = links.map(([from, to]) => ({
    ...cities[0]!.city.graph.edges[0]!, from: from!, to: to!, length: Math.hypot(nodes[from!]!.x - nodes[to!]!.x, nodes[from!]!.z - nodes[to!]!.z),
  }));
  const footprint: [number, number][] = [[-10, -10], [10, -10], [10, 10], [-10, 10]];
  return { ...cities[0]!.city, buildings: [{ id: 1, footprint, height: 30, heightSource: "height" }], graph: { nodes, edges } };
}

it("a bot drives round a building that stands on the street", () => {
  const city = streetThroughBuilding(true);
  const nav = createStreetNav(city, createIndexedGeometry(city));
  expect(nav.joined(-40, 0, 40, 0)).toBe(true);
  // West of the building, on the way east: back to the west end, north, east, and down again.
  expect(nav.waypoint(-40, 0, 40, 0)).toEqual({ x: -60, z: 0 });
  expect(nav.waypoint(-60, 0, 40, 0)).toEqual({ x: -60, z: 40 });
  expect(nav.waypoint(-60, 40, 40, 0)).toEqual({ x: 60, z: 40 });
  expect(nav.waypoint(60, 40, 40, 0)).toEqual({ x: 60, z: 0 });
  expect(nav.waypoint(60, 0, 40, 0)).toEqual({ x: 40, z: 0 });
  // A goal on the bot's own side of the building needs no way round.
  expect(nav.waypoint(-40, 0, -20, 0)).toEqual({ x: -20, z: 0 });
});

it("a street with no way round its building does not join its two ends", () => {
  const city = streetThroughBuilding(false);
  const nav = createStreetNav(city, createIndexedGeometry(city));
  expect(nav.joined(-40, 0, 40, 0)).toBe(false);
  expect(nav.joined(-40, 0, -20, 0)).toBe(true);
});

/** Streets along the given lines, among buildings given as boxes [x0, z0, x1, z1]. */
function streets(lines: [number, number, number, number][], boxes: [number, number, number, number][]): CityData {
  const base = cities[0]!.city;
  const nodes = lines.flatMap(([ax, az, bx, bz], i) => [{ id: 2 * i, x: ax, z: az }, { id: 2 * i + 1, x: bx, z: bz }]);
  const edges = lines.map(([ax, az, bx, bz], i) => ({ ...base.graph.edges[0]!, from: 2 * i, to: 2 * i + 1, length: Math.hypot(bx - ax, bz - az) }));
  const buildings = boxes.map(([x0, z0, x1, z1], id) => ({ id, footprint: [[x0, z0], [x1, z0], [x1, z1], [x0, z1]] as [number, number][], height: 20, heightSource: "height" as const }));
  return { ...base, buildings, graph: { nodes, edges } };
}

it("a bot takes an alley narrower than a car for a wall, although it can see through", () => {
  const alley = streets([[-60, 0, 60, 0]], [[-10, 1, 10, 20], [-10, -20, 10, -1]]);
  const geometry = createIndexedGeometry(alley);
  expect(geometry.clear(-40, 0, 40, 0)).toBe(true);
  expect(createStreetNav(alley, geometry).joined(-40, 0, 40, 0)).toBe(false);
  const wide = streets([[-60, 0, 60, 0]], [[-10, 2, 10, 20], [-10, -20, 10, -2]]);
  expect(createStreetNav(wide, createIndexedGeometry(wide)).joined(-40, 0, 40, 0)).toBe(true);
});

it("a bot in a yard heads for the street it can see, not for a nearer one behind a building", () => {
  // The street at z = 0 is 20 m away behind a wall of houses, the one at x = 30 is 30 m away in plain sight.
  const yard = streets([[-60, 0, 30, 0], [30, 0, 30, 60]], [[-40, 5, 20, 12]]);
  const { edges, nodes } = yard.graph;
  edges[1]!.from = 1;
  const nav = createStreetNav({ ...yard, graph: { nodes, edges } }, createIndexedGeometry(yard));
  const aim = nav.steer(0, 20, -50, 0, 0, 0)!;
  expect(aim.x).toBeCloseTo(30, 0);
  expect(aim.z).toBeGreaterThan(0);
});

it("a bot cut off from its goal drives to the nearest spot its own streets reach", () => {
  const banks = streets([[-60, 0, -20, 0], [120, 40, 200, 40]], []);
  const nav = createStreetNav(banks, createIndexedGeometry(banks));
  expect(nav.joined(-50, 0, 150, 40)).toBe(false);
  expect(nav.waypoint(-50, 0, 150, 40)).toEqual({ x: -20, z: 0 });
  // With only a little open ground between the two, it crosses.
  const near = streets([[-60, 0, 60, 0], [70, -40, 70, 40]], []);
  const over = createStreetNav(near, createIndexedGeometry(near));
  expect(over.steer(55, 0, 70, 35, 0, 0)!.x).toBeCloseTo(70, 0);
});

it("every bot in every city starts where a street leads to the player", () => {
  for (const { id, city } of cities) {
    const nav = createStreetNav(city, createIndexedGeometry(city));
    const cutOff: string[] = [];
    for (let seed = 1; seed <= 3; seed += 1) {
      const [player, ...bots] = createCityMatch(city, { seed }).snapshot().vehicles;
      expect(bots).toHaveLength(4);
      for (const bot of bots) if (!nav.joined(bot.x, bot.z, player!.x, player!.z)) cutOff.push(`seed ${seed}: ${bot.playerId}`);
    }
    expect(cutOff, id).toEqual([]);
  }
});
