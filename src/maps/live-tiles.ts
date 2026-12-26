/**
 * Live tiles: fetches the OpenFreeMap z14 vector tiles around a picked point and decodes them into
 * typed features for `tile-city.ts`. OpenFreeMap serves OpenStreetMap data in the OpenMapTiles
 * schema with no API key; its terms ask for "© OpenMapTiles © OpenStreetMap contributors" on screen.
 * Tiles are fetched in parallel, each with a timeout and one retry.
 */
import { classifyRings, VectorTile, type VectorTileFeature } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { savesData } from "./data-saver";
import { browserFetch, fetchBuildingDetail, openDetail, type BuildingDetail } from "./detail-tiles";
import { fetchSceneryDetail, type SceneryDetail } from "./scenery-tiles";
import {
  tilePointToLonLat,
  tilesCovering,
  type LonLat,
  type TileCoord,
  type TileFeature,
  type TileLayerName,
  type TileRequest,
  type TileSet,
} from "./tile-city";

export const TILEJSON_URL = "https://tiles.openfreemap.org/planet";
export const TILE_TIMEOUT_MS = 8000;
export const TILE_RETRIES = 1;
/**
 * From the first request on, a player waits at most this long for the buildings' detail. Only a first visit can wait at
 * all, and only when Play is pressed before the place was built ahead.
 */
export const DETAIL_GRACE_MS = 2500;
/**
 * The sights are up to six times as much to read, so they hold a match up for less, or until the buildings are in. What
 * comes later is built behind the match, for the next one.
 */
export const SIGHTS_GRACE_MS = 1500;

export interface LiveTileOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  retries?: number;
  now?: () => Date;
  tileJsonUrl?: string;
  /** Reads the buildings in more detail; a null answer builds the place from the map tiles alone. */
  detail?: (request: TileRequest) => Promise<BuildingDetail | null>;
  /** Reads statues, fountains, trees and bridges; a null answer builds the place without them. */
  scenery?: (request: TileRequest) => Promise<SceneryDetail | null>;
  /** Settles when a player starts to wait. Without it, one waits already. */
  waiting?: Promise<void>;
}

const LAYERS: readonly TileLayerName[] = ["building", "transportation", "park", "landcover", "water", "waterway", "poi"];

async function fetchWithRetry(url: string, fetchImpl: typeof fetch, timeoutMs: number, retries: number): Promise<Response> {
  let lastError: unknown = new Error("no attempt was made");
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, { signal: controller.signal });
      // A tile that does not exist is an empty tile (open water), not a failure.
      if (response.ok || response.status === 404 || response.status === 204) return response;
      lastError = new Error(`HTTP ${response.status} for ${url}`);
    } catch (error) {
      lastError = controller.signal.aborted ? new Error(`timed out after ${timeoutMs} ms for ${url}`) : error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function gunzipIfNeeded(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Resolve the tile URL template and its version segment from OpenFreeMap's TileJSON. */
export async function readTileJson(url: string, fetchImpl: typeof fetch, timeoutMs: number, retries: number): Promise<{ template: string; version: string }> {
  const response = await fetchWithRetry(url, fetchImpl, timeoutMs, retries);
  if (!response.ok) throw new Error(`the tile index answered HTTP ${response.status}`);
  const json = (await response.json()) as { tiles?: unknown };
  const template = Array.isArray(json.tiles) ? json.tiles[0] : undefined;
  if (typeof template !== "string" || !template.includes("{z}") || !template.includes("{x}") || !template.includes("{y}")) {
    throw new Error("the tile index has no usable tile URL");
  }
  const version = /\/([^/]+)\/\{z\}/.exec(template)?.[1] ?? "unversioned";
  return { template, version };
}

/** Decode one tile's bytes into the features the city builder reads. */
export function decodeTile(bytes: Uint8Array, tile: TileCoord): TileFeature[] {
  const decoded = new VectorTile(new PbfReader(bytes));
  const features: TileFeature[] = [];
  for (const name of LAYERS) {
    const layer = decoded.layers[name];
    if (!layer) continue;
    for (let i = 0; i < layer.length; i += 1) {
      const feature: VectorTileFeature = layer.feature(i);
      const toLonLat = (ring: { x: number; y: number }[]): LonLat[] => ring.map((p) => tilePointToLonLat(tile, p.x, p.y, layer.extent));
      if (feature.type === 2 && (name === "transportation" || name === "waterway")) {
        features.push({ layer: name, geometry: "LineString", parts: feature.loadGeometry().map(toLonLat), properties: feature.properties });
      } else if (name === "poi") {
        // Only monuments, which the buildings under them are not always tagged as.
        if (feature.type === 1 && feature.properties.class === "monument") features.push({ layer: name, geometry: "Point", parts: feature.loadGeometry().map(toLonLat), properties: feature.properties });
      } else if (feature.type === 3 && name !== "waterway" && (name !== "transportation" || feature.properties.class === "bridge")) {
        const polygons = classifyRings(feature.loadGeometry());
        features.push({
          layer: name,
          geometry: "Polygon",
          parts: polygons.map((polygon) => toLonLat(polygon[0]!)),
          properties: feature.properties,
          ...(name === "water" ? { islands: polygons.map((polygon) => polygon.slice(1).map(toLonLat)) } : {}),
          holes: polygons.reduce((sum, polygon) => sum + polygon.length - 1, 0),
        });
      }
    }
  }
  return features;
}

/** Look up the files for a place that is about to be picked. */
export const getReady = (): Promise<void> => openDetail(["buildings", "base"]);

type Reads = [Promise<BuildingDetail | null>, Promise<SceneryDetail | null>];
/** The reads a player did not wait for. They go on, and the build behind the match takes them instead of asking again. */
let leftRunning: { key: string; reads: Reads } | null = null;

/** Fetch and decode every z14 tile covering the requested square. Rejects when any tile cannot be had. */
export async function fetchTileFeatures(request: TileRequest, options: LiveTileOptions = {}): Promise<TileSet> {
  const fetchImpl = options.fetchImpl ?? browserFetch;
  const timeoutMs = options.timeoutMs ?? TILE_TIMEOUT_MS;
  const retries = options.retries ?? TILE_RETRIES;
  const tiles = tilesCovering(request.center, request.halfSizeM);
  // Both sources load side by side, so the extra detail costs a place little waiting.
  const key = JSON.stringify([request.center, request.halfSizeM]);
  const start = (): Reads => {
    const reading = (options.detail ?? ((r) => fetchBuildingDetail(r, { fetchImpl })))(request).catch(() => null);
    // Statues and trees are up to 6 MB in the middle of a big city: too much for a phone that saves data.
    const looking = (options.scenery ?? ((r) => (savesData() ? Promise.resolve(null) : fetchSceneryDetail(r, { fetchImpl }))))(request).catch(() => null);
    return [reading, looking];
  };
  const [reading, looking] = leftRunning?.key === key ? leftRunning.reads : start();
  leftRunning = null;
  const asked = Date.now();
  const timers: ReturnType<typeof setTimeout>[] = [];
  let done = false;
  const lateAfter = (ms: number) => (options.waiting ?? Promise.resolve()).then(() => new Promise<"late">((resolve) => {
    if (!done) timers.push(setTimeout(() => resolve("late"), Math.max(0, asked + ms - Date.now())));
  }));
  const { template, version } = await readTileJson(options.tileJsonUrl ?? TILEJSON_URL, fetchImpl, timeoutMs, retries);
  const perTile = await Promise.all(tiles.map(async (tile) => {
    const url = template.replace("{z}", String(tile.z)).replace("{x}", String(tile.x)).replace("{y}", String(tile.y));
    const response = await fetchWithRetry(url, fetchImpl, timeoutMs, retries);
    if (!response.ok) return [];
    return decodeTile(await gunzipIfNeeded(new Uint8Array(await response.arrayBuffer())), tile);
  }));
  const buildings = Promise.race([reading, lateAfter(DETAIL_GRACE_MS)]);
  const sightsLate = Promise.all([lateAfter(SIGHTS_GRACE_MS), buildings]).then(() => "late" as const);
  const [detail, scenery] = await Promise.all([buildings, Promise.race([looking, sightsLate])]);
  done = true;
  if (detail === "late" || scenery === "late") leftRunning = { key, reads: [reading, looking] };
  timers.forEach(clearTimeout);
  return {
    tileVersion: version,
    ...(detail === "late" || scenery === "late" ? { detailLate: true as const } : {}),
    ...(detail && detail !== "late" ? { detail } : {}),
    ...(scenery && scenery !== "late" ? { scenery } : {}),
    retrievedAt: (options.now ?? (() => new Date()))().toISOString(),
    tileUrl: template,
    features: perTile.flat(),
  };
}
