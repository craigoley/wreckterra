import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { closestOnSegment, pointInRing, type CityData, type Vec2 } from "../../src/maps/city-compiler";
import { createIndexedGeometry, parseCity } from "../../src/maps/midtown";
import { lowWalls, type Scenery } from "../../src/maps/scenery";

const midtown = parseCity(JSON.parse(readFileSync("public/maps/midtown/city.json", "utf8")));
const { minX, maxX, minZ, maxZ } = midtown.bounds;
/** A lake with an island, a narrow canal across the district, and a statue, laid over the real buildings. */
const water: Vec2[][][] = [
  [[[-60, -40], [90, -55], [110, 60], [-45, 70]], [[0, -10], [30, -10], [30, 20], [0, 20]]],
  [[[-300, 120], [300, 150], [300, 156], [-300, 126]]],
  // A bay cut by the map just past the district's edge: that outer side is no bank, and the game does not file it.
  [[[maxX - 30, -200], [maxX + 0.05, -200], [maxX + 1.95, 100], [maxX - 30, 100]]],
];
const statue: Scenery["statues"][number] = { x: -120, z: -80, type: "statue", height: 12, turn: 0 };
const scenery = { water, decks: [], banks: [], fountains: [], statues: [statue], bridges: [] } as unknown as Scenery;
/** No house stands at the bay, so nothing but its shore can stop a car there. */
const inland = midtown.buildings.filter((b) => b.footprint.every(([x]) => x < maxX - 45));
/** One house up the coast reaches over the district's edge, as they do on a real map, so cars and cells do too. */
const over = { ...inland[0]!, footprint: [[maxX - 5, 200], [maxX + 9, 200], [maxX + 9, 215], [maxX - 5, 215]] as Vec2[] };
const city: CityData = { ...midtown, buildings: [...inland, over], scenery };

/** The same answers worked out the long way: every wall of the city, one by one. */
const buildings = city.buildings.map((b) => [b.footprint as Vec2[]]);
const low = lowWalls(scenery);
const within = (p: Vec2, [outer, ...holes]: Vec2[][]): boolean => pointInRing(p, outer!) && !holes.some((hole) => pointInRing(p, hole));
const edges = (areas: Vec2[][][]): [Vec2, Vec2][] => areas.flatMap((area) => area.flatMap((ring) => ring.map((a, i): [Vec2, Vec2] => [a, ring[(i + 1) % ring.length]!])));
const toEdge = (p: Vec2, all: [Vec2, Vec2][]): number => Math.min(...all.map(([a, b]) => { const c = closestOnSegment(p, a, b); return Math.hypot(p[0] - c[0], p[1] - c[1]); }));
const far = (p: Vec2, areas: Vec2[][][], all: [Vec2, Vec2][]): number =>
  areas.some((area) => within(p, area)) ? 0 : toEdge(p, all);
const side = (a: Vec2, b: Vec2, p: Vec2): number => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
const crosses = (p: Vec2, q: Vec2, [a, b]: [Vec2, Vec2]): boolean => side(p, q, a) * side(p, q, b) < 0 && side(a, b, p) * side(a, b, q) < 0;

it("free room only ever saves a test: every wall answer is the one that all walls together give", () => {
  const geometry = createIndexedGeometry(city);
  const filed = ([a, b]: [Vec2, Vec2]): boolean => Math.min(a[0], b[0]) <= maxX && Math.max(a[0], b[0]) >= minX && Math.min(a[1], b[1]) <= maxZ && Math.max(a[1], b[1]) >= minZ;
  const [houseEdges, lowEdges] = [edges(buildings), edges(low).filter(filed)];
  const wrong: string[] = [];
  const met = { clear: 0, blocked: 0, water: 0, room: 0, touching: 0, bay: 0 };
  // A fixed walk over the district; the second round asks again where the first has already been.
  for (const round of [1, 2]) {
    for (let i = 1; i <= 700; i += 1) {
      const [u, v] = [(i * 0.6180339887) % 1, (i * 0.7548776662) % 1];
      // Every fourth spot lies along the district's edge, in and beside the bay.
      const p: Vec2 = i % 4 === 0 ? [maxX + 2 - 5 * u, -230 + 360 * v] : [(u - 0.5) * 640, (v - 0.5) * 640];
      const turn = i * 2.399963;
      const length = 4 + (i % 60);
      const q: Vec2 = [p[0] + Math.sin(turn) * length, p[1] + Math.cos(turn) * length];
      const [house, wet] = [far(p, buildings, houseEdges), far(p, low, lowEdges)];
      const near = Math.min(house, wet);
      const at = `round ${round}, ${p}`;
      for (const cap of [1.05, 2.5, 12]) {
        if (Math.abs(geometry.wallDistance(p[0], p[1], cap) - Math.min(cap, near)) > 1e-9) wrong.push(`distance within ${cap} at ${at}`);
        if (Math.abs(geometry.wallDistance(p[0], p[1], cap, true) - Math.min(cap, house)) > 1e-9) wrong.push(`distance to a house within ${cap} at ${at}`);
      }
      // A bank pushes a car back from up to 4 m out in the water, and no farther.
      const adrift = wet === 0 && house >= 1.05 && toEdge(p, lowEdges) >= 4 + 1.05;
      if (geometry.contacts(p[0], p[1], 1.05).length > 0 !== (near < 1.05 && !adrift)) wrong.push(`contact at ${at}`);
      const seen = house > 0 && !houseEdges.some((edge) => crosses(p, q, edge));
      const dry = seen && !lowEdges.some((edge) => crosses(p, q, edge));
      if (geometry.clear(p[0], p[1], q[0], q[1]) !== seen) wrong.push(`sight at ${at} to ${q}`);
      if (geometry.wayClear(p[0], p[1], q[0], q[1]) !== dry) wrong.push(`way at ${at} to ${q}`);
      met[seen ? "clear" : "blocked"] += 1;
      if (seen && !dry) met.water += 1;
      if (i % 4 === 0 && wet === 0) met.bay += 1;
      if (near > 12) met.room += 1;
      if (near < 1.05) met.touching += 1;
    }
  }
  expect(wrong).toEqual([]);
  // The comparison met open ground, houses and water alike.
  for (const [what, times] of Object.entries(met)) expect(times, what).toBeGreaterThan(20);
});
