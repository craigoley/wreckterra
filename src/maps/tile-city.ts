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
 * This file holds the shapes and the loading. `build-tile-city.ts` does the building, in a file of its own that the page
 * fetches only when a worker cannot do it, and `live-tiles.ts` owns the tile decoder and hands features in.
 */
import { savesData } from "./data-saver";
import type { Bounds, CityData, TrafficSignal } from "./city-compiler";
import { cityCacheKey, readCachedCity, roundPoint, writeCachedCity, type CityStore, type LatLon } from "./city-cache";
import type { MappedScenery } from "./scenery-builder";
import { atan2, cos, exp, log, sin } from "../sim/exact-math";

export const TILE_ZOOM = 14;
/** Half the side of the square the live city covers, in metres (the city is about 700 m across). */
export const LIVE_HALF_SIZE_M = 350;
/** Beyond this latitude a 700 m square needs more than four z14 tiles, so the place is refused. */
export const MAX_LIVE_LATITUDE = 70;
export const OPENMAPTILES_ATTRIBUTION = "© OpenMapTiles © OpenStreetMap contributors";
export const OPENMAPTILES_LICENCE = "Open Database Licence (ODbL) 1.0 (map data); CC-BY 4.0 (OpenMapTiles schema)";
export const PINNED_FALLBACK = "pinned-midtown" as const;

const METRES_PER_DEGREE = 111_320;

/** [longitude, latitude] in degrees. */
export type LonLat = [number, number];

export type TileLayerName = "building" | "transportation" | "park" | "landcover" | "water" | "waterway" | "poi";
export type TileProperties = Record<string, string | number | boolean>;

/** One decoded vector-tile feature. Polygons keep their outer rings only; lines keep each part. */
export interface TileFeature {
  layer: TileLayerName;
  geometry: "LineString" | "Polygon" | "Point";
  parts: LonLat[][];
  properties: TileProperties;
  /** Water only: the islands in each polygon of `parts`. */
  islands?: LonLat[][][];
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
  /** Statues, fountains, trees and bridges from Overture Maps. */
  scenery?: { release: string; features: MappedScenery[] };
  /** Some of the detail was still on its way when a player had waited long enough. */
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
  const n = 1 << z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const s = sin((lat * Math.PI) / 180);
  const y = Math.floor(((1 - log((1 + s) / (1 - s)) / 2 / Math.PI) / 2) * n);
  return { x: Math.max(0, Math.min(n - 1, x)), y: Math.max(0, Math.min(n - 1, y)) };
}

/** Longitude and latitude of a point inside tile (z, x, y); px and py are in 0..extent. */
export function tilePointToLonLat(tile: TileCoord, px: number, py: number, extent: number): LonLat {
  const n = 1 << tile.z;
  const lon = ((tile.x + px / extent) / n) * 360 - 180;
  const lat = (2 * atan2(exp(Math.PI * (1 - (2 * (tile.y + py / extent)) / n)), 1) * 180) / Math.PI - 90;
  return [lon, lat];
}

/** The lat/lon box of the square around a point. */
export function squareBox(center: LatLon, halfSizeM: number): { south: number; north: number; west: number; east: number } {
  const dLat = halfSizeM / METRES_PER_DEGREE;
  const dLon = halfSizeM / (METRES_PER_DEGREE * cos((center.lat * Math.PI) / 180));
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

/** Hold a compiled city to the play square around its centre: ways may run past the edge, cars, pickups and spawns may not. */
export function limitToPlaySquare(city: CityData, halfSizeM: number = LIVE_HALF_SIZE_M): CityData {
  const bounds: Bounds = { minX: -halfSizeM, maxX: halfSizeM, minZ: -halfSizeM, maxZ: halfSizeM };
  return { ...city, bounds, spawns: city.spawns.filter((s) => s.x > bounds.minX && s.x < bounds.maxX && s.z > bounds.minZ && s.z < bounds.maxZ) };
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

type LiveCitySuccess = {
  ok: true; city: CityData; from: "cache" | "network"; stats: TileCityStats | null; notes: string[];
  /** The same place with the detail this one lacks, once it is built behind the match; null when it could not be had. */
  fuller?: Promise<CityData | null>;
};
type LiveCityFailure = { ok: false; kind: LiveCityFailureKind; reason: string; fallback: typeof PINNED_FALLBACK; notes: string[] };

/** Injected loaders predating failure classification can still return an unclassified refusal. */
export type LiveCityOutcome = LiveCitySuccess | (Omit<LiveCityFailure, "kind"> & { kind?: LiveCityFailureKind });

const RETRY_DETAIL_MS = 24 * 60 * 60 * 1000;

/**
 * A kept place stays as it is once it has all its detail. One from before there was scenery, street things or streams, or whose detail came too
 * late, is built again; one whose detail could not be had is asked for again after a day.
 */
function isSettled({ source, scenery }: CityData, now: number): boolean {
  if (!source.credits || source.unfinished || !scenery?.things || !scenery.streams) return false;
  return Boolean(scenery.full && source.credits.length > 0) || now - Date.parse(source.retrievedAt) < RETRY_DETAIL_MS;
}

/** What a build behind the match brought, when it is worth a new match. */
export function fullerCity(outcome: LiveCityOutcome): CityData | null {
  return outcome.ok && outcome.from === "network" && !outcome.city.source.unfinished ? outcome.city : null;
}

/**
 * Load a live city for a picked point: from the device cache when one exists, otherwise from freshly fetched tiles, which
 * are then cached. A settled place makes no request. A kept place that can look better is built again, but a player never
 * waits for that: they play the kept one, and the new one is there for the next match. On any failure the outcome carries a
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
      // A device that saves data doesn't read the sights again, and without them the kept place would be the better one.
      const best = Boolean(hit?.city.scenery?.full) && savesData();
      if (hit && (best || isSettled(hit.city, (deps.now ?? Date.now)()))) return { ok: true, city: hit.city, from: "cache", stats: null, notes };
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
    const built = "built" in input ? input.built : (await import("./build-tile-city")).buildTileCity(input, center);
    if (!built.ok) return settle(fail(built.kind, built.reason));
    // A live place's traffic lights are in `scenery.lights`; `signals` are those of the built-in cities.
    const city: CityData = { ...built.city, signals: [] as TrafficSignal[] };
    // The detail comes from a source of its own. Without it this time, what is kept from before is the better place.
    if ((kept?.scenery?.full && !city.scenery?.full) || (kept?.source.credits?.length && !city.source.credits?.length)) return settle(fail("retryable", "The kept place has more detail than the map gave this time."));

    if (deps.cache) {
      try {
        await writeCachedCity(deps.cache, pointKey, input.tileVersion, city);
      } catch (error) {
        notes.push(`The city could not be saved to the device cache: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { ok: true, city, from: "network", stats: built.stats, notes };
  };

  if (!kept) return build(false);
  const again = build(!deps.waiting);
  const asKept: LiveCitySuccess = { ok: true, city: kept, from: "cache", stats: null, notes, fuller: again.then(fullerCity, () => null) };
  return deps.waiting ? Promise.race([again, deps.waiting.then(() => asKept)]) : asKept;
}
