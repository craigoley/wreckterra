// @vitest-environment jsdom
import { fromGeojsonVt } from "@maplibre/vt-pbf";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCityGeometry } from "../../src/game/CityScene";
import { CombatEffects } from "../../src/game/CombatEffects";
import { DUST_A_SECOND, DUST_AT_ONCE } from "../../src/game/crashes";
import type { createParticles, Spawn } from "../../src/game/particles";
import { createFords } from "../../src/game/splash";
import { buildTileCity } from "../../src/maps/build-tile-city";
import type { CacheRecord } from "../../src/maps/city-cache";
import { closestOnSegment, pointInRing, project, SIDEWALK_WIDTH_M, signedArea, type CityData, type Vec2 } from "../../src/maps/city-compiler";
import { decodeTile } from "../../src/maps/live-tiles";
import { createIndexedGeometry } from "../../src/maps/midtown";
import type { MappedScenery } from "../../src/maps/scenery-builder";
import { loadLiveCity, type LonLat, type TileFeature, type TileSet } from "../../src/maps/tile-city";
import { createCityMatch, PLAYER_ID } from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_SECONDS, type CombatSnapshot, type CombatVehicleState } from "../../src/sim/contracts";

const stage = vi.hoisted(() => ({ frame: (_state: unknown, _delta: number) => {}, camera: { position: { x: 0, y: 5, z: 0 } } }));
vi.mock(import("@react-three/fiber"), async (original) => ({
  ...(await original()),
  useFrame: ((frame: typeof stage.frame) => { stage.frame = frame; return null; }) as never,
  useThree: ((pick: (state: unknown) => unknown) => pick(stage)) as never,
}));
const made = vi.hoisted(() => ({ particles: [] as unknown[] }));
vi.mock(import("../../src/game/particles"), async (original) => {
  const real = await original();
  return { ...real, createParticles: (count, kind) => { const layer = real.createParticles(count, kind); made.particles.push(layer); return layer; } };
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const center = { lat: 44.465, lon: -72.687 };
const unit = project(center.lat - 0.001, center.lon + 0.001, center);
const ll = ([x, z]: Vec2): LonLat => [center.lon + (x / unit[0]) * 0.001, center.lat - (z / unit[1]) * 0.001];
const box = (x: number, z: number, halfX: number, halfZ: number): Vec2[] => [[x - halfX, z - halfZ], [x + halfX, z - halfZ], [x + halfX, z + halfZ], [x - halfX, z + halfZ], [x - halfX, z - halfZ]];
const way = (points: Vec2[], properties: TileFeature["properties"]): TileFeature => ({ layer: "transportation", geometry: "LineString", parts: [points.map(ll)], properties });
const water = (kind: string, points: Vec2[], more: TileFeature["properties"] = {}): TileFeature => ({ layer: "waterway", geometry: "LineString", parts: [points.map(ll)], properties: { class: kind, ...more } });
const shape = (layer: TileFeature["layer"], ring: Vec2[], properties: TileFeature["properties"]): TileFeature => ({ layer, geometry: "Polygon", parts: [ring.map(ll)], properties });

/** One long street from west to east at z = 0, and two that lead north and south from it. */
const town: TileFeature[] = [
  way([[-300, 0], [300, 0]], { class: "secondary" }),
  way([[-150, -300], [-150, 300]], { class: "tertiary" }),
  way([[150, -300], [150, 300]], { class: "tertiary" }),
  shape("building", box(220, 60, 15, 15), { render_height: 12 }),
];
const tiles = (more: TileFeature[], mapped: MappedScenery[] = []): TileSet => ({
  tileVersion: "v1", retrievedAt: "2026-12-26T00:00:00.000Z", tileUrl: "https://tiles.openfreemap.org/planet/v1/{z}/{x}/{y}.pbf",
  features: [...town, ...more], scenery: { release: "2026-12-16.0", features: mapped },
});
function build(more: TileFeature[], mapped: MappedScenery[] = []): CityData {
  const built = buildTileCity(tiles(more, mapped), center);
  if (!built.ok) throw new Error(built.reason);
  return built.city;
}
const within = (p: Vec2, polygons: Vec2[][][]): boolean => polygons.some(([outer, ...holes]) => pointInRing(p, outer!) && !holes.some((h) => pointInRing(p, h)));
const northToSouth = (x: number): Vec2[] => [[x, -300], [x, 300]];

/** The player at full throttle to the east from x = -60. */
function drive(city: CityData, z: number, seconds: number): CombatVehicleState {
  const match = createCityMatch({ ...city, spawns: [{ x: -60, z, heading: Math.PI / 2 }, ...city.spawns.filter((s) => s.x < -100)] }, { seed: 3, difficulty: "easy" });
  for (let i = 0; i < seconds / TICK_SECONDS; i += 1) {
    match.submitInput({ v: CONTRACT_VERSION, playerId: PLAYER_ID, tick: match.snapshot().tick, steer: 0, throttle: 1, brake: false });
    match.advance(TICK_SECONDS);
  }
  return match.snapshot().vehicles[0]!;
}

describe("water that the map holds only as a line", () => {
  it("makes a canal and a small river stop a car, with a low wall and a dry way where a street crosses", () => {
    for (const kind of ["canal", "river"]) {
      const city = build([water(kind, northToSouth(0))]);
      const { water: open, decks, banks, streams } = city.scenery!;
      const geometry = createIndexedGeometry(city);
      expect(within([0, 100], open)).toBe(true);
      expect(geometry.wayClear(-20, 100, 20, 100)).toBe(false);
      expect(geometry.clear(-20, 100, 20, 100)).toBe(true);
      expect(geometry.wayClear(-20, 0, 20, 0)).toBe(true);
      expect(within([0, 0], decks)).toBe(true);
      expect(banks.length).toBeGreaterThan(3);
      expect(streams).toEqual({ water: [], rims: [] });
      expect(drive(city, 100, 5).x).toBeLessThan(-2);
      expect(drive(city, 0, 5).x).toBeGreaterThan(20);
    }
  });

  it("shows a short canal between two pipes on both sides of the street that crosses it, and it stops a car there", () => {
    for (const kind of ["canal", "river"]) for (const reach of [20, 24, 30]) {
      const city = build([water(kind, [[0, -300], [0, -reach]], { brunnel: "tunnel" }), water(kind, [[0, -reach], [0, reach]]), water(kind, [[0, reach], [0, 300]], { brunnel: "tunnel" })]);
      const { water: open, decks } = city.scenery!;
      expect(open, `${kind}, ${2 * reach} m`).toHaveLength(2);
      expect(decks).toHaveLength(1);
      expect(drive(city, reach - 5, 6).x, `${kind}, ${2 * reach} m`).toBeLessThan(0);
    }
  });

  it("lets a car through a stream, a ditch and a drain without slowing it, and gives them soft banks instead of walls", () => {
    const dry = drive(build([]), 100, 5);
    for (const kind of ["stream", "ditch", "drain"]) {
      const city = build([water(kind, northToSouth(0))]);
      const { water: open, decks, banks, streams } = city.scenery!;
      expect(within([0, 100], streams!.water)).toBe(true);
      expect(within([0, 100], open)).toBe(false);
      expect(banks).toHaveLength(0);
      // The bank reaches past the water on both sides.
      const edge = Math.max(...streams!.water.flat(2).map(([x]) => x));
      expect(edge).toBeLessThan(1.6);
      for (const x of [-edge - 0.5, edge + 0.5]) expect(within([x, 100], streams!.rims) && !within([x, 100], streams!.water)).toBe(true);
      expect(within([0, 0], streams!.water)).toBe(false);
      expect(within([0, 0], decks)).toBe(true);
      expect(drive(city, 100, 5)).toEqual(dry);
    }
  });

  it("leaves out what runs in a pipe, what dries up, and what runs along under a street", () => {
    const none = build([]).scenery;
    expect(build([water("canal", northToSouth(0), { brunnel: "tunnel" }), water("stream", northToSouth(40), { brunnel: "tunnel" }), water("stream", northToSouth(80), { intermittent: 1 }), water("dam", northToSouth(-60))]).scenery).toEqual(none);
    // Its middle line runs under the edge of the pavement, for a long or a short way, and then away from the street.
    const street = build([]).roads.find((r) => r.highway === "secondary")!;
    const edge = street.width / 2 + SIDEWALK_WIDTH_M - 0.1;
    for (const from of [-60, 30, 48]) for (const kind of ["canal", "stream"]) {
      const { water: open, streams } = build([water(kind, [[from, edge], [60, edge], [60, 200]])]).scenery!;
      const wet = [...open, ...streams!.rims];
      expect(within([60, 100], wet)).toBe(true);
      for (let x = from - 5; x <= 54; x += 1) for (let z = -15; z <= 15; z += 1) expect(within([x, z], wet), `${kind} ${x},${z}`).toBe(false);
    }
  });

  it("changes nothing where the map has the banks too, and joins the line to them where they end", () => {
    const river = shape("water", box(0, -150, 20, 140), { class: "river" });
    const alone = build([river]).scenery!;
    // Eight metres past the end is a gap in the map, not a stream.
    expect(build([river, water("river", [[3, -280], [3, -2]])]).scenery).toEqual(alone);
    const lake = shape("water", box(0, 200, 20, 60), { class: "lake" });
    // Not one corner, with a ditch or a canal somewhere else: not at a street across the water, at a beach, or at an island about too small to show.
    const beach: MappedScenery = { kind: "ground", id: "b", surface: "sand", beach: true, outlines: [box(-60, 160, 50, 12).map(ll)] };
    const islet = (x: number, z: number, half: number): Vec2[] => [[x - half, z - half], [x, z - half - 0.1], [x + half, z - half], [x + half + 0.1, z], [x + half, z + half], [x - half, z + half], [x - half, z - half]];
    for (const half of [0.5, 0.86, 0.95, 0.98, 1, 1.02, 1.05, 2]) {
      const wide = (x: number, z: number, halfX: number, halfZ: number, kind: string): TileFeature => ({ ...shape("water", box(x, z, halfX, halfZ), { class: kind }), islands: [[islet(x + 5, z + 20, half).map(ll)]] });
      const mapped = [wide(-60, 0, 25, 100, "river"), wide(-60, 230, 60, 58, "ocean")];
      const { streams: _, ...before } = build(mapped, [beach]).scenery!;
      expect(before.shore && before.decks.length).toBeGreaterThan(0);
      const { streams: ditch, ...beside } = build([...mapped, water("ditch", northToSouth(80))], [beach]).scenery!;
      expect(ditch!.water.length).toBeGreaterThan(0);
      for (const part of ["water", "banks", "shore"] as const) expect(beside[part], `an island of ${2 * half} m, ${part}`).toEqual(before[part]);
      const canal = build([...mapped, water("canal", northToSouth(80))], [beach]).scenery!;
      for (const polygon of before.water) expect(canal.water).toContainEqual(polygon);
      for (const deck of before.decks) for (const now of [beside.decks, canal.decks]) expect(now).toContainEqual(deck);
    }
    const joined = build([lake, water("canal", [[0, 40], [0, 200]])]).scenery!;
    expect(joined.water).toHaveLength(1);
    expect(within([0, 60], joined.water) && within([0, 141], joined.water) && within([15, 200], joined.water)).toBe(true);
    // Wherever the steps along a narrow line fall, it reaches the shore at z = 140.
    for (const kind of ["ditch", "stream", "canal"]) for (let start = 40; start < 42; start += 0.25) {
      const { water: open, streams } = build([lake, water(kind, [[0, start], [0, 200]])]).scenery!;
      for (let z = 100; z < 150; z += 0.25) expect(within([0, z], open) || within([0, z], streams!.water), `${kind} from ${start} at ${z}`).toBe(true);
    }
  });

  it("keeps houses, trees and fences out of the water, and a statue on the bank of a stream", () => {
    const line = northToSouth(-80);
    const mapped: MappedScenery[] = [
      { kind: "tree", id: "in it", at: ll([-80, 100]) }, { kind: "tree", id: "beside it", at: ll([-70, 100]) },
      { kind: "statue", id: "on the bank", at: ll([-78.2, 120]), type: "statue" }, { kind: "statue", id: "in the canal", at: ll([219, -100]), type: "statue" },
      { kind: "barrier", id: "across", type: "fence", lines: [[[-120, 60], [-40, 60]].map((p) => ll(p as Vec2))] },
    ];
    const city = build([water("stream", line), water("canal", [[219, -200], [219, 200]]), shape("building", box(-80, 200, 10, 10), { render_height: 9 })], mapped);
    const { streams, water: open, things } = city.scenery!;
    expect(city.trees).toHaveLength(1);
    expect(city.scenery!.statues.map((s) => Math.round(s.z))).toEqual([120]);
    expect(things!.length).toBeGreaterThan(20);
    // From end to end, and clear of the soft bank.
    for (const t of things!) expect(Math.abs(t.x + 80) - ("long" in t ? t.long / 2 : 0)).toBeGreaterThan(2.2);
    for (const { footprint } of city.buildings) for (const ring of [...streams!.water, ...open].flat()) for (const p of ring) {
      // On its wall at most.
      const wall = Math.min(...footprint.map((a, i) => { const c = closestOnSegment(p, a, footprint[(i + 1) % footprint.length]!); return Math.hypot(c[0] - p[0], c[1] - p[1]); }));
      expect(!pointInRing(p, footprint) || wall < 0.2).toBe(true);
    }
  });

  it("leaves a pump house dry in the middle of a canal or a stream", () => {
    for (const kind of ["canal", "stream"]) for (const half of [0.6, 0.85, 1.2]) {
      const city = build([water(kind, northToSouth(0)), shape("building", box(0, 100, half, half), { render_height: 3 })]);
      expect(city.buildings).toHaveLength(2);
      const { water: open, streams } = city.scenery!;
      expect(within([0, 100], [...open, ...streams!.water, ...streams!.rims])).toBe(false);
      expect(within([0, 80], [...open, ...streams!.water])).toBe(true);
    }
  });

  it("leaves no spikes and no walled puddles where a canal and a street meet at a sharp angle or two streets lie side by side", () => {
    const street = build([]).roads.find((r) => r.highway === "secondary")!;
    const sharp = build([water("canal", [[-120, -84], [120, 84]])]).scenery!.water;
    expect(sharp).toHaveLength(2);
    // Beside the street the canal would begin as a spike of 35 degrees. It is blunt, and wide open a little farther on.
    const kerb = street.width / 2 + SIDEWALK_WIDTH_M + 0.4;
    const tip = (kerb - 3 * Math.hypot(1, 0.7)) / 0.7;
    expect(within([tip + 0.8, kerb + 0.2], sharp)).toBe(false);
    expect(within([tip + 5, kerb + 0.2], sharp)).toBe(true);
    // Between the carriageways of a boulevard a walled puddle would be left over, whatever the angle and wherever a side street ends or leads over.
    const wide = street.width + 2 * SIDEWALK_WIDTH_M;
    const side = (points: Vec2[]): TileFeature => way(points, { class: "tertiary" });
    for (const median of [1, 10, 17.7, 22]) for (const degrees of [18, 33, 60, 90]) {
      const beside = wide + median;
      const far = degrees < 30 ? 90 : 250;
      const slope = Math.tan((degrees * Math.PI) / 180);
      const at = (z: number): number => (z - beside / 2) / slope;
      const sides = degrees === 90 ? [0] : [-20, 0, 8];
      for (const x of sides) for (const more of [[], [side([[at(0) + x, 0], [at(0) + x, -90]])], [side([[at(beside) + x, beside], [at(beside) + x + 30, beside + 90]])], [side([[at(beside / 2) + x + 25, 0], [at(beside / 2) + x + 25, beside]])]]) {
        const { water: open } = build([way([[-300, beside], [300, beside]], { class: "secondary" }), ...more, water("canal", [[at(-far), -far], [at(beside + far), beside + far]])]).scenery!;
        const where = `a median of ${median} m, ${degrees} degrees, a side street at ${x}`;
        expect(open.length, where).toBeGreaterThanOrEqual(2);
        for (const p of open.flat(2)) expect(p[1] < 0 || p[1] > beside, `${where}: ${p.join()}`).toBe(true);
      }
    }
    // A canal between two lanes, with a path on each side, is there to be seen. It is no median.
    const lanes = [0, 26].map((z) => way([[-300, z + 60], [300, z + 60]], { class: "minor" }));
    const path = build([...lanes, water("canal", [[-200, 40], [-50, 60], [-44, 73], [40, 73], [46, 86], [200, 110]])]).scenery!.water;
    expect(within([0, 73], path)).toBe(true);
    // Nor is one left where two streets that do not run side by side cut a short piece out of a canal, and no bridge without water.
    for (const apart of [14, 20, 26, 34]) {
      const z = wide + apart;
      const { water: open, decks } = build([way([[-300, z - 260], [300, z + 260]], { class: "secondary" }), water("canal", [[0, 0], [0, z]])]).scenery!;
      for (const [outer] of open) expect(Math.abs(signedArea(outer!)), `${apart} m apart`).toBeGreaterThanOrEqual(24 * 6);
      if (open.length === 0) expect(decks).toEqual([]);
    }
    // A block of houses is no median, and a canal beside a street is seen between two others.
    const block = build([way([[-300, 70], [300, 70]], { class: "secondary" }), water("canal", northToSouth(0))]).scenery!.water;
    expect(within([0, 35], block)).toBe(true);
  });

  it("reads the lines from the waterway layer of a map tile", () => {
    const line = (kind: string, more = {}) => ({ type: 2 as const, tags: { class: kind, ...more }, geometry: [[[10, 10], [90, 10]]] });
    const bytes = fromGeojsonVt({ waterway: { features: [line("canal"), line("stream", { brunnel: "tunnel" })] } } as never, { version: 2, extent: 4096 });
    expect(decodeTile(bytes, { z: 14, x: 4884, y: 5952 })).toMatchObject([
      { layer: "waterway", geometry: "LineString", properties: { class: "canal" } }, { layer: "waterway", geometry: "LineString", properties: { class: "stream", brunnel: "tunnel" } },
    ]);
  });

  it("costs one mesh each for the water, its banks and the bridges, however many streams there are and whatever else is wet", () => {
    const meshes = (more: TileFeature[], mapped: MappedScenery[] = []): string[] => {
      const { dispose: _, ...parts } = buildCityGeometry(build(more, mapped));
      return Object.entries(parts).flatMap(([name, part]) => (Array.isArray(part) ? part.flatMap((g, i) => (g ? [`${name} ${i}`] : [])) : part ? [name] : []));
    };
    const many = Array.from({ length: 12 }, (_, i) => water(i % 2 ? "stream" : "ditch", northToSouth(-120 + i * 20)));
    const dry = meshes([]);
    expect(meshes(many)).toEqual(meshes(many.slice(0, 1)));
    expect(meshes(many).filter((name) => !dry.includes(name)).sort()).toEqual(["decks", "flats", "water"]);
    // A place that has a lake with a bridge and a court draws all three already.
    const lake = shape("water", box(0, 0, 20, 60), { class: "lake" });
    const court: MappedScenery = { kind: "ground", id: "c", surface: "court", outlines: [box(60, 60, 10, 10).map(ll)] };
    expect(meshes([lake, ...many], [court])).toEqual(meshes([lake], [court]));
  });

  it("builds a kept place again that was kept before there were any", async () => {
    const records = new Map<string, CacheRecord>();
    const cache = { get: async (key: string) => records.get(key), put: async (key: string, record: CacheRecord) => { records.set(key, record); } };
    const fetchTiles = async (): Promise<TileSet> => tiles([water("stream", northToSouth(0))]);
    await loadLiveCity(center, { cache, fetchTiles });
    for (const record of records.values()) if (record.kind === "city") delete record.city.scenery!.streams;
    const kept = await loadLiveCity(center, { cache, fetchTiles });
    if (!kept.ok) throw new Error(kept.reason);
    expect(kept.from).toBe("cache");
    expect((await kept.fuller)?.scenery?.streams?.water.length).toBeGreaterThan(0);
    const again = await loadLiveCity(center, { cache, fetchTiles });
    expect(again.ok && again.fuller).toBeUndefined();
  });

  it("keeps a place with all its sights as it is while the device saves data, and reads nothing in vain", async () => {
    const records = new Map<string, CacheRecord>();
    const cache = { get: async (key: string) => records.get(key), put: async (key: string, record: CacheRecord) => { records.set(key, record); } };
    const fetchTiles = vi.fn(async (): Promise<TileSet> => tiles([water("stream", northToSouth(0))]));
    await loadLiveCity(center, { cache, fetchTiles });
    for (const record of records.values()) if (record.kind === "city") delete record.city.scenery!.streams;
    vi.stubGlobal("navigator", { connection: { saveData: true } });
    try {
      const saving = await loadLiveCity(center, { cache, fetchTiles });
      expect(saving).toMatchObject({ ok: true, from: "cache" });
      expect(saving.ok && saving.fuller).toBeUndefined();
      expect(fetchTiles).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
    const after = await loadLiveCity(center, { cache, fetchTiles });
    expect(after.ok && (await after.fuller)?.scenery?.streams?.water.length).toBeGreaterThan(0);
  });
});

describe("the splash of a car in a stream", () => {
  const stream: Vec2[][][] = [[box(0, 0, 1.4, 50).slice(0, -1)]];
  const PLAYER = { playerId: PLAYER_ID, alive: true, health: 100, maxHealth: 100, boost: 0, airborne: 0, z: 0, heading: Math.PI / 2 };
  function open(cars = 1, fords = stream) {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.spyOn(console, "error").mockImplementation(() => {}); // React does not know the names of three's own elements
    const live = { current: { tick: 0, vehicles: [], missiles: [], match: { status: "running" } } as unknown as CombatSnapshot };
    render(<CombatEffects live={live} bus={{ current: { events: [] } }} fords={fords} />);
    const [smoke] = made.particles.slice(-2) as ReturnType<typeof createParticles>[];
    const drops = vi.spyOn(smoke!, "spawn");
    let tick = 0;
    /** One frame with every car at `x`, `ticks` after the last one. Returns the drops it threw. */
    const frame = (x: number, speed = 20, more: Partial<CombatVehicleState> = {}, ticks = 1): Spawn[] => {
      tick += ticks;
      const vehicles = Array.from({ length: cars }, (_, i) => ({ ...PLAYER, x, speed, ...(i ? { playerId: `bot-${i}` } : {}), ...more }));
      live.current = { ...live.current, tick, vehicles: vehicles as unknown as CombatVehicleState[] };
      drops.mockClear();
      stage.frame({}, ticks * TICK_SECONDS);
      return drops.mock.calls.map(([drop]) => drop);
    };
    return { frame };
  }

  it("goes up on both sides as the car drives in, and stops when it is out", () => {
    const { frame } = open();
    expect(frame(-3)).toHaveLength(0);
    const first = frame(-1.2);
    expect(first.length).toBeGreaterThan(8);
    expect(first.some((d) => d.z > 0.5) && first.some((d) => d.z < -0.5)).toBe(true);
    for (const x of [-0.8, -0.4]) expect(frame(x).length).toBeLessThan(first.length);
    expect(frame(3.5)).toHaveLength(0);
    expect(frame(4)).toHaveLength(0);
  });

  it("shows for a fast car on a slow phone, and not for one that flies over or creeps", () => {
    // A boosted car at 15 frames a second: before it in one frame and behind it in the next, wherever the frames fall.
    for (let from = -5; from < -1.5; from += 0.25) {
      const { frame } = open();
      frame(from, 57.6);
      const drops = frame(from + 6.6, 57.6, {}, 4);
      expect(drops.length, `from ${from}`).toBeGreaterThan(8);
      // It rises from the water, not from where the car has got to.
      expect(Math.abs(drops.reduce((sum, d) => sum + d.x, 0) / drops.length)).toBeLessThan(1.4);
      expect(frame(from + 13.2, 57.6, {}, 4)).toHaveLength(0);
    }
    expect((() => { const { frame } = open(); frame(-3); return frame(0, 20, { airborne: 0.4 }); })()).toHaveLength(0);
    expect((() => { const { frame } = open(); frame(-3); return frame(0, 1); })()).toHaveLength(0);
  });

  it("shows twice when one frame takes a car out of one ditch and through the next", () => {
    const ditches = [0, 2.6].map((x) => [box(x, 0, 0.7, 50).slice(0, -1)]);
    const { frame } = open(1, ditches);
    frame(-2);
    frame(0.3);
    const drops = frame(4.1, 57.6, {}, 4);
    expect(drops.length).toBeGreaterThan(8);
    expect(Math.abs(drops.reduce((sum, d) => sum + d.x, 0) / drops.length - 2.6)).toBeLessThan(1);
  });

  it("costs a phone no more than dust does, however many cars drive along a stream", () => {
    const { frame } = open(8);
    frame(-3);
    let thrown = 0;
    for (let i = 0; i < 120; i += 1) thrown += frame(0).length;
    expect(thrown).toBeGreaterThan(0);
    expect(thrown).toBeLessThanOrEqual(DUST_AT_ONCE + 2 * DUST_A_SECOND + 1);
  });

  it("knows the islands in a stream, and a place without one", () => {
    const fords = createFords([[box(0, 0, 10, 10).slice(0, -1), box(0, 0, 2, 2).slice(0, -1)]]);
    const stand = (x: number, z: number) => fords([x, z], [x, z]);
    expect([stand(5, 5), stand(0, 0), stand(20, 0)]).toEqual([[{ at: [5, 5], begun: true, still: true }], [], []]);
    expect(fords([-12, 0], [12, 0])).toEqual([-6, 6].map((x) => ({ at: [expect.closeTo(x), 0], begun: false, still: false })));
    expect(createFords()([0, 0], [9, 9])).toEqual([]);
  });
});
