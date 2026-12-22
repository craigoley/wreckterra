import { describe, expect, it, vi } from "vitest";
import { createCityJobs } from "../../src/maps/city-jobs";
import { loadLiveCity, type LiveCityOutcome, type TileSet } from "../../src/maps/tile-city";
import type { CityData } from "../../src/maps/city-compiler";

const done = (tag: string): LiveCityOutcome => ({ ok: true, city: { tag } as unknown as CityData, from: "network", stats: null, notes: [] });

function deferred() {
  let resolve!: (outcome: LiveCityOutcome) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<LiveCityOutcome>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("city jobs", () => {
  it("WRECK-T22: concurrent requests for one place share one build", async () => {
    const gates: ReturnType<typeof deferred>[] = [];
    const reports: Record<string, ((message: string) => void)[]> = {};
    const load = vi.fn((point: { lat: number; lon: number }, report: (message: string) => void) => {
      const gate = deferred();
      gates.push(gate);
      reports[`${point.lat},${point.lon}`] = [...(reports[`${point.lat},${point.lon}`] ?? []), report];
      return gate.promise;
    });
    const jobs = createCityJobs(load);

    const first: string[] = [];
    const second: string[] = [];
    const a = jobs({ lat: 48.8566, lon: 2.3522 }, (m) => first.push(m));
    // A nearby pick that rounds to the same point joins the same build, and hears what it reports.
    const b = jobs({ lat: 48.85661, lon: 2.35219 }, (m) => second.push(m));
    expect(load).toHaveBeenCalledTimes(1);
    expect(b).toBe(a);
    // The loader's one reporter reaches every caller.
    reports["48.8566,2.3522"]![0]!("Fetching map tiles…");
    expect(first).toEqual(["Fetching map tiles…"]);
    expect(second).toEqual(["Fetching map tiles…"]);

    // A different place builds separately.
    const other = jobs({ lat: 35.6595, lon: 139.7005 }, () => undefined);
    expect(load).toHaveBeenCalledTimes(2);
    expect(other).not.toBe(a);

    const outcome = done("paris");
    gates[0]!.resolve(outcome);
    expect(await a).toBe(outcome);
    expect(await b).toBe(outcome);
    gates[1]!.resolve(done("tokyo"));
    await other;

    // The job is forgotten once finished: the next request runs a new load.
    const again = jobs({ lat: 48.8566, lon: 2.3522 }, () => undefined);
    expect(load).toHaveBeenCalledTimes(3);
    gates[2]!.resolve(done("paris-2"));
    await again;

    // A failed job is forgotten too, and every waiter sees the failure.
    const c = jobs({ lat: 1, lon: 1 }, () => undefined);
    const d = jobs({ lat: 1, lon: 1 }, () => undefined);
    expect(load).toHaveBeenCalledTimes(4);
    gates[3]!.reject(new Error("boom"));
    await expect(c).rejects.toThrow("boom");
    await expect(d).rejects.toThrow("boom");
    const retry = jobs({ lat: 1, lon: 1 }, () => undefined);
    expect(load).toHaveBeenCalledTimes(5);
    gates[4]!.resolve(done("ok"));
    await retry;
  });

  it("WRECK-T22: an unsupported place is told apart from a retryable failure", async () => {
    const empty: TileSet = { tileVersion: "v1", retrievedAt: "2026-01-01T00:00:00Z", tileUrl: "https://example.test/{z}/{x}/{y}", features: [] };
    const noRoads = await loadLiveCity({ lat: 48.8566, lon: 2.3522 }, { fetchTiles: async () => empty });
    expect(noRoads.ok).toBe(false);
    if (!noRoads.ok) expect(noRoads.kind).toBe("unsupported");

    const offline = await loadLiveCity({ lat: 48.8566, lon: 2.3522 }, { fetchTiles: async () => { throw new Error("timed out"); } });
    expect(offline.ok).toBe(false);
    if (!offline.ok) {
      expect(offline.kind).toBe("retryable");
      expect(offline.reason).toContain("timed out");
    }

    const fetchTiles = vi.fn(async () => empty);
    const polar = await loadLiveCity({ lat: 80, lon: 10 }, { fetchTiles });
    expect(polar.ok === false && polar.kind).toBe("unsupported");
    const nowhere = await loadLiveCity({ lat: Number.NaN, lon: 0 }, { fetchTiles });
    expect(nowhere.ok === false && nowhere.kind).toBe("unsupported");
    expect(fetchTiles).not.toHaveBeenCalled();
  });
});
