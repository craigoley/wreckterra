/**
 * Tile city: turns decoded OpenStreetMap vector-tile features (OpenFreeMap, OpenMapTiles schema)
 * into the same `CityData` the pinned Midtown city uses, so the world, combat and render code
 * consume it unchanged.
 *
 * INVARIANT real-data-only: every building, road and park in a live city is a tile feature. Nothing
 * here generates stand-in geometry. When tiles cannot be fetched or hold no drivable roads the
 * outcome says so, and the caller offers a pinned city it names. The street graph, spawns and sidewalks are
 * derived from the real roads by `compileCity`; the scattered trees and lamps it would add are
 * dropped because no tile carries them.
 *
 * This file imports no tile decoder: `live-tiles.ts` owns pbf, and hands features in.
 */
import {
  CityCompileError,
  compileCity,
  LEVEL_HEIGHT_M,
  pointInRing,
  project,
  segmentsIntersect,
  signedArea,
  type Bounds,
  type CityData,
  type OsmNode,
  type OsmSnapshot,
  type OsmWay,
  type SnapshotReceipt,
  type TrafficSignal,
  type Vec2,
} from "./city-compiler";
import { cityCacheKey, readCachedCity, roundPoint, writeCachedCity, type CityStore, type LatLon } from "./city-cache";

export const TILE_ZOOM = 14;
/** Half the side of the square the live city covers, in metres (the city is about 700 m across). */
export const LIVE_HALF_SIZE_M = 350;
/** Beyond this latitude a 700 m square needs more than four z14 tiles, so the place is refused. */
export const MAX_LIVE_LATITUDE = 70;
export const OPENMAPTILES_ATTRIBUTION = "© OpenMapTiles © OpenStreetMap contributors";
export const OPENMAPTILES_LICENCE = "Open Database Licence (ODbL) 1.0 (map data); CC-BY 4.0 (OpenMapTiles schema)";
export const PINNED_FALLBACK = "pinned-midtown" as const;

const METRES_PER_DEGREE = 111_320;
const NO_DRIVABLE_ROADS = "The map tiles for this place hold no drivable roads, so there is nothing to play on.";

/** [longitude, latitude] in degrees. */
export type LonLat = [number, number];

export type TileLayerName = "building" | "transportation" | "park" | "landcover";
export type TileProperties = Record<string, string | number | boolean>;

/** One decoded vector-tile feature. Polygons keep their outer rings only; lines keep each part. */
export interface TileFeature {
  layer: TileLayerName;
  geometry: "LineString" | "Polygon";
  parts: LonLat[][];
  properties: TileProperties;
  /** Interior rings (courtyards) the decoder saw and dropped from `parts`. */
  holes?: number;
}

export interface TileSet {
  /** The version segment of the tile URL; part of the cache key. */
  tileVersion: string;
  /** ISO timestamp of the fetch. */
  retrievedAt: string;
  /** The tile URL template the features came from. */
  tileUrl: string;
  features: TileFeature[];
  /** Buildings from Overture Maps, tagged as in OpenStreetMap; they replace the tiles' own buildings. */
  detail?: { release: string; features: TileFeature[] };
  /** The detail was still on its way when a player had waited long enough. */
  detailLate?: true;
}

export interface TileRequest { center: LatLon; halfSizeM: number }

export interface TileCityStats {
  buildings: number;
  roads: number;
  parks: number;
  /** Buildings whose height came from the labelled default rather than the tile. */
  defaultHeights: number;
  /** Ways `compileCity` dropped for bad geometry (non-finite or self-intersecting rings). */
  rejected: number;
  /** Building parts that start above ground and stand in no building of the city, so they are not drawn. */
  elevatedPartsSkipped: number;
  holesDropped: number;
  outsideSquare: number;
  duplicates: number;
}

export type LiveCityFailureKind = "unsupported" | "retryable";

export type TileCityResult =
  | { ok: true; city: CityData; stats: TileCityStats }
  | { ok: false; kind: LiveCityFailureKind; reason: string; stats: TileCityStats };

/* ---------------------------------------------------------------- tile math */

export interface TileCoord { z: number; x: number; y: number }

export function lonLatToTile(lat: number, lon: number, z: number): { x: number; y: number } {
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const y = Math.floor(((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * n);
  return { x: Math.max(0, Math.min(n - 1, x)), y: Math.max(0, Math.min(n - 1, y)) };
}

/** Longitude and latitude of a point inside tile (z, x, y); px and py are in 0..extent. */
export function tilePointToLonLat(tile: TileCoord, px: number, py: number, extent: number): LonLat {
  const n = 2 ** tile.z;
  const lon = ((tile.x + px / extent) / n) * 360 - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (tile.y + py / extent)) / n))) * 180) / Math.PI;
  return [lon, lat];
}

/** The lat/lon box of the square around a point. */
export function squareBox(center: LatLon, halfSizeM: number): { south: number; north: number; west: number; east: number } {
  const dLat = halfSizeM / METRES_PER_DEGREE;
  const dLon = halfSizeM / (METRES_PER_DEGREE * Math.cos((center.lat * Math.PI) / 180));
  return { south: center.lat - dLat, north: center.lat + dLat, west: center.lon - dLon, east: center.lon + dLon };
}

class UnsupportedTileCoverage extends RangeError {}

export function liveCityPointProblem(point: LatLon): string | null {
  if (!Number.isFinite(point.lat) || !Number.isFinite(point.lon)) return "That place has no usable coordinates.";
  if (Math.abs(point.lat) > MAX_LIVE_LATITUDE || Math.abs(point.lon) > 180) return "That place is outside the area live tiles can cover.";
  return null;
}

/** The z14 tiles that cover the square around a point: at most four. */
export function tilesCovering(center: LatLon, halfSizeM: number = LIVE_HALF_SIZE_M, z: number = TILE_ZOOM): TileCoord[] {
  const problem = liveCityPointProblem(center);
  if (problem) throw new UnsupportedTileCoverage(problem);
  const box = squareBox(center, halfSizeM);
  const nw = lonLatToTile(box.north, box.west, z);
  const se = lonLatToTile(box.south, box.east, z);
  const tiles: TileCoord[] = [];
  for (let y = nw.y; y <= se.y; y += 1) for (let x = nw.x; x <= se.x; x += 1) tiles.push({ z, x, y });
  if (tiles.length > 4) throw new UnsupportedTileCoverage(`the square needs ${tiles.length} tiles; the limit is 4`);
  return tiles;
}

/* ---------------------------------------------------------------- hashing */

const SHA_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/** SHA-256 of a string as lowercase hex. Synchronous and pure, so the city receipt needs no async crypto. */
export function sha256Hex(text: string): string {
  const data = new TextEncoder().encode(text);
  const words = new Uint32Array((((data.length + 9 + 63) >> 6) << 4));
  for (let i = 0; i < data.length; i += 1) words[i >> 2] = words[i >> 2]! | (data[i]! << (24 - (i % 4) * 8));
  words[data.length >> 2] = words[data.length >> 2]! | (0x80 << (24 - (data.length % 4) * 8));
  words[words.length - 1] = (data.length * 8) >>> 0;
  words[words.length - 2] = Math.floor((data.length * 8) / 4294967296);
  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));
  for (let block = 0; block < words.length; block += 16) {
    for (let t = 0; t < 16; t += 1) w[t] = words[block + t]!;
    for (let t = 16; t < 64; t += 1) {
      const s0 = rotr(w[t - 15]!, 7) ^ rotr(w[t - 15]!, 18) ^ (w[t - 15]! >>> 3);
      const s1 = rotr(w[t - 2]!, 17) ^ rotr(w[t - 2]!, 19) ^ (w[t - 2]! >>> 10);
      w[t] = (w[t - 16]! + s0 + w[t - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h as [number, number, number, number, number, number, number, number];
    for (let t = 0; t < 64; t += 1) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + SHA_K[t]! + w[t]!) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    [a, b, c, d, e, f, g, hh].forEach((v, i) => { h[i] = (h[i]! + v) >>> 0; });
  }
  return h.map((v) => v.toString(16).padStart(8, "0")).join("");
}

/* ---------------------------------------------------------------- features to city */

/** OpenMapTiles transportation classes a car can drive, mapped to the highway names the compiler knows. */
const DRIVABLE_CLASSES: Record<string, string> = {
  motorway: "motorway",
  trunk: "trunk",
  primary: "primary",
  secondary: "secondary",
  tertiary: "tertiary",
  minor: "residential",
  service: "service",
};

const emptyStats = (): TileCityStats => ({
  buildings: 0, roads: 0, parks: 0, defaultHeights: 0, rejected: 0, elevatedPartsSkipped: 0, holesDropped: 0, outsideSquare: 0, duplicates: 0,
});

function numberOf(value: string | number | boolean | undefined): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** Hold a compiled city to the play square around its centre: ways may run past the edge, cars, pickups and spawns may not. */
export function limitToPlaySquare(city: CityData, halfSizeM: number = LIVE_HALF_SIZE_M): CityData {
  const bounds: Bounds = { minX: -halfSizeM, maxX: halfSizeM, minZ: -halfSizeM, maxZ: halfSizeM };
  return { ...city, bounds, spawns: city.spawns.filter((s) => s.x > bounds.minX && s.x < bounds.maxX && s.z > bounds.minZ && s.z < bounds.maxZ) };
}

/** How each other maker of building outlines asks to be named. */
const OUTLINE_CREDITS: readonly (readonly [RegExp, string])[] = [
  [/microsoft/i, "Microsoft"], [/google/i, "Google Open Buildings"], [/esri/i, "Esri Community Maps contributors"],
];

const GUESS_NEAR_M = 120;

/**
 * Add Overture's buildings and parts as tagged ways. A building without a height takes the usual height of its
 * neighbours, or that of a house when it is house-sized, and stays labelled as a guess.
 */
function addDetail(
  features: readonly TileFeature[],
  center: LatLon,
  streets: readonly Vec2[][],
  sources: Set<string>,
  stats: TileCityStats,
  add: (feature: TileFeature, part: LonLat[], tags: Record<string, string>) => number | null,
): void {
  const ways = new Map<string, number[]>();
  const known: { x: number; z: number; height: number }[] = [];
  const placed = features.map((feature) => ({
    feature,
    rings: feature.parts.map((part) => {
      const ring = part.map(([lon, lat]) => project(lat, lon, center));
      const n = ring.length || 1;
      return { part, ring, x: ring.reduce((sum, p) => sum + p[0], 0) / n, z: ring.reduce((sum, p) => sum + p[1], 0) / n };
    }),
  }));
  for (const { feature, rings } of placed) {
    const height = numberOf(feature.properties.height) ?? (numberOf(feature.properties["building:levels"]) ?? 0) * LEVEL_HEIGHT_M;
    if (feature.properties.building && height > 0) for (const { x, z } of rings) known.push({ x, z, height });
  }
  const guess = (x: number, z: number, area: number): number => {
    if (area < 260) return 6;
    const near = known.filter((k) => Math.hypot(k.x - x, k.z - z) < GUESS_NEAR_M).map((k) => k.height).sort((a, b) => a - b);
    return near.length >= 3 ? Math.min(30, Math.max(4, near[near.length >> 1]!)) : 8;
  };
  // Buildings first, so every part can name the one it belongs to.
  for (const wanted of ["building", "building:part"] as const) {
    for (const { feature, rings } of placed) {
      if (!feature.properties[wanted]) continue;
      stats.holesDropped += feature.holes ?? 0;
      const { id, host, drawnBy, ...rest } = feature.properties;
      const maker = typeof drawnBy === "string" ? drawnBy : "OpenStreetMap";
      for (const { part, ring, x, z } of rings) {
        // An outline traced by a computer from the air sometimes lies on a street. A drawn one there is a real arcade or bridge.
        if (maker !== "OpenStreetMap" && streets.some((line) => line.some((p) => pointInRing(p, ring)) || crossesRing(line, ring))) continue;
        const tags: Record<string, string> = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, String(v)]));
        if (wanted === "building" && !tags.height && !tags["building:levels"]) tags["wreckterra:guess"] = String(guess(x, z, Math.abs(signedArea(ring))));
        const owner = typeof host === "string" ? ways.get(host) : undefined;
        if (owner?.length === 1) tags["wreckterra:host"] = String(owner[0]);
        const way = add(feature, part, tags);
        if (way === null) continue;
        for (const [name, credit] of OUTLINE_CREDITS) if (name.test(maker)) sources.add(credit);
        if (wanted === "building" && typeof id === "string") ways.set(id, [...(ways.get(id) ?? []), way]);
      }
    }
  }
}

const crossesRing = (line: readonly Vec2[], ring: readonly Vec2[]): boolean =>
  line.some((a, i) => i + 1 < line.length && ring.some((c, j) => segmentsIntersect(a, line[i + 1]!, c, ring[(j + 1) % ring.length]!)));

/**
 * Convert decoded tile features into a playable city around `center`. Pure and deterministic. A city
 * with no drivable road graph, or no spawn on it, is refused with a reason instead of being padded.
 */
export function buildTileCity(tiles: TileSet, center: LatLon, options: { halfSizeM?: number } = {}): TileCityResult {
  const half = options.halfSizeM ?? LIVE_HALF_SIZE_M;
  const stats = emptyStats();
  const refuse = (reason: string, kind: LiveCityFailureKind = "unsupported"): TileCityResult => ({ ok: false, kind, reason, stats });
  if (!Number.isFinite(center.lat) || !Number.isFinite(center.lon)) return refuse("The picked place has no usable coordinates.");

  const nodes: OsmNode[] = [];
  const ways: OsmWay[] = [];
  let raisedParts = 0;
  const nodeIds = new Map<string, number>();
  const seen = new Set<string>();
  const nodeFor = ([lon, lat]: LonLat): number => {
    const key = `${lat.toFixed(8)},${lon.toFixed(8)}`;
    let id = nodeIds.get(key);
    if (id === undefined) {
      id = nodes.length + 1;
      nodeIds.set(key, id);
      nodes.push({ type: "node", id, lat, lon });
    }
    return id;
  };
  const touchesSquare = (part: LonLat[]): boolean => {
    const local = part.map(([lon, lat]) => project(lat, lon, center));
    const xs = local.map((p) => p[0]);
    const zs = local.map((p) => p[1]);
    return Math.max(...xs) >= -half && Math.min(...xs) <= half && Math.max(...zs) >= -half && Math.min(...zs) <= half;
  };
  const addWay = (feature: TileFeature, part: LonLat[], tags: Record<string, string>, closed: boolean): boolean => {
    if (part.length < (closed ? 3 : 2) || !part.every(([lon, lat]) => Number.isFinite(lon) && Number.isFinite(lat))) return false;
    // A tower's pieces can share one outline, and share it with the building, so a piece is known by its heights too.
    const piece = tags["building:part"] ? `|${tags.min_height ?? tags["building:min_level"] ?? 0}-${tags.height ?? tags["building:levels"] ?? ""}` : "";
    const signature = `${feature.layer}${piece}|${part.map(([lon, lat]) => `${lon.toFixed(7)},${lat.toFixed(7)}`).join(";")}`;
    if (seen.has(signature)) { stats.duplicates += 1; return false; }
    seen.add(signature);
    if (!touchesSquare(part)) { stats.outsideSquare += 1; return false; }
    const ring = closed && (part[0]![0] !== part[part.length - 1]![0] || part[0]![1] !== part[part.length - 1]![1]) ? [...part, part[0]!] : part;
    ways.push({ type: "way", id: ways.length + 1, nodes: ring.map(nodeFor), tags });
    return true;
  };

  const detailed = (tiles.detail?.features.length ?? 0) > 0;
  for (const feature of tiles.features) {
    if (detailed && feature.layer === "building") continue;
    stats.holesDropped += feature.holes ?? 0;
    const p = feature.properties;
    if (feature.layer === "building" && feature.geometry === "Polygon") {
      const minHeight = numberOf(p.render_min_height);
      const height = numberOf(p.render_height);
      const raised = minHeight !== null && minHeight > 0;
      const tags: Record<string, string> = raised ? { "building:part": "yes", min_height: String(minHeight) } : { building: "yes" };
      if (height !== null && height > 0) tags.height = String(height);
      if (typeof p.colour === "string") tags["building:colour"] = p.colour;
      for (const part of feature.parts) if (addWay(feature, part, tags, true) && raised) raisedParts += 1;
    } else if (feature.layer === "transportation" && feature.geometry === "LineString") {
      const highway = DRIVABLE_CLASSES[String(p.class)];
      if (!highway || p.brunnel === "tunnel") continue;
      const tags: Record<string, string> = { highway };
      const oneway = numberOf(p.oneway);
      if (oneway === 1) tags.oneway = "yes";
      if (oneway === -1) tags.oneway = "-1";
      for (const part of feature.parts) addWay(feature, part, tags, false);
    } else if ((feature.layer === "park" || (feature.layer === "landcover" && p.class === "grass")) && feature.geometry === "Polygon") {
      for (const part of feature.parts) addWay(feature, part, feature.layer === "park" ? { leisure: "park" } : { landuse: "grass" }, true);
    }
  }

  const sources = new Set<string>();
  if (detailed) {
    const streets = ways.filter((w) => w.tags?.highway).map((w) => w.nodes.map((id) => project(nodes[id - 1]!.lat, nodes[id - 1]!.lon, center)));
    addDetail(tiles.detail!.features, center, streets, sources, stats, (feature, part, tags) => (addWay(feature, part, tags, true) ? ways.length : null));
  }

  const box = squareBox(center, half);
  const receipt: SnapshotReceipt = {
    kind: "openstreetmap",
    url: tiles.tileUrl,
    retrievedAt: tiles.retrievedAt,
    sha256: sha256Hex(JSON.stringify(detailed ? [tiles.features, tiles.detail!.features] : tiles.features)),
    bbox: box,
    origin: { lat: center.lat, lon: center.lon },
    note: `OpenFreeMap vector tiles, version ${tiles.tileVersion}, z${TILE_ZOOM}${detailed ? `; buildings from Overture Maps ${tiles.detail!.release}` : ""}`,
  };
  const snapshot: OsmSnapshot = { wreckterra: receipt, elements: [...nodes, ...ways] };
  let compiled: CityData;
  try {
    compiled = compileCity(snapshot, { invalid: "skip", maxSpawns: 16 });
  } catch (error) {
    // A decoded tile can be empty after the compiler skips degenerate geometry.
    if (error instanceof CityCompileError && error.message === "snapshot has no buildings, roads or parks") {
      return refuse(NO_DRIVABLE_ROADS);
    }
    const detail = error instanceof Error ? error.message : String(error);
    return refuse(`The map tiles for this place could not be turned into a city (${detail}).`, "retryable");
  }
  stats.buildings = compiled.buildings.length;
  stats.roads = compiled.roads.length;
  stats.parks = compiled.parks.length;
  stats.defaultHeights = compiled.buildings.filter((b) => b.heightSource === "default").length;
  stats.rejected = compiled.rejected.length;
  if (!detailed) stats.elevatedPartsSkipped = raisedParts - compiled.buildings.reduce((sum, b) => sum + (b.look?.parts?.length ?? 0), 0);

  if (compiled.roads.length === 0 || compiled.graph.edges.length === 0) {
    return refuse(NO_DRIVABLE_ROADS);
  }
  const square = limitToPlaySquare(compiled, half);
  if (square.spawns.length === 0) return refuse("The roads in the map tiles for this place leave no clear spot to start a car.");

  const credits = detailed ? ["Overture Maps Foundation", ...[...sources].sort()] : [];
  const city: CityData = {
    ...square,
    // No tile carries trees, lamps or crossing signal tags, so a live city has none.
    trees: [] as Vec2[],
    lamps: [] as Vec2[],
    signals: [] as TrafficSignal[],
    source: {
      ...compiled.source,
      attribution: [OPENMAPTILES_ATTRIBUTION, ...credits].join(", "),
      licence: OPENMAPTILES_LICENCE,
      // Without credits the place counts as unfinished, and the next visit asks for its detail again.
      ...(tiles.detailLate ? {} : { credits }),
    },
  };
  return { ok: true, city, stats };
}

/* ---------------------------------------------------------------- loading */

export interface PreparedTileCity { tileVersion: string; built: TileCityResult }

type FetchTiles = (request: TileRequest) => Promise<TileSet>;

export type LiveCityDeps = {
  /** Where built cities are kept; omit for no caching. */
  cache?: CityStore;
  now?: () => number;
  /** Settles when a player starts to wait. Without it, one waits already. */
  waiting?: Promise<void>;
} & (
  /** `behind` marks a build whose result is only for the next visit. */
  | { prepare(request: TileRequest, behind?: boolean): Promise<PreparedTileCity>; fetchTiles?: FetchTiles }
  | { prepare?: undefined; fetchTiles: FetchTiles }
);

type LiveCitySuccess = { ok: true; city: CityData; from: "cache" | "network"; stats: TileCityStats | null; notes: string[] };
type LiveCityFailure = { ok: false; kind: LiveCityFailureKind; reason: string; fallback: typeof PINNED_FALLBACK; notes: string[] };

/** Injected loaders predating failure classification can still return an unclassified refusal. */
export type LiveCityOutcome = LiveCitySuccess | (Omit<LiveCityFailure, "kind"> & { kind?: LiveCityFailureKind });

const RETRY_DETAIL_MS = 24 * 60 * 60 * 1000;

/** A kept place stays as it is, unless it has no building detail and nobody has looked for a day. */
function isSettled({ source }: CityData, now: number): boolean {
  if (!source.credits) return false;
  return source.credits.length > 0 || now - Date.parse(source.retrievedAt) < RETRY_DETAIL_MS;
}

/**
 * Load a live city for a picked point: from the device cache when one exists, otherwise from freshly fetched tiles, which
 * are then cached. A settled place makes no request. A kept place that can look better is built again, but a player never
 * waits for that: they play the kept one, and the new one is there on the next visit. On any failure the outcome carries a
 * reason and offers the pinned city; it never carries generated geometry.
 */
export async function loadLiveCity(point: LatLon, deps: LiveCityDeps): Promise<LiveCitySuccess | LiveCityFailure> {
  const notes: string[] = [];
  const fail = (kind: LiveCityFailureKind, reason: string): LiveCityFailure => ({ ok: false, kind, reason, fallback: PINNED_FALLBACK, notes });
  const problem = liveCityPointProblem(point);
  if (problem) return fail("unsupported", problem);
  const center = roundPoint(point);
  const pointKey = cityCacheKey(center);

  let kept: CityData | null = null;
  if (deps.cache) {
    try {
      const hit = await readCachedCity(deps.cache, pointKey);
      if (hit && isSettled(hit.city, (deps.now ?? Date.now)())) return { ok: true, city: hit.city, from: "cache", stats: null, notes };
      kept = hit?.city ?? null;
    } catch (error) {
      notes.push(`The device cache could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const request = { center, halfSizeM: LIVE_HALF_SIZE_M };
  // When a kept place cannot be built again, it is played as it is.
  const settle = (outcome: LiveCityFailure): LiveCitySuccess | LiveCityFailure =>
    kept ? { ok: true, city: kept, from: "cache", stats: null, notes: [...notes, outcome.reason] } : outcome;
  const build = async (behind: boolean): Promise<LiveCitySuccess | LiveCityFailure> => {
    let input: PreparedTileCity | TileSet;
    try {
      input = deps.prepare ? await deps.prepare(request, behind) : await deps.fetchTiles(request);
    } catch (error) {
      if (error instanceof UnsupportedTileCoverage) return settle(fail("unsupported", error.message));
      return settle(fail("retryable", `The live map tiles could not be fetched (${error instanceof Error ? error.message : String(error)}).`));
    }
    const built = "built" in input ? input.built : buildTileCity(input, center);
    if (!built.ok) return settle(fail(built.kind, built.reason));

    if (deps.cache) {
      try {
        await writeCachedCity(deps.cache, pointKey, input.tileVersion, built.city);
      } catch (error) {
        notes.push(`The city could not be saved to the device cache: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { ok: true, city: built.city, from: "network", stats: built.stats, notes };
  };

  if (!kept) return build(false);
  const asKept: LiveCitySuccess = { ok: true, city: kept, from: "cache", stats: null, notes };
  if (deps.waiting) return Promise.race([build(false), deps.waiting.then(() => asKept)]);
  void build(true);
  return asKept;
}
