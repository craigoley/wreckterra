import { fromGeojsonVt } from "@maplibre/vt-pbf";
import { createRoot, extend } from "@react-three/fiber";
import { act } from "react";
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { StreetThings } from "../../src/game/CityScene";
import { carReach, carScale, createCarGeometry } from "../../src/game/carModel";
import { createStreetThings } from "../../src/game/streetThings";
import { buildTileCity } from "../../src/maps/build-tile-city";
import type { CacheRecord } from "../../src/maps/city-cache";
import { closestOnSegment, pointInRing, project, type CityData, type Vec2 } from "../../src/maps/city-compiler";
import { SHELTER_DEEP_M, SHELTER_LONG_M, type StreetThing } from "../../src/maps/scenery";
import type { MappedScenery } from "../../src/maps/scenery-builder";
import { decodeScenery } from "../../src/maps/scenery-tiles";
import { MAX_BARRIERS } from "../../src/maps/street-things";
import { loadLiveCity, type LonLat, type TileFeature, type TileSet } from "../../src/maps/tile-city";
import { createCityMatch, PLAYER_ID } from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_SECONDS, type CombatSnapshot, type VehicleKind } from "../../src/sim/contracts";

const center = { lat: 44.465, lon: -72.687 };
const unit = project(center.lat - 0.001, center.lon + 0.001, center);
/** Local metres to degrees; east is +x and south is +z, as in the game. */
const ll = ([x, z]: Vec2): LonLat => [center.lon + (x / unit[0]) * 0.001, center.lat - (z / unit[1]) * 0.001];
const box = (x: number, z: number, halfX: number, halfZ: number): Vec2[] => [[x - halfX, z - halfZ], [x + halfX, z - halfZ], [x + halfX, z + halfZ], [x - halfX, z + halfZ], [x - halfX, z - halfZ]];
const street = (points: Vec2[]): TileFeature => ({ layer: "transportation", geometry: "LineString", parts: [points.map(ll)], properties: { class: "tertiary" } });
const area = (layer: TileFeature["layer"], ring: Vec2[], properties: TileFeature["properties"]): TileFeature => ({ layer, geometry: "Polygon", parts: [ring.map(ll)], properties });

/** Two streets that cross, a river in the east and a house in the south. */
const town = [street([[-300, 0], [200, 0]]), street([[0, -300], [0, 300]]), area("water", box(280, 0, 40, 340), { class: "river" }), area("building", box(-100, 100, 10, 10), { render_height: 12 })];
const barrier = (id: string, points: Vec2[], more: Partial<Extract<MappedScenery, { kind: "barrier" }>> = {}): MappedScenery => ({ kind: "barrier", id, type: "fence", lines: [points.map(ll)], ...more });
const tiles = (mapped: MappedScenery[]): TileSet => ({ tileVersion: "v1", retrievedAt: "2026-12-26T00:00:00.000Z", tileUrl: "https://tiles.example/{z}/{x}/{y}.pbf", features: town, scenery: { release: "2026-12-16.0", features: mapped } });
function build(mapped: MappedScenery[]): CityData {
  const built = buildTileCity(tiles(mapped), center);
  if (!built.ok) throw new Error(built.reason);
  return built.city;
}
const thingsOf = (mapped: MappedScenery[]): StreetThing[] => build(mapped).scenery!.things!;
type Piece = Extract<StreetThing, { long: number }>;
const endsOf = (t: Piece): [Vec2, Vec2] => { const [x, z] = [(Math.cos(t.turn) * t.long) / 2, (-Math.sin(t.turn) * t.long) / 2]; return [[t.x - x, t.z - z], [t.x + x, t.z + z]]; };

describe("fences, walls, benches and bus stops from the map", () => {
  it("cuts a fence into pieces along its line, and leaves out what is on a street, in a building or in water", () => {
    const pieces = thingsOf([barrier("f", [[-60, 40], [60, 40]]), barrier("house", [[-130, 100], [-70, 100]]), barrier("river", [[200, 60], [300, 60]])]) as Piece[];
    const fence = pieces.filter((t) => Math.abs(t.z - 40) < 0.1);
    const width = build([]).roads.find((r) => Math.abs(r.points[0]![0]) < 1)!.width;
    // All of it but the street's own width.
    const drawn = fence.reduce((sum, t) => sum + t.long, 0);
    expect(drawn).toBeGreaterThan(120 - width - 6);
    expect(drawn).toBeLessThan(120 - width);
    for (const t of pieces) for (const [x, z] of [...endsOf(t), [t.x, t.z] as Vec2]) {
      expect(Math.abs(x)).toBeGreaterThan(width / 2);
      expect(pointInRing([x, z], box(-100, 100, 10, 10))).toBe(false);
      expect(x).toBeLessThan(240.1);
    }
    // Between two pieces' ends and middles too: a corner that only just reaches into the line.
    const grazed = (what: TileFeature[]): Piece[] => {
      const built = buildTileCity({ ...tiles([barrier("w", [[20, 40], [60, 40]], { type: "wall" })]), features: [...town, ...what] }, center);
      return built.ok ? (built.city.scenery!.things as Piece[]) : [];
    };
    const whole = grazed([]).length;
    for (const x of [31, 31.7, 32.4, 33.1]) {
      const corner: Vec2[] = [[x, 39.7], [x + 5, 50], [x - 5, 50], [x, 39.7]];
      for (const what of [area("water", corner, { class: "lake" }), area("building", corner, { render_height: 8 })]) {
        const left = grazed([what]);
        expect(left.length).toBeLessThan(whole);
        expect(left.length).toBeGreaterThan(whole - 4);
        for (const t of left) expect(Math.abs(t.x - x) - t.long / 2).toBeGreaterThan(0);
      }
    }
    expect(pieces.some((t) => Math.abs(t.z - 100) < 0.1)).toBe(true);
    expect(pieces.some((t) => Math.abs(t.z - 60) < 0.1)).toBe(true);
  });

  it("draws a fence once that lies in two tiles, and keeps its height, colour and bends", () => {
    const line: Vec2[] = [[20, 40], [60, 40], [60, 80]];
    const once = thingsOf([barrier("f", line)]);
    // The second tile has the end of the first leg again, cut elsewhere.
    expect(thingsOf([barrier("f", line), barrier("f", [[47, 40], [60, 40], [60, 80]])])).toEqual(once);
    const odd = thingsOf([barrier("wall", [[20, 40], [40, 60]], { type: "wall", height: 9, colour: "#94584a" })]) as Piece[];
    expect(odd[0]).toMatchObject({ kind: "wall", colour: "#94584a" });
    // Lower than the camera, whatever the map says.
    expect(odd[0]!.height).toBeLessThan(2);
    for (const t of odd) for (const p of endsOf(t)) expect(Math.hypot(...closestOnSegment(p, [20, 40], [40, 60]).map((v, i) => v - p[i]!))).toBeLessThan(0.05);
  });

  it("stands a bus stop at the kerb and its shelter behind it, open to the street", () => {
    const width = build([]).roads[0]!.width;
    const things = thingsOf([{ kind: "stop", id: "s", at: ll([60, 1]), shelter: true }, { kind: "stop", id: "s", at: ll([60, 1]), shelter: true }, { kind: "stop", id: "plain", at: ll([-60, -9]), shelter: false }]);
    expect(things.map((t) => t.kind).sort()).toEqual(["shelter", "stop", "stop"]);
    const shelter = things.find((t) => t.kind === "shelter")!;
    const pole = things.filter((t) => t.kind === "stop").find((t) => t.x > 0)!;
    expect(Math.abs(pole.z)).toBeGreaterThan(width / 2);
    expect(Math.abs(pole.z)).toBeLessThan(width / 2 + 1.5);
    expect(Math.abs(shelter.z) - SHELTER_DEEP_M / 2).toBeGreaterThan(width / 2);
    expect(Math.hypot(shelter.x - pole.x, shelter.z - pole.z)).toBeLessThan(SHELTER_LONG_M);
    // On the pavement, and at the far side of a wide one, it still stands at the kerb. Far from any street there is none.
    for (const off of [width / 2 + 2, width / 2 + 7, -width / 2 - 2]) {
      const [stop, roof] = ["stop", "shelter"].map((kind) => thingsOf([{ kind: "stop", id: "p", at: ll([60, off]), shelter: true }]).find((t) => t.kind === kind)!);
      expect(Math.sign(stop!.z)).toBe(Math.sign(off));
      expect(Math.abs(stop!.z) - width / 2).toBeCloseTo(0.7, 1);
      expect(Math.abs(roof!.z) - width / 2).toBeLessThan(3);
    }
    // A lane behind the pavement is nearer than the middle of the wide street, but the shelter still looks at its own street.
    const wide: TileFeature = { ...street([[-300, 0], [200, 0]]), properties: { class: "motorway" } };
    const lane: TileFeature = { ...street([[-300, 15], [200, 15]]), properties: { class: "service" } };
    const both = buildTileCity({ ...tiles([{ kind: "stop", id: "p", at: ll([60, 9]), shelter: true }]), features: [wide, lane, town[1]!] }, center);
    if (!both.ok) throw new Error(both.reason);
    for (const t of both.city.scenery!.things!) {
      expect(t.z).toBeGreaterThan(8);
      expect(t.z).toBeLessThan(12);
      expect(Math.cos(t.turn)).toBeCloseTo(-1, 1);
    }
    expect(both.city.scenery!.things).toHaveLength(2);
    expect(thingsOf([{ kind: "stop", id: "far", at: ll([60, 60]), shelter: true }])).toEqual([]);
    // Its front looks at the street, which runs along z = 0.
    expect(Math.cos(shelter.turn) * Math.sign(shelter.z)).toBeCloseTo(-1, 1);
  });

  it("draws no more fences than a phone can, the nearest ones", () => {
    const rows = Array.from({ length: 60 }, (_, i) => barrier(`row ${i}`, [[20, 20 + i * 5], [230, 20 + i * 5]]));
    const pieces = thingsOf(rows);
    expect(pieces).toHaveLength(MAX_BARRIERS);
    const far = Math.max(...pieces.map((t) => Math.hypot(t.x, t.z)));
    expect(far).toBeLessThan(300);
  });

  it("reads them from a published tile, and leaves what is not at street level", () => {
    const point = (id: string, kind: string, source: Record<string, string> = {}, more = {}) => ({ type: 1 as const, tags: { id, class: kind, source_tags: JSON.stringify(source), ...more }, geometry: [[100, 100]] });
    const line = (id: string, kind: string, source: Record<string, string> = {}, more = {}) => ({ type: 2 as const, tags: { id, class: kind, source_tags: JSON.stringify(source), ...more }, geometry: [[[10, 10], [90, 10]]] });
    const bytes = fromGeojsonVt({ infrastructure: { features: [
      line("iron", "fence", { "fence:colour": "black", height: "1.5" }), line("planks", "fence", { fence_type: "wood" }), line("brick", "wall", { material: "brick" }),
      line("slope", "retaining_wall"), line("green", "hedge", { height: "4'0\"" }), point("seat", "bench", { direction: "E" }), point("stop", "bus_stop", { shelter: "yes" }), point("pole", "bus_stop", { shelter: "no" }),
      line("on a roof", "fence", {}, { level: 1 }), line("on a bridge", "wall", { layer: "1" }), point("in a station", "bench", { indoor: "yes" }), line("in a tunnel", "wall", { tunnel: "yes" }),
      point("on top", "bench", { location: "roof" }), point("rooftop", "bench", { location: "rooftop" }), line("over the river", "fence", { bridge: "yes" }), point("below", "bench", { location: "underground" }),
      line("wire", "power_line"), point("bin", "waste_basket"),
    ] } } as never, { version: 2, extent: 4096 });
    const found = decodeScenery(bytes, { z: 13, x: 2442, y: 2976 });
    expect(found.map((f) => f.id)).toEqual(["iron", "planks", "brick", "slope", "green", "seat", "stop", "pole"]);
    const of = (id: string) => found.find((f) => f.id === id);
    expect(of("iron")).toMatchObject({ kind: "barrier", type: "fence", height: 1.5, colour: expect.stringMatching(/^#/) });
    expect(of("planks")).toMatchObject({ type: "boards" });
    expect(of("brick")).toMatchObject({ type: "wall", colour: expect.stringMatching(/^#/) });
    expect(of("slope")).toMatchObject({ type: "wall" });
    expect((of("green") as { height: number }).height).toBeCloseTo(1.22, 2);
    // Somebody on this bench looks east, which is +x.
    expect(Math.sin((of("seat") as { turn: number }).turn)).toBeCloseTo(1);
    expect([of("stop"), of("pole")]).toMatchObject([{ kind: "stop", shelter: true }, { kind: "stop", shelter: false }]);
  });

  it("builds a kept place again that was kept before there were any", async () => {
    const records = new Map<string, CacheRecord>();
    const cache = { get: async (key: string) => records.get(key), put: async (key: string, record: CacheRecord) => { records.set(key, record); } };
    const fetchTiles = async (): Promise<TileSet> => ({ ...tiles([barrier("f", [[20, 40], [60, 40]])]), detail: undefined });
    await loadLiveCity(center, { cache, fetchTiles });
    for (const record of records.values()) if (record.kind === "city") delete record.city.scenery!.things;
    const kept = await loadLiveCity(center, { cache, fetchTiles });
    if (!kept.ok) throw new Error(kept.reason);
    expect(kept.from).toBe("cache");
    expect((await kept.fuller)?.scenery?.things?.length).toBeGreaterThan(0);
    // When the source of the detail does not answer this time, the kept place is not replaced by a plainer one.
    for (const record of records.values()) if (record.kind === "city") delete record.city.scenery!.things;
    const before = JSON.stringify([...records]);
    const without = await loadLiveCity(center, { cache, fetchTiles: async () => ({ ...tiles([]), scenery: null as never }) });
    if (!without.ok) throw new Error(without.reason);
    expect(await without.fuller).toBeNull();
    expect(JSON.stringify([...records])).toBe(before);
  });
});

const fence = (x: number, z: number, turn = 0): StreetThing => ({ kind: "fence", x, z, turn, long: 2.6, height: 1.3 });
const car = (x: number, z: number, more = {}) => ({ kind: "switchback" as VehicleKind, x, z, heading: 0, speed: 20, airborne: 0, ...more });
/** The highest corner of a mesh between two places along x. */
function heightAt(geometry: THREE.BufferGeometry, x0: number, x1: number): number {
  const p = geometry.getAttribute("position");
  let top = 0;
  for (let i = 0; i < p.count; i += 1) if (p.getX(i) >= x0 && p.getX(i) <= x1) top = Math.max(top, p.getY(i));
  return top;
}

describe("a car against a fence", () => {
  it("knocks over the piece it touches, away from itself, and leaves the next one standing", () => {
    const row = createStreetThings([fence(0, 10), fence(2.6, 10), fence(5.2, 10)]);
    expect(row.update([car(0, 5)], 1 / 60)).toBe(0);
    expect(heightAt(row.geometry!, -1.2, 1.2)).toBeGreaterThan(1.2);
    expect(row.update([car(0, 8)], 1 / 60)).toBe(1);
    // It takes a moment to fall, and is not hit twice.
    expect(heightAt(row.geometry!, -1.2, 1.2)).toBeGreaterThan(0.8);
    for (let i = 0; i < 60; i += 1) expect(row.update([car(0, 8)], 1 / 60)).toBe(0);
    expect(heightAt(row.geometry!, -1.2, 1.2)).toBeLessThan(0.4);
    expect(heightAt(row.geometry!, 3, 6)).toBeGreaterThan(1.2);
    const p = row.geometry!.getAttribute("position");
    let far = -Infinity;
    for (let i = 0; i < p.count; i += 1) if (Math.abs(p.getX(i)) < 1.2) far = Math.max(far, p.getZ(i));
    expect(far).toBeGreaterThan(11);
    row.stand();
    expect(heightAt(row.geometry!, -1.2, 1.2)).toBeGreaterThan(1.2);
    row.dispose();
  });

  it("falls when any car's bumper meets it, and not before", () => {
    for (const kind of ["switchback", "rivet", "voltage"] as const) for (const role of [undefined, "rammer"] as const) {
      const { body, dispose } = createCarGeometry(kind, "#ffffff", "#000000", role === "rammer");
      body.computeBoundingBox();
      const { min, max } = body.boundingBox!;
      const [wide, , long] = carScale(kind);
      const reach = carReach(kind, role === "rammer");
      expect(Math.abs(reach.ahead - max.z * long)).toBeLessThan(0.03);
      expect(Math.abs(reach.behind + min.z * long)).toBeLessThan(0.03);
      expect(Math.abs(reach.side - max.x * wide)).toBeLessThan(0.03);
      dispose();
      const touches = (z: number, heading: number): number => createStreetThings([fence(0, z)]).update([car(0, 0, { kind, role, heading, speed: 0 })], 1 / 60);
      expect([touches(max.z * long, 0), touches(max.z * long + 0.15, 0)]).toEqual([1, 0]);
      expect([touches(min.z * long, 0), touches(min.z * long - 0.15, 0)]).toEqual([1, 0]);
      expect([touches(max.x * wide, Math.PI / 2), touches(max.x * wide + 0.15, Math.PI / 2)]).toEqual([1, 0]);
    }
    // Between the car and the middle of a hedge are its leaves.
    expect(createStreetThings([{ ...fence(0, 3.25), kind: "hedge" } as StreetThing]).update([car(0, 0)], 1 / 60)).toBe(1);
  });

  it("falls backwards for a car in reverse, at once for a player who wants less motion, and not under a jumping car", () => {
    const row = createStreetThings([fence(0, 10)]);
    expect(row.update([car(0, 9, { airborne: 12 })], 1 / 60)).toBe(0);
    // The car stands beyond the fence with its nose away from it, and backs into it.
    expect(row.update([car(0, 12, { speed: -8 })], 1 / 60, true)).toBe(1);
    expect(heightAt(row.geometry!, -2, 2)).toBeLessThan(0.4);
    const p = row.geometry!.getAttribute("position");
    expect(Math.min(...Array.from({ length: p.count }, (_, i) => p.getZ(i)))).toBeLessThan(9);
  });

  it("tests the car's real outline when it stands across", () => {
    // 1.9 m beside the middle of the car: under it when the car is turned, beside it when it is not.
    const beside = [fence(1.9, 0, Math.PI / 2)];
    expect(createStreetThings(beside).update([car(0, 0)], 1 / 60)).toBe(0);
    expect(createStreetThings(beside).update([car(0, 0, { heading: Math.PI / 2 })], 1 / 60)).toBe(1);
  });

  it("draws every kind as one mesh with one draw call", () => {
    const kinds: StreetThing[] = [fence(0, 0), { ...fence(5, 0), kind: "boards" } as StreetThing, { ...fence(10, 0), kind: "wall" } as StreetThing, { ...fence(15, 0), kind: "hedge" } as StreetThing, ...(["bench", "stop", "shelter"] as const).map((kind, i): StreetThing => ({ kind, x: 20 + i * 5, z: 0, turn: 0 }))];
    const { geometry } = createStreetThings(kinds);
    expect(geometry!.groups).toHaveLength(0);
    kinds.forEach((t) => expect(heightAt(geometry!, t.x - 2, t.x + 2)).toBeGreaterThan(0.7));
    expect(createStreetThings([]).geometry).toBeNull();
  });

  it("plays exactly the same match with and without them", () => {
    const rows = [barrier("a", [[-200, 12], [200, 12]], { type: "wall" }), barrier("b", [[12, -200], [12, 200]])];
    const [open, fenced] = [build([]), build(rows)];
    expect(fenced.scenery!.things!.length).toBeGreaterThan(100);
    const play = (city: CityData): CombatSnapshot => {
      const match = createCityMatch(city, { seed: 5 });
      for (let t = 0; t < 1800; t += 1) {
        match.submitInput({ v: CONTRACT_VERSION, playerId: PLAYER_ID, tick: match.snapshot().tick, steer: Math.sin(t / 90), throttle: 1, brake: false });
        match.advance(TICK_SECONDS);
      }
      return match.snapshot();
    };
    expect(play(fenced)).toEqual(play(open));
  });

  it("falls in the scene, stands again in the next match and stays down on a drive into the next square", async () => {
    const { Mesh } = THREE;
    extend({ Mesh });
    const root = createRoot(document.createElement("canvas"));
    const scene = new THREE.Scene();
    await root.configure({ gl: { render: () => {}, setSize: () => {}, setPixelRatio: () => {} } as unknown as THREE.WebGLRenderer, dpr: 1, frameloop: "never", scene });
    const city = build([]);
    const [first, second, third] = [1, 2, 3].map((seed) => createCityMatch(city, { seed, bots: 0 })) as [ReturnType<typeof createCityMatch>, ReturnType<typeof createCityMatch>, ReturnType<typeof createCityMatch>];
    const live = { current: { ...first.snapshot(), vehicles: [{ ...first.snapshot().vehicles[0]!, ...car(0, 8) }] } };
    const material = new THREE.MeshBasicMaterial();
    const here = [fence(0, 10)];
    const top = (): number => { let most = 0; scene.traverse((m) => { if (m instanceof Mesh) most = Math.max(most, heightAt(m.geometry, -1000, 1000)); }); return most; };
    let state: { advance(time: number): void } | undefined;
    const show = async (things: StreetThing[], match: typeof first, shift?: { x: number; z: number } | null) => {
      await act(async () => { state = root.render(<StreetThings things={things} match={match} live={live} material={material} {...(shift === undefined ? {} : { shift })} />).getState(); });
    };
    const frames = async (from: number) => { await act(async () => { for (let i = 0; i < 30; i += 1) state!.advance(from + i / 30); }); };
    try {
      await show(here, first);
      expect(top()).toBeGreaterThan(1.2);
      await frames(1);
      expect(top()).toBeLessThan(0.4);
      // Restart keeps the match and winds its clock back.
      live.current = { ...live.current, tick: 900, vehicles: [{ ...live.current.vehicles[0]!, x: 100 }] };
      await frames(2);
      expect(top()).toBeLessThan(0.4);
      live.current = { ...live.current, tick: 0 };
      await frames(3);
      expect(top()).toBeGreaterThan(1.2);
      live.current = { ...live.current, tick: 60, vehicles: [{ ...live.current.vehicles[0]!, x: 0 }] };
      await frames(4);
      expect(top()).toBeLessThan(0.4);
      // A new match, with the car elsewhere.
      live.current = { ...live.current, vehicles: [{ ...live.current.vehicles[0]!, x: 100 }] };
      await show(here, second);
      expect(top()).toBeGreaterThan(1.2);
      live.current = { ...live.current, vehicles: [{ ...live.current.vehicles[0]!, x: 0 }] };
      await frames(5);
      expect(top()).toBeLessThan(0.4);
      // The next square of a drive counts from another middle.
      live.current = { ...live.current, vehicles: [{ ...live.current.vehicles[0]!, x: 100 }], tick: 0 };
      await show([fence(-300, 10)], third, { x: -300, z: 0 });
      expect(top()).toBeLessThan(0.4);
      await frames(6);
      expect(top()).toBeLessThan(0.4);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});
