/** Turns decoded map features into a playable city. Pure and deterministic; see `tile-city.ts` for what a live city promises. */
import {
  CityCompileError,
  compileCity,
  LEVEL_HEIGHT_M,
  pointInRing,
  project,
  segmentsIntersect,
  signedArea,
  type Building,
  type CityData,
  type OsmNode,
  type OsmSnapshot,
  type OsmWay,
  type SnapshotReceipt,
  type Vec2,
} from "./city-compiler";
import type { LatLon } from "./city-cache";
import { joinAcrossTiles } from "./join-tiles";
import { openArchways } from "./archways";
import { joinStreets } from "./join-streets";
import { mainStreets } from "./main-streets";
import { buildScenery, type WaterLine } from "./scenery-builder";
import {
  LIVE_HALF_SIZE_M, limitToPlaySquare, OPENMAPTILES_ATTRIBUTION, OPENMAPTILES_LICENCE, squareBox, TILE_ZOOM,
  type LiveCityFailureKind, type LonLat, type TileCityResult, type TileCityStats, type TileFeature, type TileLayerName, type TileSet,
} from "./tile-city";
import { hypot } from "../sim/exact-math";

const NO_DRIVABLE_ROADS = "The map tiles for this place hold no drivable roads, so there is nothing to play on.";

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

const MAX_STARTS = 16;
/** With fewer starts than this on the main streets, a match also uses the others. */
const MIN_STARTS = 5;

/** Start every car on streets that lead to each other. */
function startOnMainStreets(city: CityData): CityData {
  const main = mainStreets(city);
  const { nodes, edges } = city.graph;
  const joined = city.spawns.filter((s) => edges.some((e) => {
    const [a, b] = [nodes[e.from]!, nodes[e.to]!];
    return main.has(e.from) && main.has(e.to) && hypot((a.x + b.x) / 2 - s.x, (a.z + b.z) / 2 - s.z) < 0.1;
  }));
  return { ...city, spawns: (joined.length >= MIN_STARTS ? joined : city.spawns).slice(0, MAX_STARTS) };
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
  half: number,
  add: (feature: TileFeature, part: LonLat[], tags: Record<string, string>) => number | null,
): void {
  const ways = new Map<string, number[]>();
  const known: { x: number; z: number; height: number }[] = [];
  // Four tiles of a big city hold twenty thousand outlines, and the square a few hundred. The rest is dropped before any work.
  const nearby = ({ parts }: TileFeature): boolean => parts.some((part) => reaches(part, center, half + GUESS_NEAR_M));
  const placed = joinAcrossTiles(features.filter(nearby)).map((feature) => ({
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
    const near = known.filter((k) => hypot(k.x - x, k.z - z) < GUESS_NEAR_M).map((k) => k.height).sort((a, b) => a - b);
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
        if (!reaches(part, center, half)) { stats.outsideSquare += 1; continue; }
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

/** The map's kinds of water that it draws as a line. A drain is a ditch in all but name. */
const WATER_LINES: Record<string, WaterLine> = { canal: "canal", river: "river", stream: "stream", ditch: "ditch", drain: "ditch" };
/** A railway, a path or a pier that crosses water, with the width its deck gets. */
const CROSSING_WIDTHS: Record<string, number> = { path: 5, rail: 6, transit: 6, pier: 4 };

function addScenery(square: CityData, tiles: TileSet, center: LatLon, half: number): CityData {
  const city = { ...square, buildings: openArchways(square.buildings, square.roads) };
  const of = (layer: TileLayerName) => tiles.features.filter((f) => f.layer === layer);
  const ways = of("transportation");
  const { scenery, trees, lamps, bridgeTowers } = buildScenery({
    center,
    half,
    water: of("water").filter((f) => f.properties.brunnel !== "tunnel" && !f.properties.intermittent).flatMap((f) => f.parts.map((part, i) => [part, ...(f.islands?.[i] ?? [])])),
    waterLines: of("waterway").filter((f) => f.properties.brunnel !== "tunnel" && !f.properties.intermittent)
      .flatMap((f) => { const kind = WATER_LINES[String(f.properties.class)]; return kind ? f.parts.map((line) => ({ line, kind })) : []; }),
    crossings: ways.filter((f) => f.geometry === "LineString" && (f.properties.brunnel === "bridge" || f.properties.class === "pier"))
      .flatMap((f) => { const width = CROSSING_WIDTHS[String(f.properties.class)]; return width ? f.parts.map((line) => ({ line, width })) : []; }),
    bridgeAreas: ways.filter((f) => f.geometry === "Polygon").flatMap((f) => f.parts),
    woods: of("landcover").filter((f) => f.properties.class === "wood").flatMap((f) => f.parts),
    roads: city.roads,
    buildings: city.buildings,
    mapped: tiles.scenery?.features ?? null,
  });
  const marks = of("poi").flatMap((f) => f.parts.map((part) => project(part[0]![1], part[0]![0], center)));
  return { ...city, scenery, trees, lamps, buildings: markMonuments(city.buildings, marks, bridgeTowers) };
}

/** The building a monument's label lies on is that monument, unless the map says what else it is. A bridge's tower is one too. */
function markMonuments(buildings: Building[], marks: readonly Vec2[], bridgeTowers: ReadonlySet<number>): Building[] {
  return buildings.map((b) => {
    if (b.look?.use && b.look.use !== "civic") return b;
    return bridgeTowers.has(b.id) || marks.some((p) => pointInRing(p, b.footprint)) ? { ...b, look: { ...b.look, use: "monument" as const } } : b;
  });
}

/** Whether the box around a line or an outline reaches into the square that ends `half` metres from the centre. */
function reaches(part: readonly LonLat[], center: LatLon, half: number): boolean {
  let [minX, maxX, minZ, maxZ] = [Infinity, -Infinity, Infinity, -Infinity];
  for (const [lon, lat] of part) {
    const [x, z] = project(lat, lon, center);
    minX = Math.min(minX, x); maxX = Math.max(maxX, x); minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
  }
  return maxX >= -half && minX <= half && maxZ >= -half && minZ <= half;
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
  const addWay = (feature: TileFeature, part: LonLat[], tags: Record<string, string>, closed: boolean): boolean => {
    if (part.length < (closed ? 3 : 2) || !part.every(([lon, lat]) => Number.isFinite(lon) && Number.isFinite(lat))) return false;
    if (!reaches(part, center, half)) { stats.outsideSquare += 1; return false; }
    // A tower's pieces can share one outline, and share it with the building, so a piece is known by its heights too.
    const piece = tags["building:part"] ? `|${tags.min_height ?? tags["building:min_level"] ?? 0}-${tags.height ?? tags["building:levels"] ?? ""}` : "";
    const signature = `${feature.layer}${piece}|${part.map(([lon, lat]) => `${lon.toFixed(7)},${lat.toFixed(7)}`).join(";")}`;
    if (seen.has(signature)) { stats.duplicates += 1; return false; }
    seen.add(signature);
    const ring = closed && (part[0]![0] !== part[part.length - 1]![0] || part[0]![1] !== part[part.length - 1]![1]) ? [...part, part[0]!] : part;
    ways.push({ type: "way", id: ways.length + 1, nodes: ring.map(nodeFor), tags });
    return true;
  };

  const detailed = (tiles.detail?.features.length ?? 0) > 0;
  for (const feature of tiles.features) {
    if (detailed && feature.layer === "building") continue;
    if (feature.layer === "water" || feature.layer === "waterway" || feature.layer === "poi") continue;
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
    } else if ((feature.layer === "park" || (feature.layer === "landcover" && (p.class === "grass" || p.class === "wood"))) && feature.geometry === "Polygon") {
      for (const part of feature.parts) addWay(feature, part, feature.layer === "park" ? { leisure: "park" } : { landuse: "grass" }, true);
    }
  }

  joinStreets(ways.filter((w) => w.tags?.highway), (id) => project(nodes[id - 1]!.lat, nodes[id - 1]!.lon, center), (a, b, t) => {
    const [from, to] = [nodes[a - 1]!, nodes[b - 1]!];
    return nodeFor([from.lon + (to.lon - from.lon) * t, from.lat + (to.lat - from.lat) * t]);
  });

  const sources = new Set<string>();
  if (detailed) {
    const streets = ways.filter((w) => w.tags?.highway).map((w) => w.nodes.map((id) => project(nodes[id - 1]!.lat, nodes[id - 1]!.lon, center)));
    addDetail(tiles.detail!.features, center, streets, sources, stats, half, (feature, part, tags) => (addWay(feature, part, tags, true) ? ways.length : null));
  }

  const box = squareBox(center, half);
  const elements = [...nodes, ...ways.filter((w) => w.nodes.length > 1)];
  const receipt: SnapshotReceipt = {
    kind: "openstreetmap",
    url: tiles.tileUrl,
    retrievedAt: tiles.retrievedAt,
    sha256: sha256Hex(JSON.stringify(elements)),
    bbox: box,
    origin: { lat: center.lat, lon: center.lon },
    note: `OpenFreeMap vector tiles, version ${tiles.tileVersion}, z${TILE_ZOOM}${detailed ? `; buildings from Overture Maps ${tiles.detail!.release}` : ""}${tiles.scenery ? `; sights, trees, lamps and open ground from Overture Maps ${tiles.scenery.release}` : ""}`,
  };
  const snapshot: OsmSnapshot = { wreckterra: receipt, elements };
  let compiled: CityData;
  try {
    compiled = compileCity(snapshot, { invalid: "skip", maxSpawns: 4 * MAX_STARTS, shortStreets: true });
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
  const square = startOnMainStreets(limitToPlaySquare(compiled, half));
  if (square.spawns.length === 0) return refuse("The roads in the map tiles for this place leave no clear spot to start a car.");

  const placed = addScenery(square, tiles, center, half);
  const credits = detailed || tiles.scenery ? ["Overture Maps Foundation", ...[...sources].sort()] : [];
  const city: CityData = {
    // The trees and lamps are the mapped ones, not those the compiler scatters by rule.
    ...placed,
    source: {
      ...compiled.source,
      attribution: [OPENMAPTILES_ATTRIBUTION, ...credits].join(", "),
      licence: OPENMAPTILES_LICENCE,
      credits,
      ...(tiles.detailLate ? { unfinished: true as const } : {}),
    },
  };
  return { ok: true, city, stats };
}
