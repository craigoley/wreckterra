import { cityCacheKey, type LatLon } from "./city-cache";
import { liveCityPointProblem, type LiveCityOutcome } from "./tile-city";

type Report = (message: string) => void;
type CityLoader = (point: LatLon, report: Report) => Promise<LiveCityOutcome>;

interface CityJob {
  promise: Promise<LiveCityOutcome>;
  reporters: Set<Report>;
  latest: string | undefined;
}

/** Share unfinished builds, leaving completed cities to the device cache. */
export function createCityJobs(load: CityLoader): CityLoader {
  const running = new Map<string, CityJob>();

  return (point, report) => {
    // A point just beyond the coverage boundary can round to the same key as a playable point.
    const key = `${liveCityPointProblem(point) ? "unsupported:" : ""}${cityCacheKey(point)}`;
    const existing = running.get(key);
    if (existing) {
      existing.reporters.add(report);
      if (existing.latest !== undefined) report(existing.latest);
      return existing.promise;
    }

    const reporters = new Set([report]);
    const broadcast: Report = (message) => {
      job.latest = message;
      for (const listener of reporters) listener(message);
    };
    let start!: () => void;
    const promise = new Promise<LiveCityOutcome>((resolve, reject) => {
      start = () => {
        try {
          resolve(load(point, broadcast));
        } catch (error) {
          reject(error);
        }
      };
    });
    const job: CityJob = { promise, reporters, latest: undefined };
    const finish = () => {
      running.delete(key);
      reporters.clear();
    };
    running.set(key, job);
    promise.then(finish, finish);
    start();
    return promise;
  };
}
