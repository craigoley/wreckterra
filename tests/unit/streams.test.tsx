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
import { closestOnSegment, pointInRing, project, SIDEWALK_WIDTH_M, type CityData, type Vec2 } from "../../src/maps/city-compiler";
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
    // Its middle line runs 120 m under the edge of the pavement and then away from the street.
    const street = build([]).roads.find((r) => r.highway === "secondary")!;
    const edge = street.width / 2 + SIDEWALK_WIDTH_M - 0.1;
    const { water: open } = build([water("canal", [[-60, edge], [60, edge], [60, 200]])]).scenery!;
    expect(within([60, 100], open)).toBe(true);
    for (let x = -60; x <= 50; x += 5) for (let z = -15; z <= 15; z += 1) expect(within([x, z], open), `${x},${z}`).toBe(false);
  });

  it("changes nothing where the map has the banks too, and joins the line to them where they end", () => {
    const river = shape("water", box(0, -150, 20, 140), { class: "river" });
    const alone = build([river]).scenery!;
    // Eight metres past the end is a gap in the map, not a stream.
    expect(build([river, water("river", [[3, -280], [3, -2]])]).scenery).toEqual(alone);
    const lake = shape("water", box(0, 200, 20, 60), { class: "lake" });
    const joined = build([lake, water("canal", [[0, 40], [0, 200]])]).scenery!;
    expect(joined.water).toHaveLength(1);
    expect(within([0, 60], joined.water) && within([0, 141], joined.water) && within([15, 200], joined.water)).toBe(true);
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

  it("leaves no spikes and no walled puddles where a canal and a street meet at a sharp angle or two streets lie side by side", () => {
    const street = build([]).roads.find((r) => r.highway === "secondary")!;
    const sharp = build([water("canal", [[-120, -84], [120, 84]])]).scenery!.water;
    expect(sharp).toHaveLength(2);
    // Beside the street the canal would begin as a spike of 35 degrees. It is blunt, and wide open a little farther on.
    const kerb = street.width / 2 + SIDEWALK_WIDTH_M + 0.4;
    const tip = (kerb - 3 * Math.hypot(1, 0.7)) / 0.7;
    expect(within([tip + 0.8, kerb + 0.2], sharp)).toBe(false);
    expect(within([tip + 5, kerb + 0.2], sharp)).toBe(true);
    // Between the carriageways a piece six metres wide and a few metres long is left over.
    const beside = street.width + 2 * SIDEWALK_WIDTH_M + 5;
    const { water: open } = build([way([[-300, beside], [300, beside]], { class: "secondary" }), water("canal", northToSouth(0))]).scenery!;
    expect(within([0, beside + 40], open) && within([0, -40], open)).toBe(true);
    expect(within([0, beside / 2], open)).toBe(false);
  });

  it("reads the lines from a published map tile", () => {
    const line = (kind: string, more = {}) => ({ type: 2 as const, tags: { class: kind, ...more }, geometry: [[[10, 10], [90, 10]]] });
    const bytes = fromGeojsonVt({ waterway: { features: [line("canal"), line("stream", { brunnel: "tunnel" })] } } as never, { version: 2, extent: 4096 });
    expect(decodeTile(bytes, { z: 14, x: 4884, y: 5952 })).toMatchObject([
      { layer: "waterway", geometry: "LineString", properties: { class: "canal" } }, { layer: "waterway", geometry: "LineString", properties: { class: "stream", brunnel: "tunnel" } },
    ]);
  });

  it("draws them with the water and the ground that are there already, so they cost no draw call", () => {
    const lake = shape("water", box(0, 200, 20, 60), { class: "lake" });
    const court: MappedScenery = { kind: "ground", id: "c", surface: "court", outlines: [box(60, 60, 10, 10).map(ll)] };
    const meshes = (city: CityData): string[] => Object.entries(buildCityGeometry(city)).filter(([, g]) => g && typeof g === "object" && !Array.isArray(g)).map(([name]) => name);
    const [plain, wet] = [build([lake], [court]), build([lake, water("stream", northToSouth(-80))], [court])];
    expect(meshes(wet)).toEqual(expect.arrayContaining(["water", "flats"]));
    expect(meshes(wet).filter((name) => name !== "decks")).toEqual(meshes(plain).filter((name) => name !== "decks"));
    const corners = (city: CityData): number => buildCityGeometry(city).water!.getAttribute("position").count;
    expect(corners(wet)).toBeGreaterThan(corners(plain));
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
});

describe("the splash of a car in a stream", () => {
  const stream: Vec2[][][] = [[box(0, 0, 1.4, 50).slice(0, -1)]];
  const PLAYER = { playerId: PLAYER_ID, alive: true, health: 100, maxHealth: 100, boost: 0, airborne: 0, z: 0, heading: Math.PI / 2 };
  function open(cars = 1) {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.spyOn(console, "error").mockImplementation(() => {}); // React does not know the names of three's own elements
    const live = { current: { tick: 0, vehicles: [], missiles: [], match: { status: "running" } } as unknown as CombatSnapshot };
    render(<CombatEffects live={live} bus={{ current: { events: [] } }} fords={stream} />);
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
    // Two and a half metres before it in one frame, two and a half behind it in the next.
    expect((() => { const { frame } = open(); frame(-2.5); return frame(2.5, 50, {}, 6); })().length).toBeGreaterThan(0);
    expect((() => { const { frame } = open(); frame(-3); return frame(0, 20, { airborne: 0.4 }); })()).toHaveLength(0);
    expect((() => { const { frame } = open(); frame(-3); return frame(0, 1); })()).toHaveLength(0);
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
    const inFord = createFords([[box(0, 0, 10, 10).slice(0, -1), box(0, 0, 2, 2).slice(0, -1)]]);
    expect([inFord(5, 5), inFord(0, 0), inFord(20, 0)]).toEqual([true, false, false]);
    expect(createFords()(0, 0)).toBe(false);
  });
});
