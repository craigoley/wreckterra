import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { expect, it, vi } from "vitest";
import App from "../../src/App";
import { cityCacheKey, createMemoryStore, roundPoint, versionedKey, type LatLon } from "../../src/maps/city-cache";
import { handleCityBuild, type CityBuildMessage, type CityBuildReply } from "../../src/maps/city-build.worker";
import * as liveTiles from "../../src/maps/live-tiles";
import { createOffThreadCityBuild } from "../../src/maps/off-thread-city";
import { buildTileCity } from "../../src/maps/build-tile-city";
import { LIVE_HALF_SIZE_M, loadLiveCity, type TileFeature, type TileSet } from "../../src/maps/tile-city";
import { MIDTOWN } from "../../src/ui/StartScreen";

const point = { lat: 40.76435, lon: -73.973 };
const center = roundPoint(point);
const east = { ...center, lon: -73.968 };
const north = { ...center, lat: 40.77 };
const requestAt = (center: LatLon) => ({ center, halfSizeM: LIVE_HALF_SIZE_M });

function tileSet({ lat, lon }: LatLon): TileSet {
  const block = (layer: "building" | "park", x: number, y: number): TileFeature => ({
    layer, geometry: "Polygon", properties: layer === "building" ? { render_height: 12 } : {},
    parts: [[
      [lon + x, lat + y], [lon + x + 0.0003, lat + y], [lon + x + 0.0003, lat + y + 0.0003],
      [lon + x, lat + y + 0.0003], [lon + x, lat + y],
    ]],
  });
  return {
    tileVersion: "test-version",
    tileUrl: "https://tiles.example.test/{z}/{x}/{y}.pbf",
    retrievedAt: "2026-12-23T00:00:00.000Z",
    features: [
      { layer: "transportation", geometry: "LineString", properties: { class: "minor" }, parts: [
        [[lon - 0.002, lat], [lon, lat], [lon + 0.002, lat]],
        [[lon, lat - 0.002], [lon, lat], [lon, lat + 0.002]],
      ] },
      block("building", 0.0005, 0.0005), block("building", -0.001, 0.0005), block("park", 0.0005, -0.001),
    ],
  };
}

function fakeWorker(onRequest: (message: CityBuildMessage, post: (reply: CityBuildReply) => void) => void) {
  const events = new EventTarget();
  return Object.assign(events, {
    postMessage: vi.fn((message: CityBuildMessage) => {
      queueMicrotask(() => onRequest(structuredClone(message), (reply) => {
        events.dispatchEvent(new MessageEvent("message", { data: structuredClone(reply) }));
      }));
    }),
    terminate: vi.fn(),
  });
}

it("WRECK-T32: a city built in the worker is the same city the main thread builds", async () => {
  const tiles = tileSet(center);
  const message = { id: 17, request: requestAt(center) };
  const post = vi.fn<(reply: CityBuildReply) => void>();
  const expected = buildTileCity(tiles, center);
  expect(expected).toMatchObject({ ok: true, stats: { buildings: 2, roads: 2, parks: 1 } });

  await handleCityBuild(message, post, async () => tiles);
  expect(post.mock.calls.flat()).toEqual([
    { id: 17, kind: "features", count: tiles.features.length },
    { id: 17, kind: "done", tileVersion: tiles.tileVersion, built: expected },
  ]);

  const roadless = { ...tiles, features: tiles.features.filter((feature) => feature.layer !== "transportation") };
  const refused = buildTileCity(roadless, center);
  expect(refused).toMatchObject({ ok: false, kind: "unsupported", reason: expect.stringContaining("no drivable roads") });
  post.mockClear();
  await handleCityBuild(message, post, async () => roadless);
  expect(post).toHaveBeenLastCalledWith({ id: 17, kind: "done", tileVersion: tiles.tileVersion, built: refused });

  post.mockClear();
  await handleCityBuild(message, post, async () => { throw new Error("offline"); });
  expect(post.mock.calls.flat()).toEqual([{ id: 17, kind: "failed", message: "offline" }]);
});

it("WRECK-T32: a live city load builds through the worker, keeps its progress lines and caches the result", async () => {
  let releaseEast!: () => void;
  const eastReady = new Promise<void>((resolve) => { releaseEast = resolve; });
  const worker = fakeWorker((message, post) => {
    void handleCityBuild(message, post, async ({ center }) => {
      if (center.lon === east.lon) await eastReady;
      return tileSet(center);
    });
  });
  const makeWorker = vi.fn(() => worker);
  const prepare = createOffThreadCityBuild(makeWorker);
  const report = vi.fn();
  const fetchTiles = vi.spyOn(liveTiles, "fetchTileFeatures");
  const cache = createMemoryStore();
  const tiles = tileSet(center);
  const deps = { cache, now: () => Date.parse(tiles.retrievedAt), fetchTiles, prepare: (request: CityBuildMessage["request"]) => prepare(request, report) };

  try {
    expect(makeWorker).not.toHaveBeenCalled();
    const result = await loadLiveCity(point, deps);
    const expected = buildTileCity(tiles, center);
    expect(expected.ok).toBe(true);
    if (!expected.ok) throw new Error(expected.reason);
    expect(result).toEqual({ ok: true, city: expected.city, from: "network", stats: expected.stats, notes: [] });
    expect(worker.postMessage).toHaveBeenCalledWith({ id: expect.any(Number), request: requestAt(center) });
    expect(report.mock.calls.flat()).toEqual(["Looking up the streets, buildings and sights here. The next visit starts at once.", `Building the city from ${tiles.features.length} map features…`]);
    expect(await cache.get(versionedKey(cityCacheKey(center), tiles.tileVersion))).toEqual({
      kind: "city", tileVersion: tiles.tileVersion, city: expected.city,
    });

    expect(await loadLiveCity(point, deps)).toMatchObject({ ok: true, city: expected.city, from: "cache" });
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledTimes(2);

    const eastJob = prepare(requestAt(east), vi.fn());
    const northJob = prepare(requestAt(north), vi.fn());
    expect(await northJob).toEqual({ tileVersion: tiles.tileVersion, built: buildTileCity(tileSet(north), north) });
    releaseEast();
    expect(await eastJob).toEqual({ tileVersion: tiles.tileVersion, built: buildTileCity(tileSet(east), east) });
    expect(makeWorker).toHaveBeenCalledTimes(1);
    expect(fetchTiles).not.toHaveBeenCalled();
  } finally {
    fetchTiles.mockRestore();
  }
});

it("WRECK-T32: a city still builds on the main thread when no worker starts or the worker fails", async () => {
  const fetchTiles = vi.spyOn(liveTiles, "fetchTileFeatures").mockImplementation(async ({ center }) => tileSet(center));
  const expectedAt = (point: LatLon) => ({ tileVersion: tileSet(point).tileVersion, built: buildTileCity(tileSet(point), point) });

  try {
    vi.stubGlobal("Worker", undefined);
    const noWorker = createOffThreadCityBuild();
    const report = vi.fn();
    expect(await noWorker(requestAt(center), report)).toEqual(expectedAt(center));
    expect(report.mock.calls.flat()).toEqual(["Looking up the streets, buildings and sights here. The next visit starts at once.", "Building the city from 4 map features…"]);

    const cannotStart = vi.fn(() => { throw new Error("worker blocked"); });
    const buildWithoutWorker = createOffThreadCityBuild(cannotStart);
    expect(await buildWithoutWorker(requestAt(center), vi.fn())).toEqual(expectedAt(center));
    expect(cannotStart).toHaveBeenCalledTimes(1);

    for (const event of ["error", "messageerror"]) {
      const worker = fakeWorker(() => undefined);
      const makeWorker = vi.fn(() => worker);
      const build = createOffThreadCityBuild(makeWorker);
      const pending = [build(requestAt(center), vi.fn()), build(requestAt(east), vi.fn())];
      worker.dispatchEvent(new Event(event));
      expect(await Promise.all(pending)).toEqual([expectedAt(center), expectedAt(east)]);
      expect(await build(requestAt(north), vi.fn())).toEqual(expectedAt(north));
      expect(worker.postMessage).toHaveBeenCalledTimes(2);
      expect(worker.terminate).toHaveBeenCalledTimes(1);
      expect(makeWorker).toHaveBeenCalledTimes(1);
    }

    fetchTiles.mockClear();
    const worker = fakeWorker((message, post) => {
      void handleCityBuild(message, post, async () => { throw new Error("bad tile"); });
    });
    const build = createOffThreadCityBuild(() => worker);
    expect(await loadLiveCity(point, { prepare: (request) => build(request, vi.fn()) })).toEqual({
      ok: false, kind: "retryable", reason: "The live map tiles could not be fetched (bad tile).",
      fallback: "pinned-midtown", notes: [],
    });
    expect(fetchTiles).not.toHaveBeenCalled();
    expect(worker.terminate).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    fetchTiles.mockRestore();
  }
});

it("WRECK-T32: starting World Drive sends the selected square to the browser worker", async () => {
  const fetchTiles = vi.spyOn(liveTiles, "fetchTileFeatures").mockImplementation(async ({ center }) => ({
    ...tileSet(center), features: [],
  }));
  const worker = fakeWorker((message, post) => { void handleCityBuild(message, post); });
  const WorkerConstructor = vi.fn(function (_url: URL, _options: WorkerOptions) { return worker; });
  vi.stubGlobal("Worker", WorkerConstructor);
  const createMap = async () => ({ show: () => undefined, destroy: () => undefined });

  try {
    render(createElement(App, { createMap }));
    expect(WorkerConstructor).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "World Drive" }));
    expect((await screen.findByRole("alert")).textContent).toContain("no drivable roads");
    const request = requestAt(roundPoint(MIDTOWN));
    expect(WorkerConstructor).toHaveBeenCalledTimes(1);
    expect(WorkerConstructor).toHaveBeenCalledWith(expect.any(URL), { type: "module" });
    expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({ id: expect.any(Number), request });
    expect(fetchTiles).toHaveBeenCalledExactlyOnceWith(request);
  } finally {
    cleanup();
    vi.unstubAllGlobals();
    fetchTiles.mockRestore();
  }
});
