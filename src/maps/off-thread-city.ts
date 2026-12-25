import type { CityBuildReply } from "./city-build.worker";
import type { PreparedTileCity, TileRequest } from "./tile-city";

type CityWorker = Pick<Worker, "addEventListener" | "postMessage" | "terminate">;
type Report = (message: string) => void;

interface PendingBuild {
  report: Report;
  resolve: (result: PreparedTileCity) => void;
  reject: (error: Error) => void;
  retryOnMainThread: () => void;
}

function reportFeatures(report: Report, count: number): void {
  report(`Building the city from ${count} map features…`);
}

async function buildOnMainThread(request: TileRequest, report: Report, waiting?: Promise<void>): Promise<PreparedTileCity> {
  const [{ fetchTileFeatures }, { buildTileCity }] = await Promise.all([import("./live-tiles"), import("./build-tile-city")]);
  const tiles = await (waiting ? fetchTileFeatures(request, { waiting }) : fetchTileFeatures(request));
  reportFeatures(report, tiles.features.length);
  return { tileVersion: tiles.tileVersion, built: buildTileCity(tiles, request.center) };
}

function makeCityWorker(): CityWorker | null {
  if (typeof Worker === "undefined") return null;
  return new Worker(new URL("./city-build.worker.ts", import.meta.url), { type: "module" });
}

/** Reuse one worker until it fails, then finish waiting and future builds on the main thread. */
export function createOffThreadCityBuild(makeWorker: () => CityWorker | null = makeCityWorker) {
  // Undefined delays creation until a cache miss. Null records a disabled worker.
  let worker: CityWorker | null | undefined;
  let nextId = 0;
  const pending = new Map<number, PendingBuild>();

  function onReply({ data }: MessageEvent<CityBuildReply>): void {
    const job = pending.get(data.id);
    if (!job) return;
    if (data.kind === "features") {
      reportFeatures(job.report, data.count);
      return;
    }
    pending.delete(data.id);
    if (data.kind === "failed") job.reject(new Error(data.message));
    else job.resolve({ tileVersion: data.tileVersion, built: data.built });
  }

  function disableWorker(): void {
    const failed = worker;
    worker = null;
    failed?.terminate();
    for (const job of pending.values()) job.retryOnMainThread();
    pending.clear();
  }

  function startWorker(): void {
    if (worker !== undefined) return;
    try {
      worker = makeWorker();
      worker?.addEventListener("message", onReply);
      worker?.addEventListener("error", disableWorker);
      worker?.addEventListener("messageerror", disableWorker);
    } catch {
      // A browser can expose Worker but block its creation.
      disableWorker();
    }
  }

  const build = async (request: TileRequest, report: Report, waiting?: Promise<void>): Promise<PreparedTileCity> => {
    startWorker();
    report("Looking up the streets, buildings and sights here. The next visit starts at once.");
    const active = worker;
    if (!active) return buildOnMainThread(request, report, waiting);

    const id = ++nextId;
    return new Promise<PreparedTileCity>((resolve, reject) => {
      pending.set(id, {
        report, resolve, reject,
        retryOnMainThread: () => { void buildOnMainThread(request, report, waiting).then(resolve, reject); },
      });
      try {
        active.postMessage(waiting ? { id, request, ahead: true } : { id, request });
        void waiting?.then(() => { if (pending.has(id) && worker === active) active.postMessage({ id, hurry: true }); });
      } catch {
        // Treat a synchronous delivery failure like the worker's error events.
        disableWorker();
      }
    });
  };

  /** Start the worker and let it look up its map files, because a player is about to pick a place. Once is enough. */
  let ready = false;
  const getReady = (): void => {
    if (ready) return;
    ready = true;
    startWorker();
    worker?.postMessage({ ready: true });
  };

  return Object.assign(build, { getReady });
}
