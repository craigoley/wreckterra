import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { BufferGeometry } from "three";
import { describe, expect, it } from "vitest";
import { buildCityGeometry } from "../../src/game/CityScene";
import { buildingStyle, likelyUse, regionStyle } from "../../src/game/buildingStyle";
import { carScale, createCarGeometry } from "../../src/game/carModel";
import { VEHICLES } from "../../src/game/VehicleScene";
import { cityLook, DEFAULT_LOOK } from "../../src/game/cityLook";
import { mapColour, readLook, type RoofShape } from "../../src/maps/building-look";
import { compileCity, GROUNDED_M, pointInRing, type Building, type CityData, type OsmSnapshot, type Vec2 } from "../../src/maps/city-compiler";
import { createCityWorld, parseCity } from "../../src/maps/midtown";
import { CONTRACT_VERSION, TICK_SECONDS } from "../../src/sim/contracts";
import { PINNED_CITIES } from "../../src/maps/pinned-cities";

const ORIGIN = { lat: 48.8738, lon: 2.295 };
const M = 1 / 111_320;
const at = (x: number, z: number): { lat: number; lon: number } => ({ lat: ORIGIN.lat - z * M, lon: ORIGIN.lon + (x * M) / Math.cos((ORIGIN.lat * Math.PI) / 180) });

/** A snapshot with one street and the given closed outlines, in metres around the origin. */
function snapshot(shapes: { id: number; ring: Vec2[]; tags?: Record<string, string>; open?: true }[], relations: unknown[] = []): OsmSnapshot {
  const nodes: unknown[] = [{ type: "node", id: 1, ...at(-60, 60) }, { type: "node", id: 2, ...at(60, 60) }];
  const byPlace = new Map<string, number>();
  const ways: unknown[] = [{ type: "way", id: 3, nodes: [1, 2], tags: { highway: "residential" } }];
  for (const { id, ring, tags, open } of shapes) {
    const ids = ring.map(([x, z]) => {
      const key = `${x},${z}`;
      if (!byPlace.has(key)) { byPlace.set(key, 100 + byPlace.size); nodes.push({ type: "node", id: byPlace.get(key), ...at(x, z) }); }
      return byPlace.get(key)!;
    });
    ways.push({ type: "way", id, nodes: open ? ids : [...ids, ids[0]], ...(tags ? { tags } : {}) });
  }
  return {
    wreckterra: { kind: "openstreetmap", url: "https://example.invalid", retrievedAt: "2026-12-25", sha256: "0".repeat(64), bbox: { south: 48.87, west: 2.29, north: 48.88, east: 2.3 }, origin: ORIGIN },
    elements: [...nodes, ...ways, ...relations],
  };
}
const box = (x0: number, z0: number, x1: number, z1: number): Vec2[] => [[x0, z0], [x1, z0], [x1, z1], [x0, z1]];
const only = (city: CityData, id: number): Building => city.buildings.find((b) => b.id === id)!;

describe("what the map says about a building", () => {
  it("reads colours, material, roof and use, and says nothing when the map is silent", () => {
    expect(readLook({ building: "church", "building:colour": "#abc", "roof:shape": "gabled", "roof:colour": "Dark Green", "roof:height": "5 m", "roof:orientation": "across" }))
      .toEqual({ use: "worship", wall: "#aabbcc", shape: "gabled", roof: "#4f8068", rise: 5, across: true });
    expect(readLook({ building: "office", "building:material": "glass" })).toMatchObject({ use: "office", glass: true });
    expect(readLook({ building: "yes" })).toBeUndefined();
    expect(mapColour("constructor")).toBeUndefined();
    expect(mapColour("not a colour")).toBeUndefined();
    // Mappers leave the hash out, use any CSS name and list more than one material.
    expect([mapColour("B09C81"), mapColour("#B09C81"), mapColour("abc"), mapColour("LightBrown"), mapColour("peachpuff"), mapColour("gray;orange")]).toEqual(["#b09c81", "#b09c81", "#aabbcc", "#b08d6a", "#ffdab9", "#808080"]);
    expect(readLook({ building: "yes", "building:material": "concrete/glass" })).toEqual({ wall: "#b3aea5" });
  });

  it("shows every colour, material and roof shape that the built-in cities' maps hold", () => {
    let stated = 0;
    for (const { id } of PINNED_CITIES) {
      const read = (name: string): unknown => JSON.parse(readFileSync(resolve("public/maps", id, name), "utf8"));
      const city = parseCity(read("city.json"));
      const drawn = new Map(city.buildings.map((b) => [b.id, b]));
      for (const { id: way, tags } of (read("source.osm.json") as { elements: { id: number; tags?: Record<string, string> }[] }).elements) {
        const building = drawn.get(way);
        if (!building || !tags?.building) continue;
        if (tags["building:colour"] || tags["building:material"]) { stated += 1; expect(building.look?.wall, `${id} ${way}`).toMatch(/^#[0-9a-f]{6}$/); }
        if (tags["roof:colour"] || tags["roof:material"]) { stated += 1; expect(building.look?.roof, `${id} ${way}`).toMatch(/^#[0-9a-f]{6}$/); }
        if (tags["roof:shape"]) { stated += 1; expect(building.look?.shape, `${id} ${way}`).toBeDefined(); }
      }
    }
    expect(stated).toBeGreaterThan(100);
    // The tower in Shibuya whose colour is written without a hash.
    const shibuya = parseCity(JSON.parse(readFileSync(resolve("public/maps/shibuya/city.json"), "utf8")));
    expect(shibuya.buildings.find((b) => b.id === 138670863)?.look?.wall).toBe("#b09c81");
  });

  it("lets every car under a mapped span as soon as the span is higher than the car", () => {
    for (const shape of VEHICLES) for (const rammer of [false, true]) {
      const { body, lamps } = createCarGeometry(shape.id, "#ffffff", "#ffffff", rammer);
      for (const part of [body, lamps]) { part.computeBoundingBox(); expect(part.boundingBox!.max.y * carScale(shape.id)[1]).toBeLessThan(GROUNDED_M); }
    }
    const under = (clearance: number): boolean => {
      const city = compileCity(snapshot([
        { id: 10, ring: box(-20, -10, 20, 10), tags: { building: "yes", height: "12" } },
        { id: 11, ring: box(-20, -10, -8, 10), tags: { "building:part": "yes", height: "12" } },
        { id: 12, ring: box(8, -10, 20, 10), tags: { "building:part": "yes", height: "12" } },
        { id: 13, ring: box(-8, -10, 8, 10), tags: { "building:part": "yes", height: "12", min_height: String(clearance) } },
      ]));
      expect(city.buildings.some((b) => pointInRing([-14, 0], b.footprint))).toBe(true);
      return !city.buildings.some((b) => pointInRing([0, 0], b.footprint));
    };
    expect([1.5, 2.4, 2.5, 3, 4, 30].map(under)).toEqual([false, false, true, true, true, true]);
  });

  it("keeps the look out of what the simulation reads", () => {
    const shapes = [{ id: 10, ring: box(-10, -10, 10, 10), tags: { building: "yes", height: "20" } }];
    const plain = compileCity(snapshot(shapes));
    const dressed = compileCity(snapshot([
      { ...shapes[0]!, tags: { ...shapes[0]!.tags, "building:colour": "red", "roof:shape": "dome" } },
      { id: 11, ring: box(-4, -4, 4, 4), tags: { "building:part": "yes", height: "40", min_height: "20" } },
    ]));
    expect(only(dressed, 10).look?.parts).toHaveLength(1);
    expect(dressed.buildings.map(({ look: _look, ...solid }) => solid)).toEqual(plain.buildings);
  });

  it("builds a landmark that is mapped as a relation, stitched from the ways it is drawn with", () => {
    const half = [{ id: 20, ring: [[-15, -10], [15, -10], [15, 10]] as Vec2[], open: true as const }, { id: 21, ring: [[-15, -10], [-15, 10], [15, 10]] as Vec2[], open: true as const }];
    const members = [{ type: "way", ref: 20, role: "outer" }, { type: "way", ref: 21, role: "outer" }];
    const tags = { type: "multipolygon", building: "hotel", height: "76" };
    const city = compileCity(snapshot(half, [{ type: "relation", id: 500, members, tags }]));
    expect(only(city, 500)).toMatchObject({ height: 76, look: { use: "apartments" } });
    expect(pointInRing([0, 0], only(city, 500).footprint)).toBe(true);
    // Cut off by the edge of the extract, it does not close and is left out.
    expect(compileCity(snapshot(half, [{ type: "relation", id: 500, members: members.slice(1), tags }])).buildings).toHaveLength(0);
  });

  it("draws the mapped pieces in place of the box when they cover it, and on top of it when they do not", () => {
    const body = { id: 10, ring: box(-10, -10, 10, 10), tags: { building: "yes" } };
    const whole = compileCity(snapshot([body, { id: 11, ring: box(-10, -10, 10, 10), tags: { "building:part": "yes", height: "12" } }, { id: 12, ring: box(-5, -5, 5, 5), tags: { "building:part": "yes", height: "50", min_height: "12" } }]));
    expect(only(whole, 10).look).toMatchObject({ whole: true, parts: [{ from: 0, to: 12 }, { from: 12, to: 50 }] });
    // The map gives the building no height, so it takes that of its tallest piece.
    expect(only(whole, 10)).toMatchObject({ height: 50, heightSource: "height" });

    const tower = compileCity(snapshot([{ ...body, tags: { building: "yes", height: "20" } }, { id: 12, ring: box(-3, -3, 3, 3), tags: { "building:part": "yes", height: "60" } }, { id: 13, ring: box(4, 4, 6, 6), tags: { "building:part": "yes", height: "8" } }]));
    expect(only(tower, 10).look?.whole).toBeUndefined();
    expect(only(tower, 10).look?.parts?.map((p) => p.to)).toEqual([60]);
    expect(only(tower, 10).height).toBe(20);
  });

  it("lets a car drive through an arch and still stops it at the legs", () => {
    const city = compileCity(snapshot([
      { id: 10, ring: box(-20, -10, 20, 10), tags: { building: "triumphal_arch", height: "50" } },
      { id: 11, ring: box(-20, -10, -8, 10), tags: { "building:part": "yes", height: "30" } },
      { id: 12, ring: box(8, -10, 20, 10), tags: { "building:part": "yes", height: "30" } },
      { id: 13, ring: box(-20, -10, 20, 10), tags: { "building:part": "yes", height: "50", min_height: "30" } },
    ]));
    const solid = (p: Vec2): boolean => city.buildings.some((b) => pointInRing(p, b.footprint));
    expect(solid([0, 0])).toBe(false);
    expect(solid([-14, 0])).toBe(true);
    expect(solid([14, 0])).toBe(true);
    // Everything is drawn once, by the building itself.
    expect(city.buildings.map((b) => b.look?.parts?.length)).toEqual([3, 0]);
    const drive = (x: number): number => {
      const world = createCityWorld({ ...city, spawns: [{ x, z: -30, heading: 0 }] }, { seed: 1 });
      world.submitInput({ v: CONTRACT_VERSION, tick: 0, playerId: "player-1", steer: 0, throttle: 1, brake: false });
      for (let t = 0; t < 420; t += 1) world.advance(TICK_SECONDS);
      return world.snapshot().vehicles[0]!.z;
    };
    expect(drive(0)).toBeGreaterThan(15);
    expect(drive(-14)).toBeLessThan(-9);
    // A palace drawn stone by stone keeps its outline.
    const stones = Array.from({ length: 20 }, (_, i) => ({ id: 30 + i, ring: box(-20 + i * 2, -10, -19.2 + i * 2, 10), tags: { "building:part": "yes", height: "30" } }));
    const roof = { id: 13, ring: box(-20, -10, 20, 10), tags: { "building:part": "yes", height: "50", min_height: "30" } };
    const palace = compileCity(snapshot([{ id: 10, ring: box(-20, -10, 20, 10), tags: { building: "yes", height: "50" } }, roof, ...stones]));
    expect(palace.buildings).toHaveLength(1);
    // It still stops a car between the stones, so a low base there shows why.
    expect(palace.buildings[0]!.look?.parts?.at(-1)).toMatchObject({ ring: palace.buildings[0]!.footprint, from: 0, to: 1.2 });
  });
});

describe("a style where the map says nothing", () => {
  const home: Building = { id: 7, footprint: box(0, 0, 10, 12), height: 6, heightSource: "default" };
  const block: Building = { id: 7, footprint: box(0, 0, 18, 24), height: 18, heightSource: "default" };

  it("follows the part of the world, the size and the building's own number", () => {
    const paris = regionStyle({ lat: 48.87, lon: 2.3 });
    const marfa = regionStyle({ lat: 30.31, lon: -104.02 });
    expect(paris).not.toBe(marfa);
    expect(paris).toBe(regionStyle({ lat: 47, lon: 0 }));
    expect(regionStyle({ lat: -1.29, lon: 36.82 })).toBeDefined();
    const inParis = Array.from({ length: 40 }, (_, id) => buildingStyle({ ...block, id }, DEFAULT_LOOK, paris).shape);
    expect(inParis).toContain("mansard");
    const inMarfa = Array.from({ length: 40 }, (_, id) => buildingStyle({ ...home, id }, DEFAULT_LOOK, marfa).shape);
    expect(inMarfa).toContain("flat");
    expect(buildingStyle(home, DEFAULT_LOOK, paris)).toEqual(buildingStyle(home, DEFAULT_LOOK, paris));
    expect([likelyUse(120, 6), likelyUse(12, 3), likelyUse(4000, 9), likelyUse(900, 150)]).toEqual(["house", "shed", "industrial", "office"]);
  });

  it("lets the map win over the guess, and keeps a World Tour city's own colours", () => {
    const red = buildingStyle({ ...home, look: { wall: "#cc2222", shape: "dome" } }, DEFAULT_LOOK, regionStyle(ORIGIN));
    expect(red.shape).toBe("dome");
    expect(red.wall.r).toBeGreaterThan(red.wall.g * 2);
    const sf = PINNED_CITIES.find((c) => c.id === "sf-downtown")!;
    const look = cityLook(sf);
    expect(look).not.toBe(DEFAULT_LOOK);
    expect(buildingStyle(block, look, regionStyle(sf)).shape).toBe("flat");
  });

  it("gives a monument plain stone and a church tall windows", () => {
    const arch: Building = { ...block, look: { use: "monument" } };
    expect(buildingStyle(arch, DEFAULT_LOOK, regionStyle(ORIGIN), {}, { from: 0, across: 12 })).toMatchObject({ walls: "plain", street: "none" });
    expect(buildingStyle({ ...block, look: { use: "worship" } }, DEFAULT_LOOK, regionStyle(ORIGIN))).toMatchObject({ walls: "arched", shape: "gabled", street: "none" });
  });
});

/** Highest point, and whether every triangle faces along its normal with real numbers. */
function check(parts: readonly (BufferGeometry | null)[]): { top: number; low: number; triangles: number } {
  let top = -Infinity, low = Infinity, triangles = 0;
  for (const g of parts) {
    if (!g) continue;
    const pos = g.getAttribute("position"), nor = g.getAttribute("normal"), index = g.getIndex()!;
    for (let i = 0; i < pos.count; i += 1) {
      top = Math.max(top, pos.getY(i)); low = Math.min(low, pos.getY(i));
      if (!Number.isFinite(pos.getX(i) + pos.getY(i) + pos.getZ(i) + nor.getX(i) + nor.getY(i) + nor.getZ(i))) throw new Error("a corner is not a number");
    }
    triangles += index.count / 3;
    for (let i = 0; i < index.count; i += 3) {
      const [a, b, c] = [index.getX(i), index.getX(i + 1), index.getX(i + 2)];
      const u = [pos.getX(b) - pos.getX(a), pos.getY(b) - pos.getY(a), pos.getZ(b) - pos.getZ(a)] as const;
      const v = [pos.getX(c) - pos.getX(a), pos.getY(c) - pos.getY(a), pos.getZ(c) - pos.getZ(a)] as const;
      const cross = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]] as const;
      if (Math.hypot(...cross) > 1e-3 && cross[0] * nor.getX(a) + cross[1] * nor.getY(a) + cross[2] * nor.getZ(a) < 0) throw new Error("a triangle faces away from its normal");
    }
  }
  return { top, low, triangles };
}

describe("roofs and pieces", () => {
  it("keeps every roof inside the building's height, facing out, on plain and on odd outlines", () => {
    const L: Vec2[] = [[0, 0], [30, 0], [30, 10], [10, 10], [10, 26], [0, 26]];
    const shapes: RoofShape[] = ["gabled", "hipped", "pyramidal", "skillion", "round", "gambrel", "mansard", "dome", "onion"];
    for (const ring of [box(-6, -10, 6, 10), L]) {
      for (const shape of shapes) {
        const city = { ...compileCity(snapshot([])), buildings: [{ id: 5, footprint: ring, height: 12, heightSource: "height" as const, look: { shape, rise: 4 } }] };
        const geometry = buildCityGeometry(city);
        const { top, low, triangles } = check([...geometry.upper, ...geometry.ground, ...geometry.roof]);
        expect(triangles).toBeGreaterThan(10);
        expect(low).toBeGreaterThanOrEqual(0);
        // A shape the outline cannot carry becomes a flat roof with its low wall.
        expect(top, shape).toBeLessThanOrEqual(12.81);
        expect(top, shape).toBeGreaterThan(11.9);
      }
    }
  });

  it("faces a one-slope roof the way the map says it falls", () => {
    const city = { ...compileCity(snapshot([])), buildings: [{ id: 5, footprint: box(-8, -8, 8, 8), height: 12, heightSource: "height" as const, look: { shape: "skillion" as const, rise: 4, fall: 90 } }] };
    const roof = buildCityGeometry(city).roof[0]!;
    const pos = roof.getAttribute("position");
    const heights = (side: number): number[] => Array.from({ length: pos.count }, (_, i) => i).filter((i) => Math.abs(pos.getX(i) - side) < 0.01).map((i) => pos.getY(i));
    // East is +x: the roof is low there and high in the west.
    expect(Math.max(...heights(8))).toBeCloseTo(8);
    expect(Math.max(...heights(-8))).toBeCloseTo(12);
  });

  it("runs windows around a curved front and never squeezes one into a corner pier", () => {
    const round: Vec2[] = Array.from({ length: 40 }, (_, i) => [8 * Math.cos((i / 40) * 2 * Math.PI), 8 * Math.sin((i / 40) * 2 * Math.PI)]);
    const across = (ring: Vec2[]): number => {
      const city = { ...compileCity(snapshot([])), buildings: [{ id: 4, footprint: ring, height: 40, heightSource: "height" as const, look: { use: "apartments" as const, shape: "flat" as const } }] };
      const uv = buildCityGeometry(city).upper[0]!.getAttribute("uv");
      return Math.max(...Array.from({ length: uv.count }, (_, i) => uv.getX(i)));
    };
    // 50 m around at 3.2 m a window is 16 windows, four to a picture, though each wall is only 1.25 m long.
    expect(across(round)).toBeCloseTo(4);
    expect(across(box(0, 0, 1.2, 1.2))).toBe(0);
  });

  it("draws all four built-in cities in at most eight building meshes with every face outward", () => {
    for (const { id } of PINNED_CITIES) {
      const city = parseCity(JSON.parse(readFileSync(resolve(__dirname, "../../public/maps", id, "city.json"), "utf8")));
      const geometry = buildCityGeometry(city);
      const meshes = [...geometry.upper, ...geometry.ground, ...geometry.roof].filter(Boolean);
      expect(meshes.length).toBeLessThanOrEqual(8);
      expect(check(meshes).triangles).toBeGreaterThan(5000);
      geometry.dispose();
    }
  });
});
