/**
 * Midtown: loads the compiled city and drives one car through it on the fixed-tick contract.
 * Nothing here imports React, the DOM or a renderer, so the city world can be driven by a test,
 * a render loop or (later) a server tick with identical results.
 */
import { VEHICLE_SPECS } from "../sim/arena";
import {
  CONTRACT_VERSION,
  MAX_STEPS_PER_ADVANCE,
  TICK_SECONDS,
  type ArenaLayout,
  type InputCommand,
  type InputResult,
  type LocalAuthority,
  type SimEvent,
  type Snapshot,
  type VehicleKind,
  type VehicleState,
} from "../sim/contracts";
import type { LatLon } from "./city-cache";
import { CITY_VERSION, closestOnSegment, pointInRing, signedArea, type CityData, type Vec2 } from "./city-compiler";
import type { CityGeometry } from "../sim/world";
import { lowWalls } from "./scenery";
import { createSpatialIndex, type SpatialIndex } from "./spatial-index";
import { loadLiveCity, type LiveCityDeps } from "./tile-city";
import { cos, exp, hypot, sin } from "../sim/exact-math";

/** The compiled city is a static file served from our own origin: production never calls Overpass. */
export const CITY_URL = `${import.meta.env.BASE_URL}maps/midtown/city.json`;

function isPair(value: unknown): value is Vec2 {
  return Array.isArray(value) && value.length === 2 && value.every((n) => typeof n === "number" && Number.isFinite(n));
}

/** Validate a parsed city file. Throws a readable error rather than letting bad data reach the sim. */
export function parseCity(raw: unknown): CityData {
  const fail = (what: string): never => { throw new Error(`The city file is not usable: ${what}.`); };
  if (typeof raw !== "object" || raw === null) return fail("it is not an object");
  const city = raw as CityData;
  if (city.version !== CITY_VERSION) fail(`version ${String(city.version)} is not supported`);
  for (const key of ["buildings", "roads", "sidewalks", "parks", "trees", "lamps", "spawns"] as const) {
    if (!Array.isArray(city[key])) fail(`"${key}" is missing`);
  }
  const bounds = city.bounds;
  if (!bounds || ![bounds.minX, bounds.maxX, bounds.minZ, bounds.maxZ].every(Number.isFinite)) fail("its bounds are not finite");
  if (!city.graph || !Array.isArray(city.graph.nodes) || !Array.isArray(city.graph.edges)) fail("its street graph is missing");
  for (const b of city.buildings) {
    if (!Array.isArray(b.footprint) || b.footprint.length < 3 || !b.footprint.every(isPair)) fail(`building ${b.id} has a bad footprint`);
    if (!Number.isFinite(b.height) || b.height <= 0) fail(`building ${b.id} has a bad height`);
  }
  for (const r of city.roads) {
    if (!Array.isArray(r.points) || r.points.length < 2 || !r.points.every(isPair) || !Number.isFinite(r.width)) fail(`road ${r.id} is malformed`);
  }
  if (!city.spawns.every((s) => Number.isFinite(s.x) && Number.isFinite(s.z) && Number.isFinite(s.heading))) fail("a spawn is not finite");
  if (!city.source || typeof city.source.attribution !== "string") fail("its source receipt is missing");
  if (city.signals !== undefined) {
    if (!Array.isArray(city.signals)) fail("signal 0 is malformed");
    for (const [i, signal] of city.signals.entries()) {
      if (!signal || ![signal.x, signal.z, signal.heading, signal.reach].every(Number.isFinite)) fail(`signal ${i} is malformed`);
    }
  }
  if (city.railways !== undefined) {
    if (!Array.isArray(city.railways)) fail("railway 0 is malformed");
    for (const [i, railway] of city.railways.entries()) {
      if (!railway || !Array.isArray(railway.points) || railway.points.length < 2 || !railway.points.every(isPair)
        || !Number.isFinite(railway.width) || !Number.isFinite(railway.clearance)
        || !Array.isArray(railway.columns) || !railway.columns.every(isPair)) fail(`railway ${i} is malformed`);
    }
  }
  if (city.streetRails !== undefined) {
    if (!Array.isArray(city.streetRails)) fail("street rail 0 is malformed");
    for (const [i, rail] of city.streetRails.entries()) {
      if (!rail || !Array.isArray(rail.points) || rail.points.length < 2 || !rail.points.every(isPair)
        || !Number.isFinite(rail.gauge) || rail.gauge <= 0 || typeof rail.cable !== "boolean") fail(`street rail ${i} is malformed`);
    }
  }
  // The collision code relies on one winding order.
  return { ...city, signals: city.signals ?? [], railways: city.railways ?? [], streetRails: city.streetRails ?? [], buildings: city.buildings.map((b) => (signedArea(b.footprint) > 0 ? b : { ...b, footprint: [...b.footprint].reverse() })) };
}

export async function loadCity(url: string = CITY_URL, fetchImpl: typeof fetch = fetch): Promise<CityData> {
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error(`The city file could not be loaded (HTTP ${response.status}).`);
  return parseCity(await response.json());
}

/** What the game plays in: a live city from map tiles, or the pinned city with the reason it stood in. */
export interface PlayableCity { city: CityData; live: boolean; reason: string | null }

export interface PlayableCityOptions {
  /** Tile fetching and caching; defaults to OpenFreeMap tiles and the IndexedDB cache. */
  live?: LiveCityDeps;
  /** Loader for the pinned city; defaults to `loadCity`. */
  pinned?: () => Promise<CityData>;
}

async function browserLiveDeps(): Promise<LiveCityDeps> {
  // Loaded on demand so the tile decoder stays out of the pinned-city path.
  const [{ fetchTileFeatures }, { createIndexedDbStore }] = await Promise.all([import("./live-tiles"), import("./city-cache")]);
  return { fetchTiles: (request) => fetchTileFeatures(request), cache: createIndexedDbStore() };
}

/**
 * Load a city for a picked place beside the pinned loader: a live city built from map tiles when
 * they can be had, otherwise the pinned Midtown city together with why. No geometry is invented.
 */
export async function loadPlayableCity(point: LatLon, options: PlayableCityOptions = {}): Promise<PlayableCity> {
  let reason: string;
  try {
    const outcome = await loadLiveCity(point, options.live ?? (await browserLiveDeps()));
    if (outcome.ok) return { city: outcome.city, live: true, reason: null };
    reason = `${outcome.reason} The pinned Midtown city is offered instead.`;
  } catch (error) {
    reason = `Live map tiles are not available (${error instanceof Error ? error.message : String(error)}). The pinned Midtown city is offered instead.`;
  }
  return { city: await (options.pinned ?? (() => loadCity()))(), live: false, reason };
}

/* ---------------------------------------------------------------- collision */

export interface Contact { nx: number; nz: number; depth: number }

/** The squared distance from a point to the segment a-b. */
function squaredToSegment(x: number, z: number, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const length2 = dx * dx + dz * dz;
  const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / length2));
  const px = x - (a[0] + dx * t);
  const pz = z - (a[1] + dz * t);
  return px * px + pz * pz;
}

/**
 * Where a circle overlaps a building footprint: the unit normal pointing out of the building and
 * how far to move along it to clear the wall, or null when they do not touch. The ring must have a
 * positive shoelace area (the compiler and `parseCity` guarantee it). Works for concave footprints.
 */
export function circleVsFootprint(x: number, z: number, radius: number, ring: readonly Vec2[]): Contact | null {
  // Every car asks this of every building beside it on every tick, so edges are compared by squared distance first.
  let bestSquared = Infinity;
  let bestEdge = 0;
  for (let i = 0; i < ring.length; i += 1) {
    const d = squaredToSegment(x, z, ring[i]!, ring[(i + 1) % ring.length]!);
    if (d < bestSquared) { bestSquared = d; bestEdge = i; }
  }
  const p: Vec2 = [x, z];
  const inside = pointInRing(p, ring);
  // Clearly out of reach. A car right at the edge is measured exactly below.
  if (!inside && bestSquared > radius * radius * 1.001) return null;
  const bestPoint = closestOnSegment(p, ring[bestEdge]!, ring[(bestEdge + 1) % ring.length]!);
  const best = hypot(x - bestPoint[0], z - bestPoint[1]);
  if (!inside && best >= radius) return null;
  if (inside || best < 1e-9) {
    const a = ring[bestEdge]!;
    const b = ring[(bestEdge + 1) % ring.length]!;
    const len = hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return { nx: (b[1] - a[1]) / len, nz: -(b[0] - a[0]) / len, depth: (inside ? best : 0) + radius };
  }
  return { nx: (x - bestPoint[0]) / best, nz: (z - bestPoint[1]) / best, depth: radius - best };
}

/* ---------------------------------------------------------------- the indexed city */

/** Cell edge of the collision grids, metres: a block or two, so a query touches a few buildings. */
const INDEX_CELL_M = 16;
/** Cell edge of the map of free room around each spot, and the farthest that it looks for a wall, metres. */
const ROOM_CELL_M = 2;
const ROOM_FAR_M = 16;
/** This many of those cells along each side of a block that is set up at once. */
const ROOM_BLOCK = 32;
/** A straight line that is still not clear after this many strides from wall to wall is tested wall by wall. */
const ROOM_STRIDES = 6;
/** A street counts as carriageway this far past its half width (generous at the kerb). */
const KERB_M = 0.4;

/** Distance along a unit ray to one polygon edge, or Infinity when the ray misses it. */
function rayEdge(ox: number, oz: number, dx: number, dz: number, a: Vec2, b: Vec2): number {
  const ex = b[0] - a[0];
  const ez = b[1] - a[1];
  const denominator = dx * ez - dz * ex;
  if (Math.abs(denominator) < 1e-12) return Infinity;
  const ax = a[0] - ox;
  const az = a[1] - oz;
  const t = (ax * ez - az * ex) / denominator;
  const u = (ax * dz - az * dx) / denominator;
  return t >= 0 && u >= 0 && u <= 1 ? t : Infinity;
}

/** The city geometry plus a ray test that gives up past a distance, which is all a sight line needs. */
export interface IndexedGeometry extends CityGeometry {
  /** Like `rayCover`, but anything farther than `limit` along the ray is ignored (Infinity when none is nearer). */
  rayCoverWithin(ox: number, oz: number, dx: number, dz: number, limit: number): number;
  /** True when a car can drive the straight line: no building, and no water or statue either. */
  wayClear(ax: number, az: number, bx: number, bz: number): boolean;
  /** True on open water and on a statue's base, which shots pass over and cars cannot enter. */
  inLowWall(x: number, z: number): boolean;
}

interface Footprint { ring: readonly Vec2[]; minX: number; maxX: number; minZ: number; maxZ: number }
/** How far inside a bank a shoved car is still found and pushed back out. */
const BANK_REACH_M = 4;

/** Water and statues: they stop cars and let shots pass. Filed by edge, because a river's outline is long. */
function createLowWalls(city: CityData): Pick<IndexedGeometry, "wayClear" | "inLowWall"> & { contacts(x: number, z: number, radius: number): Contact[]; distance(x: number, z: number, cap: number): number } | null {
  const { minX, maxX, minZ, maxZ } = city.bounds;
  const areas = lowWalls(city.scenery).map((rings) => {
    const xs = rings[0]!.map((p) => p[0]);
    const zs = rings[0]!.map((p) => p[1]);
    return { rings, minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs) };
  }).filter((a) => a.minX <= maxX && a.maxX >= minX && a.minZ <= maxZ && a.maxZ >= minZ);
  if (areas.length === 0) return null;
  const edges = areas.flatMap((area, of) => area.rings.flatMap((ring) => ring.map((a, i) => ({ a, b: ring[(i + 1) % ring.length]!, of }))));
  const grid = createSpatialIndex(city.bounds, INDEX_CELL_M, edges.length);
  edges.forEach(({ a, b }, i) => {
    const box = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])] as const;
    if (box[0] <= maxX && box[2] >= minX && box[1] <= maxZ && box[3] >= minZ) grid.insert(i, ...box);
  });
  const inside = (of: number, x: number, z: number): boolean => {
    const area = areas[of]!;
    return x >= area.minX && x <= area.maxX && z >= area.minZ && z <= area.maxZ
      && pointInRing([x, z], area.rings[0]!) && !area.rings.slice(1).some((hole) => pointInRing([x, z], hole));
  };
  const inLowWall = (x: number, z: number): boolean => areas.some((_, of) => inside(of, x, z));
  return {
    inLowWall,
    wayClear(ax, az, bx, bz) {
      const length = hypot(bx - ax, bz - az);
      if (length < 1e-6) return true;
      const [dx, dz] = [(bx - ax) / length, (bz - az) / length];
      let nearest = Infinity;
      grid.ray(ax, az, dx, dz, length, (id) => { nearest = Math.min(nearest, rayEdge(ax, az, dx, dz, edges[id]!.a, edges[id]!.b)); return nearest; });
      return nearest >= length;
    },
    contacts(x, z, radius) {
      const nearest = new Map<number, { edge: (typeof edges)[number]; at: Vec2; distance: number }>();
      const reach = radius + BANK_REACH_M;
      for (const id of grid.collect(x - reach, z - reach, x + reach, z + reach)) {
        const edge = edges[id]!;
        const at = closestOnSegment([x, z], edge.a, edge.b);
        const distance = hypot(x - at[0], z - at[1]);
        const best = nearest.get(edge.of);
        if (distance < reach && (!best || distance < best.distance)) nearest.set(edge.of, { edge, at, distance });
      }
      const out: Contact[] = [];
      for (const [of, { edge: { a, b }, at, distance }] of nearest) {
        const within = inside(of, x, z);
        if (!within && distance >= radius) continue;
        if (within || distance < 1e-9) {
          const len = hypot(b[0] - a[0], b[1] - a[1]) || 1;
          out.push({ nx: (b[1] - a[1]) / len, nz: -(b[0] - a[0]) / len, depth: (within ? distance : 0) + radius });
        } else out.push({ nx: (x - at[0]) / distance, nz: (z - at[1]) / distance, depth: radius - distance });
      }
      return out;
    },
    distance(x, z, cap) {
      if (inLowWall(x, z)) return 0;
      let best = cap;
      grid.query(x - cap, z - cap, x + cap, z + cap, (id) => {
        const at = closestOnSegment([x, z], edges[id]!.a, edges[id]!.b);
        best = Math.min(best, hypot(x - at[0], z - at[1]));
      });
      return best;
    },
  };
}

interface RoadSegment { a: Vec2; b: Vec2; half: number }

/**
 * A city's buildings and street segments filed in uniform grids, built once per city. Car collision,
 * the on-road test, line of sight and bot steering query only the cells they touch, and answer
 * exactly what a scan of every building and segment would (contacts come back in building order).
 */
export function createIndexedGeometry(city: CityData): IndexedGeometry {
  const footprints: Footprint[] = city.buildings.map((b) => {
    const xs = b.footprint.map((p) => p[0]);
    const zs = b.footprint.map((p) => p[1]);
    return { ring: b.footprint, minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs) };
  });
  const segments: RoadSegment[] = city.roads.flatMap((r) => r.points.slice(1).map((p, i) => ({ a: r.points[i]!, b: p, half: r.width / 2 + KERB_M })));
  const bounds = {
    minX: Math.min(city.bounds.minX, ...footprints.map((f) => f.minX), ...segments.map((s) => Math.min(s.a[0], s.b[0]) - s.half)),
    maxX: Math.max(city.bounds.maxX, ...footprints.map((f) => f.maxX), ...segments.map((s) => Math.max(s.a[0], s.b[0]) + s.half)),
    minZ: Math.min(city.bounds.minZ, ...footprints.map((f) => f.minZ), ...segments.map((s) => Math.min(s.a[1], s.b[1]) - s.half)),
    maxZ: Math.max(city.bounds.maxZ, ...footprints.map((f) => f.maxZ), ...segments.map((s) => Math.max(s.a[1], s.b[1]) + s.half)),
  };
  const buildingGrid: SpatialIndex = createSpatialIndex(bounds, INDEX_CELL_M, footprints.length);
  footprints.forEach((f, i) => buildingGrid.insert(i, f.minX, f.minZ, f.maxX, f.maxZ));
  const roadGrid: SpatialIndex = createSpatialIndex(bounds, INDEX_CELL_M, segments.length);
  segments.forEach((s, i) => roadGrid.insert(i, Math.min(s.a[0], s.b[0]) - s.half, Math.min(s.a[1], s.b[1]) - s.half, Math.max(s.a[0], s.b[0]) + s.half, Math.max(s.a[1], s.b[1]) + s.half));

  const near = (f: Footprint, x: number, z: number, margin: number): boolean => x >= f.minX - margin && x <= f.maxX + margin && z >= f.minZ - margin && z <= f.maxZ + margin;
  const segmentDistance = (s: RoadSegment, x: number, z: number): number => {
    const c = closestOnSegment([x, z], s.a, s.b);
    return hypot(x - c[0], z - c[1]);
  };

  /** Does the ray touch the footprint's bounding box within `limit` metres? */
  const rayHitsBox = (f: Footprint, ox: number, oz: number, dx: number, dz: number, limit: number): boolean => {
    let enter = 0;
    let leave = limit;
    if (Math.abs(dx) < 1e-12) {
      if (ox < f.minX || ox > f.maxX) return false;
    } else {
      const t1 = (f.minX - ox) / dx;
      const t2 = (f.maxX - ox) / dx;
      enter = Math.max(enter, Math.min(t1, t2));
      leave = Math.min(leave, Math.max(t1, t2));
      if (enter > leave) return false;
    }
    if (Math.abs(dz) < 1e-12) return oz >= f.minZ && oz <= f.maxZ;
    const t1 = (f.minZ - oz) / dz;
    const t2 = (f.maxZ - oz) / dz;
    return Math.max(enter, Math.min(t1, t2)) <= Math.min(leave, Math.max(t1, t2));
  };

  /** The nearest wall along a ray, ignoring anything past `limit` (so a short sight line stops early). */
  const coverWithin = (ox: number, oz: number, dx: number, dz: number, limit: number): number => {
    let nearest = Infinity;
    let inside = false;
    buildingGrid.ray(ox, oz, dx, dz, limit, (id) => {
      const f = footprints[id]!;
      if (inside || !rayHitsBox(f, ox, oz, dx, dz, nearest)) return nearest;
      if (near(f, ox, oz, 0) && pointInRing([ox, oz], f.ring)) {
        inside = true;
        return 0;
      }
      for (let i = 0; i < f.ring.length; i += 1) nearest = Math.min(nearest, rayEdge(ox, oz, dx, dz, f.ring[i]!, f.ring[(i + 1) % f.ring.length]!));
      return nearest;
    });
    return inside ? 0 : nearest > limit ? Infinity : nearest;
  };
  const rayCover = (ox: number, oz: number, dx: number, dz: number): number => coverWithin(ox, oz, dx, dz, Infinity);
  const clear = (ax: number, az: number, bx: number, bz: number): boolean => {
    const length = hypot(bx - ax, bz - az);
    if (length < 1e-6) return true;
    const [dx, dz] = [(bx - ax) / length, (bz - az) / length];
    let blocked = false;
    buildingGrid.ray(ax, az, dx, dz, length, (id) => {
      const f = footprints[id]!;
      if (blocked || !rayHitsBox(f, ax, az, dx, dz, length)) return blocked ? 0 : length;
      blocked = near(f, ax, az, 0) && pointInRing([ax, az], f.ring);
      for (let i = 0; i < f.ring.length && !blocked; i += 1) blocked = rayEdge(ax, az, dx, dz, f.ring[i]!, f.ring[(i + 1) % f.ring.length]!) < length;
      // The first wall in the way settles it.
      return blocked ? 0 : length;
    });
    return !blocked;
  };
  const low = createLowWalls(city);
  const wallDistance = (x: number, z: number, cap: number, buildingsOnly?: boolean): number => {
    let bestSquared = cap * cap;
    let edge: { a: Vec2; b: Vec2 } | null = null;
    let inside = false;
    buildingGrid.query(x - cap, z - cap, x + cap, z + cap, (id) => {
      const f = footprints[id]!;
      if (inside || !near(f, x, z, cap)) return;
      if (pointInRing([x, z], f.ring)) {
        inside = true;
        return;
      }
      for (let i = 0; i < f.ring.length; i += 1) {
        const a = f.ring[i]!;
        const b = f.ring[(i + 1) % f.ring.length]!;
        const d = squaredToSegment(x, z, a, b);
        if (d < bestSquared) { bestSquared = d; edge = { a, b }; }
      }
    });
    if (inside) return 0;
    const at = edge && closestOnSegment([x, z], (edge as { a: Vec2; b: Vec2 }).a, (edge as { a: Vec2; b: Vec2 }).b);
    const best = at ? hypot(x - at[0], z - at[1]) : cap;
    return low && !buildingsOnly ? low.distance(x, z, best) : best;
  };

  // Cars ask about walls many times a tick and are nearly always well clear of them. So each small cell remembers how
  // far any spot in it is from a wall at the least, worked out when a car first gets there. It only ever saves a test
  // whose answer it proves; whenever a wall may be near, the exact test below decides.
  // The cells are kept in blocks, because a district can be kilometres wide and a match sees a few streets of it.
  const blockCols = Math.floor((bounds.maxX - bounds.minX) / (ROOM_CELL_M * ROOM_BLOCK)) + 1;
  const blocks = new Array<Float32Array | undefined>(blockCols * (Math.floor((bounds.maxZ - bounds.minZ) / (ROOM_CELL_M * ROOM_BLOCK)) + 1));
  const roomAt = (x: number, z: number): number => {
    if (!(x >= bounds.minX && x <= bounds.maxX && z >= bounds.minZ && z <= bounds.maxZ)) return 0;
    const c = Math.floor((x - bounds.minX) / ROOM_CELL_M);
    const r = Math.floor((z - bounds.minZ) / ROOM_CELL_M);
    const block = Math.floor(r / ROOM_BLOCK) * blockCols + Math.floor(c / ROOM_BLOCK);
    const rooms = (blocks[block] ??= new Float32Array(ROOM_BLOCK * ROOM_BLOCK).fill(-1));
    const at = (r % ROOM_BLOCK) * ROOM_BLOCK + (c % ROOM_BLOCK);
    const known = rooms[at]!;
    if (known >= 0) return known;
    const [mx, mz] = [bounds.minX + (c + 0.5) * ROOM_CELL_M, bounds.minZ + (r + 0.5) * ROOM_CELL_M];
    // A shore that lies wholly outside the district is not filed, so no room is promised past the district's edge.
    const edge = low ? Math.min(mx - city.bounds.minX, city.bounds.maxX - mx, mz - city.bounds.minZ, city.bounds.maxZ - mz) : Infinity;
    const middle = edge <= 0 ? 0 : Math.min(edge, wallDistance(mx, mz, ROOM_FAR_M));
    // Half a cell's diagonal is 1.42 m, and the rest covers rounding.
    return (rooms[at] = Math.max(0, middle - ROOM_CELL_M * 0.71 - 0.01));
  };
  /** True when free room alone proves the straight line clear of every wall. False says nothing. */
  const surelyClear = (ax: number, az: number, bx: number, bz: number): boolean => {
    const length = hypot(bx - ax, bz - az);
    let gone = 0;
    for (let stride = 0; stride < ROOM_STRIDES; stride += 1) {
      const room = roomAt(ax + ((bx - ax) * gone) / length, az + ((bz - az) * gone) / length);
      if (room < 0.5) return false;
      gone += room - 0.01;
      if (gone > length) return true;
    }
    return false;
  };

  return {
    rayCover,
    rayCoverWithin: coverWithin,
    clear: (ax, az, bx, bz) => surelyClear(ax, az, bx, bz) || clear(ax, az, bx, bz),
    wayClear: (ax, az, bx, bz) => surelyClear(ax, az, bx, bz) || (clear(ax, az, bx, bz) && (!low || low.wayClear(ax, az, bx, bz))),
    inLowWall: (x, z) => low !== null && low.inLowWall(x, z),
    solidAt(x, z) {
      let solid = false;
      buildingGrid.query(x, z, x, z, (id) => {
        const f = footprints[id]!;
        if (!solid && near(f, x, z, 0) && pointInRing([x, z], f.ring)) solid = true;
      });
      return solid;
    },
    contacts(x, z, radius) {
      if (roomAt(x, z) > radius) return [];
      const out: Contact[] = [];
      for (const id of buildingGrid.collect(x - radius, z - radius, x + radius, z + radius)) {
        const f = footprints[id]!;
        if (!near(f, x, z, radius)) continue;
        const contact = circleVsFootprint(x, z, radius, f.ring);
        if (contact) out.push(contact);
      }
      return low ? [...out, ...low.contacts(x, z, radius)] : out;
    },
    wallDistance: (x, z, cap, buildingsOnly) => (roomAt(x, z) > cap ? cap : wallDistance(x, z, cap, buildingsOnly)),
    onRoad(x, z) {
      let on = false;
      roadGrid.query(x, z, x, z, (id) => {
        if (on) return;
        const s = segments[id]!;
        on = squaredToSegment(x, z, s.a, s.b) <= s.half * s.half;
      });
      return on;
    },
    roadDistance(x, z) {
      const found = roadGrid.nearest(x, z, (id) => segmentDistance(segments[id]!, x, z));
      return found ? found.distance : Infinity;
    },
  };
}

/* ---------------------------------------------------------------- the city world */

export interface CityVehicleState extends VehicleState {
  kind: VehicleKind;
  /** Sideways speed in m/s; non-zero while the car slides. */
  lateral: number;
  /** True while the car is on a sidewalk or in the park rather than on a road. */
  offRoad: boolean;
}

export interface CitySnapshot extends Snapshot {
  vehicles: readonly CityVehicleState[];
}

export interface CityAuthority extends LocalAuthority {
  readonly city: CityData;
  snapshot(): CitySnapshot;
  /** Put the car back on a road spawn and stop it. */
  reset(spawnIndex?: number): void;
}

export interface CityWorldOptions {
  seed: number;
  vehicle?: VehicleKind;
  playerId?: string;
  spawnIndex?: number;
}

/** Arcade tuning: the arena speeds scaled up so a block takes seconds, not a minute. */
export const CITY_SPEED_SCALE = 1.6;
export const CITY_ACCEL_SCALE = 1.5;
const BRAKE_DECELERATION = 38;
const DRAG = 0.35;
/**
 * Off the road a car keeps this share of its top speed. The extra drag must stay small enough for every engine to reach
 * that: at 1.6 it held every car to a third of its road speed, whatever the share said.
 */
export const OFFROAD_SPEED_KEPT = 0.9;
export const OFFROAD_DRAG = 0.15;
const GRIP_RATE = 7;
const DRIFT_GRIP_RATE = 1.4;
const HIT_RADIUS = 1.05;
const HIT_OFFSET = 1.15;
const IMPACT_MIN_SPEED = 3;
const RESTITUTION = 0.25;
const CONTACT_FRICTION = 0.92;

interface Box { minX: number; maxX: number; minZ: number; maxZ: number }

function isFiniteIn(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function validate(raw: unknown, playerId: string): { ok: true; input: InputCommand } | { ok: false; result: InputResult } {
  const reject = (reason: "bad-shape" | "bad-version" | "out-of-range" | "unknown-player") => ({ ok: false as const, result: { accepted: false as const, reason } });
  if (typeof raw !== "object" || raw === null) return reject("bad-shape");
  const c = raw as Record<string, unknown>;
  if (c.v !== CONTRACT_VERSION) return reject(c.v === undefined ? "bad-shape" : "bad-version");
  if (typeof c.playerId !== "string" || typeof c.brake !== "boolean" || typeof c.tick !== "number") return reject("bad-shape");
  if (c.playerId !== playerId) return reject("unknown-player");
  if (!isFiniteIn(c.steer, -1, 1) || !isFiniteIn(c.throttle, -1, 1) || !Number.isInteger(c.tick) || c.tick < 0) return reject("out-of-range");
  return { ok: true, input: { v: CONTRACT_VERSION, tick: c.tick, playerId, steer: c.steer, throttle: c.throttle, brake: c.brake } };
}

/** The car's two collision circles (front and rear), so the nose and tail cannot clip a wall. */
export function hitCircles(x: number, z: number, heading: number): [Vec2, Vec2] {
  const fx = sin(heading) * HIT_OFFSET;
  const fz = cos(heading) * HIT_OFFSET;
  return [[x + fx, z + fz], [x - fx, z - fz]];
}
export const CAR_HIT_RADIUS = HIT_RADIUS;

/** Create the local-authority city world: one car, fixed ticks, footprint collision. */
export function createCityWorld(city: CityData, options: CityWorldOptions): CityAuthority {
  const playerId = options.playerId ?? "player-1";
  const kind: VehicleKind = options.vehicle ?? "switchback";
  const spec = VEHICLE_SPECS[kind];
  const maxSpeed = spec.maxSpeed * CITY_SPEED_SCALE;
  const acceleration = spec.acceleration * CITY_ACCEL_SCALE;
  const { bounds } = city;

  const geometry = createIndexedGeometry(city);
  const boxes: Box[] = city.buildings.map((b) => {
    const xs = b.footprint.map((p) => p[0]);
    const zs = b.footprint.map((p) => p[1]);
    return { minX: Math.min(...xs) - HIT_RADIUS, maxX: Math.max(...xs) + HIT_RADIUS, minZ: Math.min(...zs) - HIT_RADIUS, maxZ: Math.max(...zs) + HIT_RADIUS };
  });

  const layout: ArenaLayout = {
    halfExtent: Math.max(Math.abs(bounds.minX), Math.abs(bounds.maxX), Math.abs(bounds.minZ), Math.abs(bounds.maxZ)),
    obstacles: city.buildings.map((b, i) => {
      const box = boxes[i]!;
      return { x: (box.minX + box.maxX) / 2, z: (box.minZ + box.maxZ) / 2, halfX: (box.maxX - box.minX) / 2 - HIT_RADIUS, halfZ: (box.maxZ - box.minZ) / 2 - HIT_RADIUS };
    }),
  };

  let x = 0;
  let z = 0;
  let heading = 0;
  let vx = 0;
  let vz = 0;
  let forward = 0;
  let lateral = 0;
  let offRoad = false;
  let input: InputCommand = { v: CONTRACT_VERSION, tick: 0, playerId, steer: 0, throttle: 0, brake: false };
  let tick = 0;
  let accumulator = 0;
  let impactedLastTick = false;
  let disposed = false;
  let events: SimEvent[] = [];

  function place(spawnIndex: number): void {
    const spawn = city.spawns[spawnIndex] ?? city.spawns[0] ?? { x: 0, z: 0, heading: 0 };
    x = spawn.x; z = spawn.z; heading = spawn.heading;
    vx = 0; vz = 0; forward = 0; lateral = 0; offRoad = false;
    impactedLastTick = false;
    input = { ...input, steer: 0, throttle: 0, brake: false };
    events.push({ v: CONTRACT_VERSION, tick, kind: "spawned", playerId });
  }
  place(options.spawnIndex ?? 0);

  function step(): void {
    tick += 1;
    const dt = TICK_SECONDS;
    const fx = sin(heading);
    const fz = cos(heading);
    const rx = fz;
    const rz = -fx;
    forward = vx * fx + vz * fz;
    lateral = vx * rx + vz * rz;

    forward += input.throttle * acceleration * dt;
    if (input.brake) {
      const slowed = BRAKE_DECELERATION * dt;
      forward = Math.abs(forward) <= slowed ? 0 : forward - Math.sign(forward) * slowed;
    }
    forward -= forward * (DRAG + (offRoad ? OFFROAD_DRAG : 0)) * dt;
    const cap = maxSpeed * (offRoad ? OFFROAD_SPEED_KEPT : 1);
    forward = Math.max(-maxSpeed * 0.4, Math.min(cap, forward));

    // Steering turns the nose; the velocity then lags it, which is the slide. The handbrake loosens grip.
    const authority = Math.max(-1, Math.min(1, forward / (maxSpeed * 0.25)));
    heading -= input.steer * spec.turnRate * authority * dt;
    lateral *= exp(-(input.brake ? DRIFT_GRIP_RATE : GRIP_RATE) * dt);

    const nfx = sin(heading);
    const nfz = cos(heading);
    vx = nfx * forward + nfz * lateral;
    vz = nfz * forward - nfx * lateral;
    x += vx * dt;
    z += vz * dt;

    let hit = false;
    let impactSpeed = 0;
    for (let pass = 0; pass < 3; pass += 1) {
      let moved = false;
      for (const [cx, cz] of hitCircles(x, z, heading)) {
        for (const contact of geometry.contacts(cx, cz, HIT_RADIUS)) {
          x += contact.nx * contact.depth;
          z += contact.nz * contact.depth;
          const vn = vx * contact.nx + vz * contact.nz;
          if (vn < 0) {
            vx -= (1 + RESTITUTION) * vn * contact.nx;
            vz -= (1 + RESTITUTION) * vn * contact.nz;
            impactSpeed = Math.max(impactSpeed, -vn);
          }
          vx *= CONTACT_FRICTION; vz *= CONTACT_FRICTION;
          moved = true; hit = true;
        }
      }
      if (!moved) break;
    }

    // The district edge is a wall too.
    const m = HIT_OFFSET + HIT_RADIUS;
    if (x < bounds.minX + m) { x = bounds.minX + m; vx = Math.max(0, vx); hit = true; }
    if (x > bounds.maxX - m) { x = bounds.maxX - m; vx = Math.min(0, vx); hit = true; }
    if (z < bounds.minZ + m) { z = bounds.minZ + m; vz = Math.max(0, vz); hit = true; }
    if (z > bounds.maxZ - m) { z = bounds.maxZ - m; vz = Math.min(0, vz); hit = true; }

    if (hit && !impactedLastTick && impactSpeed >= IMPACT_MIN_SPEED) {
      events.push({ v: CONTRACT_VERSION, tick, kind: "impact", playerId, speed: impactSpeed });
    }
    impactedLastTick = hit;
    const ufx = sin(heading);
    const ufz = cos(heading);
    forward = vx * ufx + vz * ufz;
    lateral = vx * ufz - vz * ufx;
    offRoad = !geometry.onRoad(x, z);
  }

  const state = (): CityVehicleState => ({ playerId, x, z, heading, speed: forward, kind, lateral, offRoad });

  return {
    city,
    layout,
    submitInput(raw) {
      const checked = validate(raw, playerId);
      if (!checked.ok) return checked.result;
      input = checked.input;
      return { accepted: true };
    },
    advance(elapsedSeconds) {
      if (disposed || !Number.isFinite(elapsedSeconds) || elapsedSeconds <= 0) return 0;
      accumulator += elapsedSeconds;
      let steps = Math.floor(accumulator / TICK_SECONDS + 1e-9);
      if (steps > MAX_STEPS_PER_ADVANCE) {
        // A stall (hidden tab, long frame) must not replay as a burst: drop the backlog.
        steps = MAX_STEPS_PER_ADVANCE;
        accumulator = 0;
      } else accumulator = Math.max(0, accumulator - steps * TICK_SECONDS);
      for (let i = 0; i < steps; i += 1) step();
      return steps;
    },
    snapshot(): CitySnapshot {
      return { v: CONTRACT_VERSION, tick, seed: options.seed, vehicles: [state()] };
    },
    drainEvents() {
      const drained = events;
      events = [];
      return drained;
    },
    reset(spawnIndex = 0) {
      place(spawnIndex);
    },
    dispose() {
      disposed = true;
    },
  };
}
