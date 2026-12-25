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
