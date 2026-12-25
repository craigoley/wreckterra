/**
 * Building detail: reads the Overture Maps buildings around a picked point. Overture is OpenStreetMap plus other open
 * building outlines, so it has roof shapes, materials and parts that the map tiles leave out, and houses in towns that
 * OpenStreetMap has not drawn yet.
 *
 * INVARIANT optional: Overture publishes these files for inspection, not as a service, and removes a release after about
 * 60 days. So the newest release is looked up each time, the whole read has one deadline, and every failure returns null:
 * the place is then built from the map tiles alone, as before. A read is at most four tiles and is kept on the device.
 */
import { classifyRings, VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { PMTiles, type RangeResponse, type Source } from "pmtiles";
import { tilePointToLonLat, tilesCovering, type LonLat, type TileCoord, type TileFeature, type TileRequest } from "./tile-city";

export const DETAIL_CATALOG_URL = "https://stac.overturemaps.org/catalog.json";
const DETAIL_FILES = "https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com/tiles";
/** The most a place waits for detail before it is built without it. */
export const DETAIL_TIMEOUT_MS = 7000;

export interface BuildingDetail {
  release: string;
  /** Features with OpenStreetMap-style tags, ready for the city compiler. */
  features: TileFeature[];
}

export interface DetailOptions { fetchImpl?: typeof fetch; timeoutMs?: number }

/** Reads byte ranges with the deadline's signal, so a slow file cannot outlive the wait. */
class RangeSource implements Source {
  constructor(private readonly url: string, private readonly fetchImpl: typeof fetch, public signal: AbortSignal) {}
  getKey(): string { return this.url; }
  async getBytes(offset: number, length: number): Promise<RangeResponse> {
    const response = await this.fetchImpl(this.url, { signal: this.signal, headers: { Range: `bytes=${offset}-${offset + length - 1}` } });
    // A server that ignores the range would send the whole file, which is far larger than any device holds.
    if (response.status !== 206) { await response.body?.cancel(); throw new Error(`HTTP ${response.status} for a byte range`); }
    return { data: await response.arrayBuffer() };
  }
}

/** The file read last, kept so the next square of a drive does not read its directories again. */
let open: { release: string; source: RangeSource; file: PMTiles } | null = null;

async function latestRelease(fetchImpl: typeof fetch, signal: AbortSignal): Promise<string> {
  const response = await fetchImpl(DETAIL_CATALOG_URL, { signal });
  if (!response.ok) throw new Error(`the release list answered HTTP ${response.status}`);
  const latest = ((await response.json()) as { latest?: unknown }).latest;
  if (typeof latest !== "string" || !/^\d{4}-\d{2}-\d{2}\.\d+$/.test(latest)) throw new Error("the release list names no release");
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
        if (p.id !== undefined) properties.id = String(p.id);
      } else {
        properties["building:part"] = "yes";
        if (p.building_id !== undefined) properties.host = String(p.building_id);
      }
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

async function read(request: TileRequest, fetchImpl: typeof fetch, signal: AbortSignal): Promise<BuildingDetail> {
  const release = await latestRelease(fetchImpl, signal);
  if (open?.release !== release) {
    const source = new RangeSource(`${DETAIL_FILES}/${release}/buildings.pmtiles`, fetchImpl, signal);
    open = { release, source, file: new PMTiles(source) };
  }
  const { source, file } = open;
  source.signal = signal;
  const perTile = await Promise.all(tilesCovering(request.center, request.halfSizeM).map(async (tile) => {
    const found = await file.getZxy(tile.z, tile.x, tile.y);
    return found ? decodeDetail(new Uint8Array(found.data), tile) : [];
  }));
  return { release, features: perTile.flat() };
}

/** The buildings around a point in detail, or null when they cannot be had in time. Never throws. */
export async function fetchBuildingDetail(request: TileRequest, options: DetailOptions = {}): Promise<BuildingDetail | null> {
  const deadline = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { deadline.abort(); reject(new Error("the building detail took too long")); }, options.timeoutMs ?? DETAIL_TIMEOUT_MS);
    });
    return await Promise.race([read(request, options.fetchImpl ?? fetch.bind(globalThis), deadline.signal), late]);
  } catch {
    // A half-read file may hold a rejected directory, so the next place starts afresh.
    open = null;
    return null;
  } finally {
    clearTimeout(timer);
  }
}
