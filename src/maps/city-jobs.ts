import { cityCacheKey, type LatLon } from "./city-cache";
import { liveCityPointProblem, type LiveCityOutcome } from "./tile-city";

type Report = (message: string) => void;
/**
 * `waiting` is given for a build that starts before anyone waits for it, and settles when a player does. Without it, a
 * player waits from the start.
 */
type CityLoader = (point: LatLon, report: Report, waiting?: Promise<void>) => Promise<LiveCityOutcome>;
/** With `ahead`, the place is only likely to be played next: build it, but nobody is waiting yet. */
type CityRequest = (point: LatLon, report: Report, ahead?: boolean) => Promise<LiveCityOutcome>;

interface CityJob {
  promise: Promise<LiveCityOutcome>;
  reporters: Set<Report>;
  latest: string | undefined;
  hurry(): void;
}

/** Share unfinished builds, leaving completed cities to the device cache. */
export function createCityJobs(load: CityLoader): CityRequest {
  const running = new Map<string, CityJob>();

  return (point, report, ahead = false) => {
    // A point just beyond the coverage boundary can round to the same key as a playable point.
    const key = `${liveCityPointProblem(point) ? "unsupported:" : ""}${cityCacheKey(point)}`;
    const existing = running.get(key);
    if (existing) {
      existing.reporters.add(report);
      if (!ahead) existing.hurry();
      if (existing.latest !== undefined) report(existing.latest);
      return existing.promise;
    }

    const reporters = new Set([report]);
    const broadcast: Report = (message) => {
      job.latest = message;
      for (const listener of reporters) listener(message);
    };
    let hurry!: () => void;
    const waiting = new Promise<void>((resolve) => { hurry = resolve; });
    let start!: () => void;
    const promise = new Promise<LiveCityOutcome>((resolve, reject) => {
      start = () => {
        try {
          resolve(ahead ? load(point, broadcast, waiting) : load(point, broadcast));
        } catch (error) {
          reject(error);
        }
      };
    });
    const job: CityJob = { promise, reporters, latest: undefined, hurry };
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
