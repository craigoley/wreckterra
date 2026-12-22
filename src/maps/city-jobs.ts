/**
 * City jobs: one in-flight city build per place.
 *
 * INVARIANT one-build-per-place: while a build for a rounded point (`cityCacheKey`) is running, every
 * request for that point gets the same promise, so Cancel then Play or a double press never starts a
 * second tile fetch (OpenFreeMap asks for at most four parallel requests). A cancelled flow simply
 * ignores the result. A finished or failed job is forgotten; the device cache serves repeats.
 */
import { cityCacheKey, type LatLon } from "./city-cache";
import type { LiveCityOutcome } from "./tile-city";

export type CityLoader = (point: LatLon, report: (message: string) => void) => Promise<LiveCityOutcome>;

interface Job {
  promise: Promise<LiveCityOutcome>;
  reporters: Set<(message: string) => void>;
  last: string | null;
}

/** Wrap a loader so concurrent requests for one place share one build and every caller sees its progress. */
export function createCityJobs(load: CityLoader): CityLoader {
  const running = new Map<string, Job>();
  return (point, report) => {
    const key = cityCacheKey(point);
    const existing = running.get(key);
    if (existing) {
      existing.reporters.add(report);
      if (existing.last !== null) report(existing.last);
      return existing.promise;
    }
    const job: Job = { promise: Promise.resolve(null as never), reporters: new Set([report]), last: null };
    const broadcast = (message: string) => {
      job.last = message;
      for (const reporter of job.reporters) reporter(message);
    };
    const forget = () => { if (running.get(key) === job) running.delete(key); };
    // A loader that throws synchronously still becomes a rejected promise and is forgotten.
    job.promise = new Promise<LiveCityOutcome>((resolve) => resolve(load(point, broadcast)));
    job.promise.then(forget, forget);
    running.set(key, job);
    return job.promise;
  };
}
