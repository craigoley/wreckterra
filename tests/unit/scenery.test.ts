import { fromGeojsonVt } from "@maplibre/vt-pbf";
import { describe, expect, it, vi } from "vitest";
import { buildCityGeometry } from "../../src/game/CityScene";
import { addScenery } from "../../src/game/sceneryMesh";
import { addBuilding, createBuildingBuilders } from "../../src/game/buildingMesh";
import { regionStyle } from "../../src/game/buildingStyle";
import { DEFAULT_LOOK } from "../../src/game/cityLook";
import { MeshBuilder } from "../../src/game/meshBuilder";
import { openArchways } from "../../src/maps/archways";
import { closestOnSegment, pointInRing, project, type Building, type CityData, type Vec2 } from "../../src/maps/city-compiler";
import { DETAIL_CATALOG_URL } from "../../src/maps/detail-tiles";
import { fetchTileFeatures, TILEJSON_URL } from "../../src/maps/live-tiles";
import { joinAcrossTiles } from "../../src/maps/join-tiles";
import { createIndexedGeometry, parseCity } from "../../src/maps/midtown";
import { mainStreets } from "../../src/maps/main-streets";
import { MAX_TREES, type MappedScenery } from "../../src/maps/scenery-builder";
import { decodeScenery } from "../../src/maps/scenery-tiles";
import { buildTileCity } from "../../src/maps/build-tile-city";
import { type LonLat, type TileFeature, type TileSet } from "../../src/maps/tile-city";
import { createCityMatch, PLAYER_ID } from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_SECONDS } from "../../src/sim/contracts";

const center = { lat: 44.465, lon: -72.687 };
const unit = project(center.lat - 0.001, center.lon + 0.001, center);
/** Local metres to degrees; east is +x and south is +z, as in the game. */
const ll = ([x, z]: Vec2): LonLat => [center.lon + (x / unit[0]) * 0.001, center.lat - (z / unit[1]) * 0.001];
const box = (x: number, z: number, halfX: number, halfZ: number): Vec2[] => [[x - halfX, z - halfZ], [x + halfX, z - halfZ], [x + halfX, z + halfZ], [x - halfX, z + halfZ], [x - halfX, z - halfZ]];
const area = (layer: TileFeature["layer"], ring: Vec2[], properties: TileFeature["properties"]): TileFeature => ({ layer, geometry: "Polygon", parts: [ring.map(ll)], properties });
const line = (points: Vec2[], properties: TileFeature["properties"]): TileFeature => ({ layer: "transportation", geometry: "LineString", parts: [points.map(ll)], properties });

/** A town on both sides of a river 100 m wide, joined by one road bridge at z = 0. No two streets share a drawn corner. */
const town: TileFeature[] = [
  area("water", box(0, 0, 50, 900), { class: "river" }),
  line([[-300, 0], [300, 0]], { class: "secondary", brunnel: "bridge" }),
  line([[-150, -300], [-150, 300]], { class: "tertiary" }),
  line([[150, -300], [150, 300]], { class: "tertiary" }),
  line([[-300, -200], [-149, -200]], { class: "minor" }),
  line([[151, 200], [300, 200]], { class: "minor" }),
  area("building", box(220, 60, 15, 15), { render_height: 12 }),
];
const things: MappedScenery[] = [
  { kind: "statue", id: "s1", at: ll([-100, 60]), type: "statue" },
  { kind: "statue", id: "s1", at: ll([-100, 60]), type: "statue" },
  { kind: "statue", id: "in the road", at: ll([-150, 100]), type: "bust" },
  { kind: "statue", id: "in the river", at: ll([10, 100]), type: "sculpture" },
  { kind: "statue", id: "in a house", at: ll([220, 60]), type: "obelisk", height: 20 },
  { kind: "fountain", id: "f1", outlines: [box(-90, -100, 6, 6).map(ll)] },
  { kind: "tree", id: "t1", at: ll([-200, 60]) },
  { kind: "bridge", id: "b1", outlines: [box(0, 0, 80, 7).map(ll)], structure: "suspension", colour: "#aa3322" },
];
const tiles = (features = town, mapped: MappedScenery[] | null = things): TileSet => ({
  tileVersion: "v1", retrievedAt: "2026-12-25T00:00:00.000Z", tileUrl: "https://tiles.openfreemap.org/planet/v1/{z}/{x}/{y}.pbf", features,
  ...(mapped ? { scenery: { release: "2026-12-16.0", features: mapped } } : {}),
});
function build(set: TileSet = tiles()): CityData {
  const built = buildTileCity(set, center);
  if (!built.ok) throw new Error(built.reason);
  return built.city;
}
const city = build();
const geometry = createIndexedGeometry(city);
const inPolygons = (p: Vec2, polygons: Vec2[][][]): boolean => polygons.some(([outer, ...holes]) => pointInRing(p, outer!) && !holes.some((h) => pointInRing(p, h)));
const area2 = (ring: Vec2[]): number => Math.abs(ring.reduce((sum, a, i) => { const b = ring[(i + 1) % ring.length]!; return sum + a[0] * b[1] - b[0] * a[1]; }, 0)) / 2;

describe("scenery from the map", () => {
  it("lays water with a dry deck where a street crosses it, and says who mapped what", () => {
    const { water, decks, banks } = city.scenery!;
    expect(inPolygons([0, 100], water)).toBe(true);
    expect(inPolygons([0, 0], water)).toBe(false);
    expect(inPolygons([0, 0], decks)).toBe(true);
    expect(inPolygons([100, 100], water)).toBe(false);
    expect(banks.length).toBeGreaterThan(3);
    expect(city.source.attribution).toContain("Overture Maps Foundation");
    expect(parseCity(JSON.parse(JSON.stringify(city))).scenery).toEqual(city.scenery);
    // The same map gives the same place every time.
    expect(build()).toEqual(city);
  });

  it("stands statues and fountains on open ground only, each one once", () => {
    const { statues, fountains, water } = city.scenery!;
    expect(statues).toHaveLength(1);
    expect(statues[0]).toMatchObject({ type: "statue" });
    expect(Math.hypot(statues[0]!.x + 100, statues[0]!.z - 60)).toBeLessThan(0.1);
    expect(fountains).toHaveLength(1);
    expect(inPolygons([-90, -100], water)).toBe(true);
  });

  it("plants the mapped trees first, then the mapped woods, up to what a phone can draw", () => {
    expect(city.trees).toHaveLength(1);
    const wood = area("landcover", box(-250, -100, 40, 60), { class: "wood" });
    const planted = build(tiles([...town, wood])).trees;
    expect(planted[0]).toEqual(city.trees[0]);
    expect(planted.length).toBeGreaterThan(20);
    for (const [x, z] of planted.slice(1)) { expect(Math.abs(x + 250)).toBeLessThanOrEqual(41); expect(Math.abs(z + 100)).toBeLessThanOrEqual(61); }
    const forest = Array.from({ length: MAX_TREES + 200 }, (_, i): MappedScenery => ({ kind: "tree", id: `t${i}`, at: ll([-320 + (i % 40) * 4, 40 + Math.floor(i / 40) * 4]) }));
    expect(build(tiles(town, forest)).trees.length).toBeLessThanOrEqual(MAX_TREES);
  });

  it("stands lamps and traffic lights at the kerb, and one light for each crossing", () => {
    const { lamps, scenery } = build(tiles(town, [
      { kind: "lamp", id: "l1", at: ll([-230, 60]) },
      { kind: "lamp", id: "on the street", at: ll([-151, 100]) },
      { kind: "lamp", id: "in the river", at: ll([10, 100]) },
      { kind: "lamp", id: "in a house", at: ll([220, 60]) },
      { kind: "light", id: "x1", at: ll([150, 60]) },
      { kind: "light", id: "x2", at: ll([150, 63]) },
      { kind: "light", id: "miles off", at: ll([2000, 63]) },
    ]));
    // The tertiary streets of the town are 10 m wide.
    const half = 5;
    expect(lamps).toHaveLength(2);
    expect(lamps[0]![0]).toBeCloseTo(-150 - half - 0.7, 0);
    expect(lamps[0]![1]).toBeCloseTo(100, 0);
    expect(lamps[1]![0]).toBeCloseTo(-230, 0);
    expect(scenery!.lights).toHaveLength(1);
    expect(Math.abs(scenery!.lights![0]!.x - 150)).toBeCloseTo(half + 0.7, 0);
    expect(Math.abs(Math.sin(scenery!.lights![0]!.turn))).toBeLessThan(0.05);
    // A light is often mapped on the very point where two streets cross. It goes to the corner.
    const crossing = build(tiles(town, [{ kind: "light", id: "x", at: ll([-150, 0]) }]));
    expect(crossing.scenery!.lights).toHaveLength(1);
    const [corner] = crossing.scenery!.lights!;
    expect(createIndexedGeometry(crossing).roadDistance(corner!.x, corner!.z)).toBeGreaterThan(half);
    expect(Math.hypot(corner!.x + 150, corner!.z)).toBeLessThan(16);
  });

  it("lays squares, car parks, lawns and pitches clear of each other and of the water, also across two tiles", () => {
    const ground = (id: string, surface: "paving" | "parking" | "grass" | "court", ring: Vec2[]): MappedScenery => ({ kind: "ground", id, surface, outlines: [ring.map(ll)] });
    const { scenery } = build(tiles(town, [
      ground("lawn", "grass", box(-250, 100, 40, 40)), ground("square in it", "paving", box(-250, 100, 10, 10)), ground("court on that", "court", box(-250, 100, 4, 4)),
      ground("halved", "parking", box(240, -80, 20, 10)), ground("halved", "parking", box(275, -80, 20, 10)),
      ground("quay", "paving", box(-60, 200, 30, 20)),
    ]));
    const of = (kind: string) => scenery!.ground!.find((g) => g.kind === kind)?.polygons ?? [];
    for (const [p, kind] of [[[-280, 100], "grass"], [[-242, 100], "paving"], [[-250, 100], "court"], [[230, -80], "parking"], [[280, -80], "parking"], [[-80, 200], "paving"]] as [Vec2, string][]) {
      expect(["grass", "paving", "parking", "court"].filter((k) => inPolygons(p, of(k)))).toEqual([kind]);
    }
    expect(of("parking")).toHaveLength(1);
    // A square mapped around a lawn leaves the lawn, and one without a lawn leaves bare ground.
    const around: MappedScenery = { kind: "ground", id: "around", surface: "paving", outlines: [box(-250, 100, 30, 30).map(ll)], holes: [box(-250, 100, 10, 10).map(ll)] };
    const kinds = (list: MappedScenery[], p: Vec2) => build(tiles(town, list)).scenery!.ground!.filter((g) => inPolygons(p, g.polygons)).map((g) => g.kind);
    expect(kinds([around, ground("lawn", "grass", box(-250, 100, 10, 10))], [-250, 100])).toEqual(["grass"]);
    expect(kinds([around, around], [-250, 100])).toEqual([]);
    expect(kinds([around, around], [-230, 100])).toEqual(["paving"]);
    expect(inPolygons([-40, 200], scenery!.water)).toBe(true);
    expect(inPolygons([-40, 200], of("paving"))).toBe(false);
  });

  it("brings a beach down to the water without a wall, and keeps the wall at a quay", () => {
    // The map's sand ends 20 m short of the river, which begins at x = 50.
    const sand: MappedScenery = { kind: "ground", id: "beach", surface: "sand", beach: true, outlines: [box(100, 200, 30, 60).map(ll)] };
    const { scenery } = build(tiles(town, [sand]));
    const dry = scenery!.ground!.find((g) => g.kind === "sand")!.polygons;
    expect(inPolygons([100, 200], dry)).toBe(true);
    expect(inPolygons([60, 200], dry)).toBe(true);
    // A car can drive a little way in, over wet sand; from there on it is water, with foam on its edge.
    expect(inPolygons([47, 200], scenery!.shore!.wet)).toBe(true);
    expect(createIndexedGeometry(build(tiles(town, [sand]))).wayClear(100, 200, 46, 200)).toBe(true);
    expect(createIndexedGeometry(build(tiles(town, [sand]))).wayClear(100, 200, 40, 200)).toBe(false);
    expect(inPolygons([47, 200], scenery!.water)).toBe(false);
    expect(inPolygons([44.5, 200], scenery!.shore!.foam)).toBe(true);
    expect(inPolygons([44, 200], scenery!.water)).toBe(true);
    const walled = (x: number, z: number): boolean => scenery!.banks.some(({ a, b }) => Math.hypot(...closestOnSegment([x, z], a, b).map((v, i) => v - [x, z][i]!) as [number, number]) < 1);
    expect(walled(45, 200)).toBe(false);
    expect(walled(50, 60)).toBe(true);
    expect(walled(-50, 200)).toBe(true);
    // The bank right beside the beach keeps its wall, paved or not, and gets no sand. A beach that touches the water, or nearly does, is the same.
    const quay: MappedScenery = { kind: "ground", id: "quay", surface: "paving", outlines: [box(90, 290, 40, 30).map(ll)] };
    for (const things of [[sand], [sand, quay], [{ ...sand, outlines: [box(90, 200, 40, 60).map(ll)] }, quay], [{ ...sand, outlines: [box(90.75, 200, 39.25, 60).map(ll)] }]]) {
      const { banks, ground, shore, water } = build(tiles(town, things)).scenery!;
      const wall = (z: number): boolean => banks.some(({ a, b }) => Math.abs(a[0] - 50) < 1 && Math.abs(b[0] - 50) < 1 && Math.min(a[1], b[1]) <= z && Math.max(a[1], b[1]) >= z);
      expect([wall(200), wall(255), wall(265), wall(135)]).toEqual([false, false, true, true]);
      for (const x of [55, 65]) expect(inPolygons([x, 265], ground!.find((g) => g.kind === "sand")!.polygons)).toBe(false);
      expect(inPolygons([48, 265], shore!.wet)).toBe(false);
      expect(inPolygons([48, 265], water)).toBe(true);
    }
    // Sand far from water, as in a playground, is only sand.
    const inland = build(tiles(town, [{ ...sand, outlines: [box(-250, 100, 10, 10).map(ll)] }])).scenery!;
    expect(inland.shore).toBeUndefined();
    expect(inland.banks).toEqual(build(tiles(town, [])).scenery!.banks);
    // Nor does a sandpit beside the river turn the bank into a beach.
    const { beach: _, ...pit } = sand;
    const park = build(tiles(town, [pit])).scenery!;
    expect(inPolygons([100, 200], park.ground!.find((g) => g.kind === "sand")!.polygons)).toBe(true);
    expect(inPolygons([60, 200], park.ground!.find((g) => g.kind === "sand")!.polygons)).toBe(false);
    expect(park.shore).toBeUndefined();
    expect(park.banks).toEqual(inland.banks);
  });

  it("plants a mapped row of trees along its line, and not again beside its own trees", () => {
    const row: MappedScenery = { kind: "row", id: "r", lines: [[ll([-250, 60]), ll([-250, 100])]] };
    const { trees } = build(tiles(town, [row]));
    expect(trees.length).toBeGreaterThanOrEqual(5);
    for (const [x] of trees) expect(x).toBeCloseTo(-250, 0);
    const mappedTwice = Array.from({ length: 6 }, (_, i): MappedScenery => ({ kind: "tree", id: `t${i}`, at: ll([-250, 58 + i * 9]) }));
    expect(build(tiles(town, [row, ...mappedTwice])).trees).toHaveLength(6);
    // Trees that stand far apart are the row too. Only where the map has none at all are they filled in.
    const wide = [0, 17, 34, 51, 68].map((z, i): MappedScenery => ({ kind: "tree", id: `w${i}`, at: ll([-250, 60 + z]) }));
    const long: MappedScenery = { kind: "row", id: "r", lines: [[ll([-250, 60]), ll([-250, 90]), ll([-250, 128])]] };
    expect(build(tiles(town, [long, ...wide])).trees).toHaveLength(5);
    expect(build(tiles(town, [long, wide[0]!, wide[4]!])).trees.length).toBeGreaterThan(6);
  });

  it("raises steel over a bridge only where the map says how it is built", () => {
    expect(city.scenery!.spans).toEqual([expect.objectContaining({ structure: "suspension", colour: "#aa3322" })]);
    const [span] = city.scenery!.spans;
    expect(Math.hypot(span!.b[0] - span!.a[0], span!.b[1] - span!.a[1])).toBeGreaterThan(95);
    const spansOf = (structure?: "arch" | "truss", road = "secondary") => build(tiles(town.map((f) => (f.properties.brunnel ? { ...f, properties: { ...f.properties, class: road } } : f)), [{ kind: "bridge", id: "b", outlines: [box(0, 0, 80, 7).map(ll)], ...(structure ? { structure } : {}) }])).scenery!.spans;
    expect(spansOf()).toEqual([]);
    expect(spansOf("truss")).toHaveLength(1);
    // Most arches carry a street from below, out of sight.
    expect(spansOf("arch")).toEqual([]);
    expect(spansOf("arch", "motorway")).toHaveLength(1);
  });

  it("plays a place whose scenery cannot be had, with the rivers the map tiles hold", () => {
    const plain = build(tiles(town, null));
    expect(plain.scenery!.water.length).toBeGreaterThan(0);
    expect(plain.scenery).toMatchObject({ statues: [], fountains: [], spans: [] });
    expect(plain.scenery!.full).toBeUndefined();
    expect(city.scenery!.full).toBe(true);
    expect(buildTileCity({ ...tiles(), detailLate: true }, center)).toMatchObject({ ok: true, city: { source: { unfinished: true } } });
  });

  it("reads artworks, fountains, bridges, trees, lamps and open ground from a published tile and leaves the rest", () => {
    const point = (x: number, y: number, tags: Record<string, string | number>) => ({ type: 1 as const, tags, geometry: [[x, y]] });
    const shape = (tags: Record<string, string | number>) => ({ type: 3 as const, tags, geometry: [[[10, 10], [200, 10], [200, 90], [10, 90], [10, 10]]] });
    const bytes = fromGeojsonVt({
      infrastructure: { features: [
        point(100, 100, { id: "a", class: "artwork", source_tags: JSON.stringify({ artwork_type: "statue", height: "6 m" }) }),
        point(110, 100, { id: "b", class: "artwork", source_tags: JSON.stringify({ artwork_type: "mural" }) }),
        point(120, 100, { id: "c", class: "fountain", source_tags: "{}" }),
        point(130, 100, { id: "d", class: "fountain", source_tags: JSON.stringify({ fountain: "drinking" }) }),
        point(140, 100, { id: "e", class: "bench", source_tags: "not json" }),
        point(142, 100, { id: "lamp", class: "street_lamp" }),
        point(144, 100, { id: "light", class: "traffic_signals" }),
        shape({ id: "car park", class: "parking", source_tags: JSON.stringify({ parking: "surface" }) }),
        shape({ id: "under the ground", class: "parking", source_tags: JSON.stringify({ parking: "underground" }) }),
        shape({ id: "garage", class: "parking", source_tags: JSON.stringify({ amenity: "parking", building: "yes" }) }),
        shape({ id: "under a roof", class: "parking", source_tags: JSON.stringify({ parking: "surface", covered: "yes" }) }),
        shape({ id: "carports", class: "parking", source_tags: JSON.stringify({ parking: "carports" }) }),
        shape({ id: "f", subtype: "bridge", class: "bridge", source_tags: JSON.stringify({ "bridge:structure": "suspension", colour: "yellow" }) }),
      ] },
      land: { features: [
        point(150, 100, { id: "g", class: "tree" }), point(160, 100, { id: "h", class: "rock" }),
        { type: 2 as const, tags: { id: "row", class: "tree_row" }, geometry: [[[10, 10], [90, 10]]] },
        shape({ id: "beach", class: "beach" }),
      ] },
      land_use: { features: [
        { type: 3 as const, tags: { id: "square", class: "pedestrian" }, geometry: [[[10, 10], [200, 10], [200, 90], [10, 90], [10, 10]], [[50, 30], [50, 60], [90, 60], [90, 30], [50, 30]]] },
        shape({ id: "hall", class: "pedestrian", source_tags: JSON.stringify({ indoor: "yes" }) }), shape({ id: "deck", class: "pedestrian", level: 1 }), shape({ id: "lawn", class: "grass" }),
        shape({ id: "tennis", class: "pitch", source_tags: JSON.stringify({ sport: "tennis" }) }), shape({ id: "football", class: "pitch", source_tags: JSON.stringify({ sport: "soccer" }) }),
        shape({ id: "volleyball", class: "pitch", surface: "recreation_sand" }), shape({ id: "homes", class: "residential" }),
      ] },
    } as never, { version: 2, extent: 4096 });
    const found = decodeScenery(bytes, { z: 13, x: 2442, y: 2976 });
    expect(found.map((f) => `${f.kind} ${f.id}`)).toEqual([
      "statue a", "fountain c", "bench e", "lamp lamp", "light light", "ground car park", "bridge f", "tree g", "row row", "ground beach", "ground square", "ground lawn", "ground tennis", "ground football", "ground volleyball",
    ]);
    expect(found.flatMap((f) => (f.kind === "ground" ? [f.surface] : []))).toEqual(["parking", "sand", "paving", "grass", "court", "turf", "sand"]);
    // The hole in a square is kept, for the lawn in it.
    expect(found.flatMap((f) => (f.kind === "ground" && f.holes ? [[f.id, f.holes.length, f.holes[0]!.length]] : []))).toEqual([["square", 1, 5]]);
    // Only a beach belongs to the water; a volleyball court has sand too.
    expect(found.filter((f) => "beach" in f).map((f) => f.id)).toEqual(["beach"]);
    expect(found[0]).toMatchObject({ type: "statue", height: 6 });
    expect(found.find((f) => f.id === "f")).toMatchObject({ structure: "suspension", colour: expect.stringMatching(/^#/) });
  });

  it("does not fetch the sights for a player whose device saves data", async () => {
    const asked: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      asked.push(String(input));
      if (String(input) === TILEJSON_URL) return Response.json({ tiles: ["https://tiles.example/planet/v1/{z}/{x}/{y}.pbf"] });
      if (String(input) === DETAIL_CATALOG_URL) return Response.json({ latest: "2026-12-16.0" });
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const visit = async (): Promise<string[]> => { asked.length = 0; await fetchTileFeatures({ center, halfSizeM: 350 }, { fetchImpl }); return asked.filter((url) => url.endsWith("base.pmtiles")); };
    expect((await visit()).length).toBeGreaterThan(0);
    vi.stubGlobal("navigator", { connection: { saveData: true } });
    try { expect(await visit()).toEqual([]); } finally { vi.unstubAllGlobals(); }
  });

  it("puts a building that two tiles cut in half back together", () => {
    const half = (x: number): TileFeature => area("building", box(x, 0, 12, 10), { id: "white-house", height: 21 });
    const other = area("building", box(200, 0, 10, 10), { id: "other", height: 9 });
    const joined = joinAcrossTiles([half(-10), half(10), other]);
    expect(joined).toHaveLength(2);
    expect(joined[0]!.parts).toHaveLength(1);
    const ring = joined[0]!.parts[0]!.map(([lon, lat]) => project(lat, lon, center));
    expect(area2(ring)).toBeCloseTo(44 * 20, -1);
    expect(joined[1]).toBe(other);
  });
});

describe("streets at any place", () => {
  it("joins streets that cross or end at each other, so one leads into the next", () => {
    const main = mainStreets(city);
    const inside = city.graph.nodes.flatMap((n, i) => (Math.abs(n.x) < 350 && Math.abs(n.z) < 350 ? [i] : []));
    expect(inside.length).toBeGreaterThan(8);
    expect(inside.every((i) => main.has(i))).toBe(true);
    // A match starts everyone on these streets.
    expect(city.spawns.length).toBeGreaterThanOrEqual(5);
  });

  it("keeps the start and the pickups off streets that lead nowhere", () => {
    const cutOff = [line([[20, 260], [20, 330]], { class: "tertiary" }), line([[230, -330], [330, -330]], { class: "tertiary" })];
    const split = build(tiles([...town.slice(1), ...cutOff], []));
    const main = mainStreets(split);
    expect(main.size).toBeLessThan(split.graph.nodes.length);
    const nearestIsMain = (p: { x: number; z: number }): boolean => {
      const lengths = split.graph.nodes.map((n, i) => ({ i, d: Math.hypot(n.x - p.x, n.z - p.z) })).sort((a, b) => a.d - b.d);
      return main.has(lengths[0]!.i);
    };
    expect(split.spawns.some((s) => Math.hypot(s.x - 280, s.z + 330) < 5 || Math.hypot(s.x - 20, s.z - 295) < 5)).toBe(false);
    expect(createCityMatch(split, { seed: 1 }).snapshot().pickups.every(nearestIsMain)).toBe(true);
  });

  it("opens an archway in a building that stands across a street, and leaves its legs solid", () => {
    const gate: Building = { id: 9, footprint: box(-60, 0, 4, 14).slice(0, 4), height: 30, heightSource: "height" };
    const shed: Building = { ...gate, id: 10, footprint: box(-200, 0, 4, 14).slice(0, 4), height: 3 };
    const garage: Building = { ...gate, id: 11, footprint: box(300, 0, 12, 14).slice(0, 4) };
    const open = openArchways([gate, shed, garage], city.roads);
    const solid = (p: Vec2): boolean => open.some((b) => pointInRing(p, b.footprint));
    expect(solid([-60, 0])).toBe(false);
    expect(solid([-60, 12])).toBe(true);
    expect(solid([-60, -12])).toBe(true);
    const lintel = open[0]!.look!.parts!.find((p) => p.from > 0)!;
    expect(lintel).toMatchObject({ to: 30, ring: gate.footprint });
    expect(lintel.from).toBeGreaterThanOrEqual(5);
    // Too low for a car, or a street that ends inside: as mapped.
    expect(open[1]).toBe(shed);
    expect(open[2]).toBe(garage);
  });

  it("hangs a bridge's cables from its own towers where the map has them", () => {
    const towers = [-30, 38].map((x) => area("building", box(x, 0, 3, 13), { render_height: 34 }));
    const bridge = build(tiles([...town, ...towers]));
    const [span] = bridge.scenery!.spans;
    expect(span!.towers).toHaveLength(2);
    expect(span!.towers![1] - span!.towers![0]).toBeCloseTo(68, 0);
    expect(span!.top).toBe(34);
    expect(bridge.buildings.filter((b) => b.look?.use === "monument")).toHaveLength(2);
  });
});

describe("water in a match", () => {
  it("stops a car at the water and at a statue, and lets a shot and a look pass over both", () => {
    for (const [ax, az, bx, bz] of [[-60, 100, 60, 100], [-110, 60, -90, 60]] as const) {
      expect(geometry.wayClear(ax, az, bx, bz)).toBe(false);
      expect(geometry.clear(ax, az, bx, bz)).toBe(true);
    }
    expect(geometry.wayClear(-100, 0, 100, 0)).toBe(true);
    expect(geometry.inLowWall(0, 100)).toBe(true);
    expect(geometry.wallDistance(-53, 100, 9)).toBeCloseTo(3, 0);
    expect(geometry.wallDistance(-53, 100, 9, true)).toBe(9);
    // A car that a shove has put past the edge is pushed back to the side it came from.
    const [contact] = geometry.contacts(-49.5, 100, 1.2);
    expect(contact!.nx).toBeLessThan(-0.9);
  });

  /** The player at full throttle straight at the river, from `z`. */
  const drive = (z: number, seconds: number) => {
    const match = createCityMatch({ ...city, spawns: [{ x: -90, z, heading: Math.PI / 2 }, ...city.spawns.filter((s) => s.x < -100)] }, { seed: 3, difficulty: "easy" });
    let laid = 0;
    for (let i = 0; i < seconds / TICK_SECONDS; i += 1) {
      match.submitInput({ v: CONTRACT_VERSION, playerId: PLAYER_ID, tick: match.snapshot().tick, steer: 0, throttle: 1, brake: false, mine: true });
      match.advance(TICK_SECONDS);
      const { vehicles, mines = [] } = match.snapshot();
      for (const car of vehicles) expect(geometry.inLowWall(car.x, car.z), `${car.playerId} at ${car.x},${car.z}`).toBe(false);
      for (const mine of mines) expect(geometry.inLowWall(mine.x, mine.z)).toBe(false);
      laid = Math.max(laid, mines.length);
    }
    expect(laid).toBeGreaterThan(0);
    return match.snapshot().vehicles[0]!;
  };

  it("holds a car at full throttle on the bank, and carries it over the bridge", () => {
    expect(drive(100, 6).x).toBeLessThan(-49);
    expect(drive(0, 6).x).toBeGreaterThan(60);
  });

  it("brings a rival over the bridge to a player on the other side", () => {
    const player = { x: -150, z: -120, heading: 0 };
    const across = [[150, -120], [150, 120], [150, 60], [220, 200]].map(([x, z]) => ({ x: x!, z: z!, heading: 0 }));
    const match = createCityMatch({ ...city, spawns: [player, ...across] }, { seed: 5, difficulty: "normal" });
    const crossed = new Set<string>();
    for (let i = 0; i < 60 / TICK_SECONDS && match.snapshot().match.status === "running"; i += 1) {
      match.advance(TICK_SECONDS);
      for (const car of match.snapshot().vehicles) {
        if (car.bot && car.x < -55) crossed.add(car.playerId);
        if (i % 10 === 0) expect(geometry.inLowWall(car.x, car.z)).toBe(false);
      }
    }
    // The others fight each other on their own side first.
    expect(crossed.size).toBeGreaterThanOrEqual(1);
  });
});

describe("how scenery is drawn", () => {
  const cornersOf = (b: MeshBuilder): number => { const g = b.toGeometry(); return g.index?.count ?? g.getAttribute("position").count; };
  const triangles = (...builders: MeshBuilder[]): number => builders.reduce((sum, b) => sum + (b.empty ? 0 : cornersOf(b) / 3), 0);

  it("draws water, decks and spray as one mesh each and everything solid with the roofs", () => {
    const solid = new MeshBuilder();
    const { water, decks, spray } = addScenery(city, solid, new MeshBuilder());
    for (const builder of [solid, water, decks, spray]) expect(triangles(builder)).toBeGreaterThan(0);
    expect(triangles(solid, water, decks, spray)).toBeLessThan(6000);
  });

  it("draws open ground flat below the streets, and lights without a draw call of their own", () => {
    const { water, decks, banks, spans, fountains, statues } = { water: [], decks: [], banks: [], spans: [], fountains: [], statues: [] };
    const draw = (scenery: Partial<NonNullable<CityData["scenery"]>>) => {
      const [solid, grass] = [new MeshBuilder(), new MeshBuilder()];
      const made = addScenery({ ...city, scenery: { water, decks, banks, spans, fountains, statues, ...scenery } }, solid, grass);
      return { solid, grass, ...made };
    };
    const ring = box(0, 0, 10, 20).slice(0, -1);
    const highest = (b: MeshBuilder): number => { const g = b.toGeometry(); g.computeBoundingBox(); return g.boundingBox!.max.y; };
    const square = draw({ ground: [{ kind: "paving", polygons: [[ring]] }] });
    expect([square.solid.empty, square.grass.empty, square.decks.empty]).toEqual([true, true, false]);
    expect(draw({ ground: [{ kind: "grass", polygons: [[ring]] }] }).grass.empty).toBe(false);
    const court = draw({ ground: [{ kind: "court", polygons: [[ring]] }] }).flats;
    const beach = draw({ shore: { wet: [[ring]], foam: [[ring]] } });
    // The streets are drawn 2 cm up.
    for (const flat of [square.decks, court, beach.flats, beach.foam]) expect(highest(flat)).toBeLessThan(0.02);
    // The white lines lie inside the court.
    const box3 = court.toGeometry(); box3.computeBoundingBox();
    expect(box3.boundingBox!.max.x).toBeCloseTo(10, 5);
    expect(highest(draw({ lights: [{ x: 0, z: 0, turn: 1 }] }).solid)).toBeGreaterThan(3);
  });

  it("draws a place with the same few meshes however much ground is mapped", () => {
    const count = (c: CityData): number => { const g = buildCityGeometry(c); const n = [...g.upper, ...g.ground, ...g.roof, ...g.roads, g.junctions, g.crossings, g.sidewalks, g.parks, g.water, g.flats, g.foam, g.decks, g.spray].filter(Boolean).length; g.dispose(); return n; };
    const ground = (many: number): MappedScenery[] => (["paving", "parking", "grass", "court", "turf", "sand"] as const).flatMap((surface, k) => Array.from({ length: many }, (_, i): MappedScenery => ({ kind: "ground", id: `${surface}${i}`, surface, outlines: [box(-280 + k * 20, 40 + i * 20, 6, 6).map(ll)] })));
    const [none, one, many] = [0, 1, 8].map((n) => count(build(tiles(town, ground(n)))));
    expect(many).toBe(one);
    // Lawns and paving join the parks and the bridge decks; courts, car parks and sand share one more.
    expect(one! - none!).toBeLessThanOrEqual(2);
  });

  it("draws an obelisk to a point without windows, and lifts a hidden dome onto its roof", () => {
    const region = regionStyle(center);
    const draw = (b: Building) => { const out = createBuildingBuilders(); addBuilding(b, DEFAULT_LOOK, region, out); return out; };
    const top = (builders: MeshBuilder[]): number => Math.max(...builders.filter((b) => !b.empty).map((b) => { const g = b.toGeometry(); g.computeBoundingBox(); return g.boundingBox!.max.y; }));
    const needle = draw({ id: 1, footprint: box(0, 0, 8, 8).slice(0, 4), height: 169, heightSource: "height", look: { use: "monument" } });
    expect(triangles(...needle.upper, ...needle.ground)).toBe(0);
    expect(top(needle.roof)).toBeCloseTo(169, 0);
    const museum = draw({ id: 2, footprint: box(0, 0, 40, 20).slice(0, 4), height: 21, heightSource: "height", look: { use: "monument", parts: [
      { ring: box(0, 0, 16, 16).slice(0, 4), from: 0, to: 22.4 }, { ring: box(0, 0, 10, 10).slice(0, 4), from: 0, to: 22.4, shape: "dome" },
    ] } });
    expect(top(museum.roof)).toBeGreaterThan(28);
  });
});
