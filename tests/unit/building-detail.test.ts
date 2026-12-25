import { fromGeojsonVt } from "@maplibre/vt-pbf";
import { describe, expect, it, vi } from "vitest";
import { cityCacheKey, createMemoryStore, writeCachedCity } from "../../src/maps/city-cache";
import { pointInRing, project } from "../../src/maps/city-compiler";
import { decodeDetail, DETAIL_CATALOG_URL, fetchBuildingDetail } from "../../src/maps/detail-tiles";
import { DETAIL_GRACE_MS, fetchTileFeatures, TILEJSON_URL } from "../../src/maps/live-tiles";
import { buildTileCity, lonLatToTile, loadLiveCity, OPENMAPTILES_ATTRIBUTION, tilePointToLonLat, type TileFeature, type TileSet } from "../../src/maps/tile-city";

const EXTENT = 4096;
const TILE = { z: 14, ...lonLatToTile(44.465, -72.687, 14) };
const [lon, lat] = tilePointToLonLat(TILE, 2048, 2048, EXTENT);
const center = { lat: Math.round(lat * 1000) / 1000, lon: Math.round(lon * 1000) / 1000 };
const request = { center, halfSizeM: 350 };
const RELEASE = "2026-12-16.0";

type Ring = [number, number][];
const square = (x: number, y: number, half: number): Ring => [[x - half, y - half], [x + half, y - half], [x + half, y + half], [x - half, y + half], [x - half, y - half]];
const layer = (features: { ring: Ring; tags: Record<string, string | number | boolean> }[]) => ({ features: features.map(({ ring, tags }) => ({ type: 3 as const, tags, geometry: [ring] })) });

/** A tile as Overture publishes it: a church with a tower, a traced house, a traced shed on the street, a cellar. */
const overtureTile = fromGeojsonVt({
  building: layer([
    { ring: square(2100, 2100, 30), tags: { id: "church", class: "church", height: 18, roof_shape: "gabled", roof_color: "#445566", "@geometry_source": "OpenStreetMap" } },
    { ring: square(2300, 2100, 12), tags: { id: "house", "@geometry_source": "Microsoft ML Buildings" } },
    { ring: square(2048, 2000, 12), tags: { id: "trace", "@geometry_source": "Google Open Buildings" } },
    { ring: square(1900, 2200, 20), tags: { id: "cellar", is_underground: true } },
  ]),
  building_part: layer([{ ring: square(2100, 2100, 6), tags: { id: "tower", building_id: "church", height: 40, facade_color: "#ddccbb" } }]),
}, { version: 2, extent: EXTENT });

function varint(n: number): number[] {
  const out: number[] = [];
  for (; n > 127; n = Math.floor(n / 128)) out.push((n % 128) + 128);
  return [...out, n];
}

/** PMTiles version 3 ids count tiles along a Hilbert curve after all lower zooms. */
function tileId(z: number, x: number, y: number): number {
  let id = (4 ** z - 1) / 3;
  for (let s = 2 ** (z - 1); s >= 1; s /= 2) {
    const rx = (x & s) > 0 ? 1 : 0, ry = (y & s) > 0 ? 1 : 0;
    id += s * s * ((3 * rx) ^ ry);
    if (ry === 0) { if (rx === 1) { x = s - 1 - (x & (s - 1)); y = s - 1 - (y & (s - 1)); } [x, y] = [y, x]; }
  }
  return id;
}

/** The smallest real PMTiles file: a header, one directory entry and one uncompressed tile. */
function pmtiles(tile: Uint8Array): Uint8Array {
  const directory = [...varint(1), ...varint(tileId(TILE.z, TILE.x, TILE.y)), ...varint(1), ...varint(tile.length), ...varint(1)];
  const start = 127 + directory.length;
  const bytes = new Uint8Array(Math.max(start + tile.length, 16_384 + tile.length));
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("PMTiles"), 0);
  bytes[7] = 3;
  const words: [number, number][] = [[8, 127], [16, directory.length], [24, start], [32, 0], [40, start], [48, 0], [56, start], [64, tile.length], [72, 1], [80, 1], [88, 1]];
  for (const [at, value] of words) view.setBigUint64(at, BigInt(value), true);
  bytes.set([1, 1, 1, 1, 14, 14], 96);
  bytes.set(directory, 127);
  bytes.set(tile, start);
  return bytes;
}

const file = pmtiles(overtureTile);
const detailFetch = (over: (url: string) => Response | Promise<Response> | null = () => null) => vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const answer = over(url);
  if (answer) return answer;
  if (url === DETAIL_CATALOG_URL) return Response.json({ latest: RELEASE });
  const range = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get("Range") ?? "")!;
  return new Response(file.slice(Number(range[1]), Number(range[2]) + 1), { status: 206 });
}) as unknown as typeof fetch;

const street: TileFeature = { layer: "transportation", geometry: "LineString", parts: [[tilePointToLonLat(TILE, 1700, 2000, EXTENT), tilePointToLonLat(TILE, 2400, 2000, EXTENT)]], properties: { class: "tertiary" } };
const plainBuilding: TileFeature = { layer: "building", geometry: "Polygon", parts: [square(2100, 2100, 30).map(([x, y]) => tilePointToLonLat(TILE, x, y, EXTENT))], properties: { render_height: 18, colour: "#886644" } };
const tiles = (detail?: TileSet["detail"], retrievedAt = "2026-12-25T00:00:00.000Z"): TileSet => ({ tileVersion: "v1", retrievedAt, tileUrl: "https://tiles.openfreemap.org/planet/v1/{z}/{x}/{y}.pbf", features: [street, plainBuilding], ...(detail ? { detail } : {}) });

describe("building detail for any place", () => {
  it("reads the newest Overture release and builds roofs, towers and houses from it", async () => {
    const fetchImpl = detailFetch();
    const detail = await fetchBuildingDetail(request, { fetchImpl });
    expect(detail?.release).toBe(RELEASE);
    expect(detail?.features).toHaveLength(4);
    const built = buildTileCity(tiles(detail!), center);
    if (!built.ok) throw new Error(built.reason);
    const { buildings, source } = built.city;
    // The church and the house: the outline traced across the street is left out, and so is the cellar.
    expect(buildings).toHaveLength(2);
    expect(buildings[0]).toMatchObject({ height: 18, look: { use: "worship", shape: "gabled", roof: "#445566", parts: [{ from: 0, to: 40, wall: "#ddccbb" }] } });
    expect(buildings[1]).toMatchObject({ height: 6, heightSource: "default" });
    expect(source.credits).toEqual(["Overture Maps Foundation", "Microsoft"]);
    expect(source.attribution).toBe(`${OPENMAPTILES_ATTRIBUTION}, Overture Maps Foundation, Microsoft`);
    // The next place reads the file's directory from memory.
    const before = vi.mocked(fetchImpl).mock.calls.length;
    await fetchBuildingDetail(request, { fetchImpl });
    expect(vi.mocked(fetchImpl).mock.calls.length - before).toBeLessThan(before);
  });

  it("draws a tower whose pieces share the building's outline, and opens a low arch, from a published tile", () => {
    const decode = (building: Parameters<typeof layer>[0], parts: Parameters<typeof layer>[0]) => {
      const bytes = fromGeojsonVt({ building: layer(building), building_part: layer(parts) }, { version: 2, extent: EXTENT });
      const built = buildTileCity(tiles({ release: RELEASE, features: decodeDetail(bytes, TILE) }), center);
      if (!built.ok) throw new Error(built.reason);
      return built.city.buildings;
    };
    const outline = square(2100, 2100, 30);
    const [tower, ...others] = decode([{ ring: outline, tags: { id: "tower", height: 60 } }], [
      { ring: outline, tags: { id: "base", building_id: "tower", height: 20 } },
      { ring: outline, tags: { id: "middle", building_id: "tower", height: 40, min_height: 20 } },
      { ring: square(2100, 2100, 12), tags: { id: "top", building_id: "tower", height: 60, min_height: 40 } },
    ]);
    expect(others).toEqual([]);
    expect(tower?.look).toMatchObject({ whole: true, parts: [{ from: 0, to: 20 }, { from: 20, to: 40 }, { from: 40, to: 60 }] });

    const across = (x0: number, x1: number): Ring => [[x0, 2070], [x1, 2070], [x1, 2130], [x0, 2130], [x0, 2070]];
    const arch = decode([{ ring: outline, tags: { id: "arch", height: 9 } }], [
      { ring: across(2070, 2088), tags: { id: "left", building_id: "arch", height: 9 } },
      { ring: across(2112, 2130), tags: { id: "right", building_id: "arch", height: 9 } },
      { ring: across(2088, 2112), tags: { id: "span", building_id: "arch", height: 9, min_height: 3 } },
    ]);
    const solid = (x: number): boolean => {
      const [lon, lat] = tilePointToLonLat(TILE, x, 2100, EXTENT);
      return arch.some((b) => pointInRing(project(lat, lon, center), b.footprint));
    };
    expect([2078, 2100, 2122].map(solid)).toEqual([true, false, true]);
    expect(arch[0]?.look?.parts).toHaveLength(3);
  });

  it("answers null, never an error, when the detail is missing, odd or slow", async () => {
    const failures: ((url: string) => Response | Promise<Response> | null)[] = [
      () => new Response("", { status: 503 }),
      (url) => (url === DETAIL_CATALOG_URL ? Response.json({ latest: "../elsewhere" }) : null),
      // A server that ignores the byte range would send a file of many gigabytes.
      (url) => (url === DETAIL_CATALOG_URL ? null : new Response("whole file", { status: 200 })),
      () => Promise.reject(new TypeError("offline")),
    ];
    for (const over of failures) expect(await fetchBuildingDetail(request, { fetchImpl: detailFetch(over) })).toBeNull();
    const started = Date.now();
    expect(await fetchBuildingDetail(request, { fetchImpl: detailFetch(() => new Promise<Response>(() => {})), timeoutMs: 30 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
    // One failure does not spoil the next place.
    expect(await fetchBuildingDetail(request, { fetchImpl: detailFetch() })).not.toBeNull();
  });

  it("still builds the place from the map tiles alone, with their colours, when there is no detail", async () => {
    const osm = async (input: RequestInfo | URL): Promise<Response> => String(input) === TILEJSON_URL
      ? Response.json({ tiles: ["https://tiles.example/planet/v1/{z}/{x}/{y}.pbf"] })
      : new Response(null, { status: 404 });
    const set = await fetchTileFeatures(request, { fetchImpl: osm as typeof fetch, detail: async () => { throw new Error("gone"); } });
    expect(set.detail).toBeUndefined();
    const built = buildTileCity(tiles(), center);
    if (!built.ok) throw new Error(built.reason);
    expect(built.city.buildings).toMatchObject([{ height: 18, look: { wall: "#886644" } }]);
    expect(built.city.source).toMatchObject({ credits: [], attribution: OPENMAPTILES_ATTRIBUTION });
  });

  it("plays a place kept from before at once, and has the better one ready for the next visit", async () => {
    const detail = (await fetchBuildingDetail(request, { fetchImpl: detailFetch() }))!;
    const plain = buildTileCity(tiles(), center);
    if (!plain.ok) throw new Error(plain.reason);
    const { credits: _credits, ...source } = plain.city.source;
    const old = { ...plain.city, source };
    const cache = createMemoryStore();
    await writeCachedCity(cache, cityCacheKey(center), "v1", old);

    // A player on a slow or dead connection waits for nothing.
    for (const fetchTiles of [async () => { throw new Error("offline"); }, () => new Promise<TileSet>(() => {})]) {
      expect(await loadLiveCity(center, { cache, fetchTiles })).toMatchObject({ ok: true, from: "cache", city: old });
    }
    // Built ahead of Play there is time to look; pressing Play ends it.
    let press!: () => void;
    const ahead = loadLiveCity(center, { cache, fetchTiles: () => new Promise<TileSet>(() => {}), waiting: new Promise<void>((resolve) => { press = resolve; }) });
    press();
    expect(await ahead).toMatchObject({ ok: true, from: "cache", city: old });
    const failed = loadLiveCity(center, { cache, fetchTiles: async () => { throw new Error("offline"); }, waiting: new Promise<void>(() => {}) });
    expect(await failed).toMatchObject({ ok: true, from: "cache", city: old });

    let clock = Date.parse("2026-12-25T01:00:00.000Z");
    let set = tiles();
    const fetchTiles = vi.fn(async () => set);
    const visit = () => loadLiveCity(center, { cache, fetchTiles, now: () => clock });
    const behind = () => new Promise((resolve) => setTimeout(resolve, 20));
    expect(await visit()).toMatchObject({ from: "cache", city: old });
    await behind();
    expect(await visit()).toMatchObject({ from: "cache", city: { source: { credits: [] } } });
    await behind();
    expect(fetchTiles).toHaveBeenCalledTimes(1);

    clock += 24 * 60 * 60 * 1000;
    set = tiles(detail);
    expect(await visit()).toMatchObject({ from: "cache", city: { source: { credits: [] } } });
    await behind();
    clock += 30 * 24 * 60 * 60 * 1000;
    const settled = await visit();
    expect(settled).toMatchObject({ from: "cache" });
    expect(settled.ok && settled.city.source.credits).toContain("Overture Maps Foundation");
    expect(fetchTiles).toHaveBeenCalledTimes(2);
  });

  it("gives a waiting player the place without its detail after a second, and asks for it again next time", async () => {
    const osm = (async (input: RequestInfo | URL) => String(input) === TILEJSON_URL
      ? Response.json({ tiles: ["https://tiles.example/planet/v1/{z}/{x}/{y}.pbf"] })
      : new Response(null, { status: 404 })) as typeof fetch;
    vi.useFakeTimers();
    try {
      let arrive!: (detail: { release: string; features: TileFeature[] }) => void;
      const detail = () => new Promise<{ release: string; features: TileFeature[] }>((resolve) => { arrive = resolve; });
      const waited = fetchTileFeatures(request, { fetchImpl: osm, detail });
      await vi.advanceTimersByTimeAsync(DETAIL_GRACE_MS + 1);
      expect(await waited).toMatchObject({ detailLate: true });

      // Built ahead of Play, nobody waits, so slow detail is worth waiting for.
      const ahead = fetchTileFeatures(request, { fetchImpl: osm, detail, waiting: new Promise<void>(() => {}) });
      await vi.advanceTimersByTimeAsync(5 * DETAIL_GRACE_MS);
      arrive({ release: RELEASE, features: [] });
      expect((await ahead).detail).toEqual({ release: RELEASE, features: [] });

      // Until the player presses Play.
      let press!: () => void;
      const pressed = fetchTileFeatures(request, { fetchImpl: osm, detail, waiting: new Promise<void>((resolve) => { press = resolve; }) });
      await vi.advanceTimersByTimeAsync(2 * DETAIL_GRACE_MS);
      press();
      // The detail has had its second already, so Play waits no longer.
      await vi.advanceTimersByTimeAsync(1);
      expect(await pressed).toMatchObject({ detailLate: true });
    } finally {
      vi.useRealTimers();
    }
    const cache = createMemoryStore();
    const fetchTiles = vi.fn(async (): Promise<TileSet> => ({ ...tiles(), detailLate: true }));
    expect(await loadLiveCity(center, { cache, fetchTiles })).toMatchObject({ ok: true, from: "network" });
    expect(await loadLiveCity(center, { cache, fetchTiles })).toMatchObject({ ok: true, from: "cache" });
    expect(fetchTiles).toHaveBeenCalledTimes(2);
  });
});
