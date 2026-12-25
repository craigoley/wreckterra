import { expect, it, vi } from "vitest";
import type { LatLon } from "../../src/maps/city-cache";
import { createCityJobs } from "../../src/maps/city-jobs";
import { loadLiveCity, type LiveCityOutcome, type TileSet } from "../../src/maps/tile-city";

const point = { lat: 40.76435, lon: -73.973 };
const emptyTiles: TileSet = {
  tileVersion: "test",
  retrievedAt: "2026-12-22T00:00:00.000Z",
  tileUrl: "https://example.test/{z}/{x}/{y}.pbf",
  features: [],
};

it("WRECK-T22: concurrent requests for one place share one build", async () => {
  const outcome = await loadLiveCity(point, { fetchTiles: async () => emptyTiles });
  const builds: { report(message: string): void; finish(result: LiveCityOutcome): void; fail(error: Error): void }[] = [];
  const load = vi.fn((_point: LatLon, report: (message: string) => void) =>
    new Promise<LiveCityOutcome>((finish, fail) => builds.push({ report, finish, fail })));
  const request = createCityJobs(load);
  const firstReporter = vi.fn();
  const secondReporter = vi.fn();
  const first = request(point, firstReporter);
  builds[0]!.report("Fetching");
  const second = request({ ...point, lat: 40.7644 }, secondReporter);
  expect(first).toBe(second);
  expect(load).toHaveBeenCalledTimes(1);
  expect(secondReporter).toHaveBeenCalledWith("Fetching");

  const other = request({ lat: 51.5, lon: 0 }, vi.fn());
  expect(other).not.toBe(first);
  expect(load).toHaveBeenCalledTimes(2);
  builds[0]!.report("Compiling");
  expect(firstReporter.mock.calls).toEqual([["Fetching"], ["Compiling"]]);
  expect(secondReporter.mock.calls).toEqual(firstReporter.mock.calls);
  builds[0]!.finish(outcome);
  builds[1]!.finish(outcome);
  await expect(Promise.all([first, second, other])).resolves.toEqual([outcome, outcome, outcome]);

  const retry = request(point, vi.fn());
  expect(load).toHaveBeenCalledTimes(3);
  builds[2]!.fail(new Error("offline"));
  await expect(retry).rejects.toThrow("offline");
  const afterRejection = request(point, vi.fn());
  expect(load).toHaveBeenCalledTimes(4);
  builds[3]!.finish(outcome);
  await expect(afterRejection).resolves.toBe(outcome);
});

it("WRECK-T22: an unsupported place is told apart from a retryable failure", async () => {
  const empty = await loadLiveCity(point, { fetchTiles: async () => emptyTiles });
  expect(empty).toMatchObject({ ok: false, kind: "unsupported", reason: expect.stringContaining("no drivable roads") });

  // A decoded footprint can reach the compiler and still be discarded for being smaller than 1 m².
  const { lat, lon } = point;
  const d = 0.000003;
  const tinyBuilding: TileSet = {
    ...emptyTiles,
    features: [{
      layer: "building", geometry: "Polygon", properties: {},
      parts: [[[lon, lat], [lon + d, lat], [lon + d, lat + d], [lon, lat + d], [lon, lat]]],
    }],
  };
  const roadless = await loadLiveCity(point, { fetchTiles: async () => tinyBuilding });
  expect(roadless).toMatchObject({ ok: false, kind: "unsupported" });
  expect(roadless).not.toHaveProperty("city");

  const offline = await loadLiveCity(point, { fetchTiles: async () => { throw new Error("network unavailable"); } });
  expect(offline).toMatchObject({ ok: false, kind: "retryable", reason: expect.stringContaining("network unavailable") });
  expect(offline).not.toHaveProperty("city");
});

it("a place built ahead is the build Play waits for, and Play tells it to hurry", async () => {
  const outcome = await loadLiveCity(point, { fetchTiles: async () => emptyTiles });
  let finish!: (result: LiveCityOutcome) => void;
  const hurried = vi.fn();
  const load = vi.fn((_point: LatLon, _report: (message: string) => void, waiting?: Promise<void>) => {
    void waiting?.then(hurried);
    return new Promise<LiveCityOutcome>((resolve) => { finish = resolve; });
  });
  const request = createCityJobs(load);
  const ahead = request(point, vi.fn(), true);
  await Promise.resolve();
  expect(load.mock.calls[0]![2]).toBeInstanceOf(Promise);
  expect(hurried).not.toHaveBeenCalled();
  const played = request(point, vi.fn());
  expect(played).toBe(ahead);
  await Promise.resolve();
  expect(hurried).toHaveBeenCalledTimes(1);
  finish(outcome);
  await expect(played).resolves.toBe(outcome);
  void request(point, vi.fn());
  expect(load.mock.calls[1]![2]).toBeUndefined();
});
