/**
 * Building detail: reads the Overture Maps buildings around a picked point. Overture is OpenStreetMap plus other open
 * building outlines, so it has roof shapes, materials and parts that the map tiles leave out, and houses in towns that
 * OpenStreetMap has not drawn yet.
 *
 * INVARIANT optional: Overture publishes these files for inspection, not as a service, and removes a release after about
 * 60 days. So the newest release is looked up at least once an hour, the whole read has one deadline, and every failure returns null:
 * the place is then built from the map tiles alone, as before. A read is at most four tiles and is kept on the device.
 */
import { classifyRings, VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { PMTiles, type RangeResponse, type Source } from "pmtiles";
import { TILE_ZOOM, tilePointToLonLat, tilesCovering, type LonLat, type TileCoord, type TileFeature, type TileRequest } from "./tile-city";

export const DETAIL_CATALOG_URL = "https://stac.overturemaps.org/catalog.json";
const DETAIL_HOST = "https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com";
const DETAIL_FILES = `${DETAIL_HOST}/tiles`;
/** What the file store itself says it holds, asked when the release list does not answer. */
export const DETAIL_LISTING_URL = `${DETAIL_HOST}/?prefix=tiles/&delimiter=/`;
const RELEASE = /^\d{4}-\d{2}-\d{2}\.\d+$/;
/** The most a read may take. A big city is up to 8 MB; a player who waits is let go long before (DETAIL_GRACE_MS). */
export const DETAIL_TIMEOUT_MS = 20_000;

export interface BuildingDetail {
  release: string;
  /** Features with OpenStreetMap-style tags, ready for the city compiler. */
  features: TileFeature[];
}

export interface DetailOptions { fetchImpl?: typeof fetch; timeoutMs?: number }

/** Reads byte ranges with the deadline's signal, so a slow file cannot outlive the wait. Buildings go before sights. */
class RangeSource implements Source {
  constructor(private readonly url: string, private readonly fetchImpl: typeof fetch, public signal: AbortSignal, private readonly priority: RequestPriority) {}
  getKey(): string { return this.url; }
  async getBytes(offset: number, length: number): Promise<RangeResponse> {
    const response = await this.fetchImpl(this.url, { signal: this.signal, priority: this.priority, headers: { Range: `bytes=${offset}-${offset + length - 1}` } });
    // A server that ignores the range would send the whole file, which is far larger than any device holds.
    if (response.status !== 206) { await response.body?.cancel(); throw new Error(`HTTP ${response.status} for a byte range`); }
    return { data: await response.arrayBuffer() };
  }
}

/** Calls the browser's fetch of the moment. One function for all reads, because what is open is kept by reader. */
export const browserFetch: typeof fetch = (...args) => fetch(...args);

/** How long the newest release is taken for the newest. */
const RELEASE_FRESH_MS = 60 * 60 * 1000;

interface OpenFile { source: RangeSource; file: PMTiles }
/** The release and the files read last, by theme, so the next place does not look them up and read their directories again. */
interface Shelf { release: Promise<string> | null; lookedUp: number; files: Map<string, OpenFile & { release: string }> }
const shelves = new WeakMap<typeof fetch, Shelf>();

function shelfOf(fetchImpl: typeof fetch): Shelf {
  let shelf = shelves.get(fetchImpl);
  if (!shelf) shelves.set(fetchImpl, shelf = { release: null, lookedUp: 0, files: new Map() });
  return shelf;
}

/** The newest release's file for a theme. Themes that open side by side share one look at the release list. */
async function openTheme(theme: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<OpenFile & { release: string }> {
  const shelf = shelfOf(fetchImpl);
  if (!shelf.release || Date.now() - shelf.lookedUp > RELEASE_FRESH_MS) {
    const asked = latestRelease(fetchImpl, AbortSignal.timeout(DETAIL_TIMEOUT_MS));
    shelf.release = asked;
    shelf.lookedUp = Date.now();
    asked.catch(() => { if (shelf.release === asked) shelf.release = null; });
  }
  const release = await shelf.release;
  let open = shelf.files.get(theme);
  if (open?.release !== release) {
    const source = new RangeSource(`${DETAIL_FILES}/${release}/${theme}.pmtiles`, fetchImpl, signal, theme === "buildings" ? "high" : "low");
    open = { release, source, file: new PMTiles(source) };
    shelf.files.set(theme, open);
  }
  open!.source.signal = signal;
  return open!;
}

async function latestRelease(fetchImpl: typeof fetch, signal: AbortSignal): Promise<string> {
  try {
    return await listedRelease(fetchImpl, signal);
  } catch {
    const response = await fetchImpl(DETAIL_LISTING_URL, { signal });
    if (!response.ok) throw new Error(`the file store answered HTTP ${response.status}`);
    const held = [...(await response.text()).matchAll(/<Prefix>tiles\/([^<]+)\/<\/Prefix>/g)].map((m) => m[1]!).filter((name) => RELEASE.test(name)).sort();
    if (held.length === 0) throw new Error("the file store names no release");
    return held.at(-1)!;
  }
}

async function listedRelease(fetchImpl: typeof fetch, signal: AbortSignal): Promise<string> {
  const response = await fetchImpl(DETAIL_CATALOG_URL, { signal });
  if (!response.ok) throw new Error(`the release list answered HTTP ${response.status}`);
  const latest = ((await response.json()) as { latest?: unknown }).latest;
  if (typeof latest !== "string" || !RELEASE.test(latest)) throw new Error("the release list names no release");
  return latest;
}

/** Overture's names for what OpenStreetMap tags say. */
const RENAMED: Record<string, string> = {
  height: "height", min_height: "min_height", num_floors: "building:levels", min_floor: "building:min_level",
  facade_color: "building:colour", facade_material: "building:material",
  roof_shape: "roof:shape", roof_color: "roof:colour", roof_material: "roof:material", roof_height: "roof:height", roof_direction: "roof:direction", roof_orientation: "roof:orientation",
};

/** Decode one tile into tagged buildings and parts. */
export function decodeDetail(bytes: Uint8Array, tile: TileCoord): TileFeature[] {
  const decoded = new VectorTile(new PbfReader(bytes));
  const features: TileFeature[] = [];
  for (const name of ["building", "building_part"] as const) {
    const layer = decoded.layers[name];
    if (!layer) continue;
    for (let i = 0; i < layer.length; i += 1) {
      const feature = layer.feature(i);
      const p = feature.properties;
      if (feature.type !== 3 || p.is_underground === true) continue;
      const properties: Record<string, string> = {};
      for (const [theirs, ours] of Object.entries(RENAMED)) if (p[theirs] !== undefined) properties[ours] = String(p[theirs]);
      if (name === "building") {
        properties.building = String(p.class ?? p.subtype ?? "yes");
      } else {
        properties["building:part"] = "yes";
        if (p.building_id !== undefined) properties.host = String(p.building_id);
      }
      if (p.id !== undefined) properties.id = String(p.id);
      const drawnBy = p["@geometry_source"];
      if (typeof drawnBy === "string") properties.drawnBy = drawnBy;
      const polygons = classifyRings(feature.loadGeometry());
      features.push({
        layer: "building",
        geometry: "Polygon",
        parts: polygons.map((polygon) => polygon[0]!.map((at): LonLat => tilePointToLonLat(tile, at.x, at.y, layer.extent))),
        properties,
        holes: polygons.reduce((sum, polygon) => sum + polygon.length - 1, 0),
      });
    }
  }
  return features;
}

/**
 * Reads one Overture theme around a point: the newest release, the tiles that cover the square, and `decode` for each.
 * Null when it cannot be had in time. Never throws.
 */
export async function readTheme<T>(theme: string, zoom: number, request: TileRequest, options: DetailOptions, decode: (bytes: Uint8Array, tile: TileCoord) => T[]): Promise<{ release: string; features: T[] } | null> {
  const fetchImpl = options.fetchImpl ?? browserFetch;
  const deadline = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = async (): Promise<{ release: string; features: T[] }> => {
    const { release, file } = await openTheme(theme, fetchImpl, deadline.signal);
    const perTile = await Promise.all(tilesCovering(request.center, request.halfSizeM, zoom).map(async (tile) => {
      const found = await file.getZxy(tile.z, tile.x, tile.y);
      return found ? decode(new Uint8Array(found.data), tile) : [];
    }));
    return { release, features: perTile.flat() };
  };
  try {
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { deadline.abort(); reject(new Error("the detail took too long")); }, options.timeoutMs ?? DETAIL_TIMEOUT_MS);
    });
    return await Promise.race([read(), late]);
  } catch {
    // A half-read file may hold a rejected directory, so the next place starts afresh.
    shelfOf(fetchImpl).files.delete(theme);
    shelfOf(fetchImpl).release = null;
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The buildings around a point in detail, or null when they cannot be had in time. Never throws. */
export function fetchBuildingDetail(request: TileRequest, options: DetailOptions = {}): Promise<BuildingDetail | null> {
  return readTheme("buildings", TILE_ZOOM, request, options, decodeDetail);
}

/** Open the files before a place is known, so that a picked place only has its own tiles to wait for. Names no place. */
export async function openDetail(themes: readonly string[], fetchImpl: typeof fetch = browserFetch): Promise<void> {
  await Promise.allSettled(themes.map(async (theme) => (await openTheme(theme, fetchImpl, AbortSignal.timeout(DETAIL_TIMEOUT_MS))).file.getHeader()));
}
