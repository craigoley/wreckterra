import { fetchTileFeatures, getReady } from "./live-tiles";
import { buildTileCity } from "./build-tile-city";
import type { PreparedTileCity, TileRequest } from "./tile-city";

/** `ahead` marks a build nobody waits for yet; a CityHurryMessage follows when a player does. */
export interface CityBuildMessage { id: number; request: TileRequest; ahead?: boolean }
export interface CityHurryMessage { id: number; hurry: true }
/** A player is about to pick a place. */
export interface CityReadyMessage { ready: true }

export type CityBuildReply =
  | { id: number; kind: "features"; count: number }
  | ({ id: number; kind: "done" } & PreparedTileCity)
  | { id: number; kind: "failed"; message: string };

export async function handleCityBuild(
  { id, request }: CityBuildMessage,
  post: (reply: CityBuildReply) => void,
  fetchTiles = fetchTileFeatures,
  waiting?: Promise<void>,
): Promise<void> {
  try {
    const tiles = await (waiting ? fetchTiles(request, { waiting }) : fetchTiles(request));
    post({ id, kind: "features", count: tiles.features.length });
    const built = buildTileCity(tiles, request.center);
    post({ id, kind: "done", tileVersion: tiles.tileVersion, built });
  } catch (error) {
    post({ id, kind: "failed", message: error instanceof Error ? error.message : String(error) });
  }
}

if (typeof window === "undefined" && typeof self !== "undefined" && typeof self.postMessage === "function") {
  const ahead = new Map<number, AbortController>();
  self.addEventListener("message", ({ data, origin }: MessageEvent<CityBuildMessage | CityHurryMessage | CityReadyMessage>) => {
    // Only the page that made this worker can write to it, and its messages carry no origin.
    if (origin !== "" && origin !== self.location.origin) return;
    if ("ready" in data) { void getReady(); return; }
    if ("hurry" in data) { ahead.get(data.id)?.abort(); return; }
    let waiting: Promise<void> | undefined;
    if (data.ahead) {
      const { signal } = ahead.set(data.id, new AbortController()).get(data.id)!;
      waiting = new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    }
    void handleCityBuild(data, (reply) => self.postMessage(reply), undefined, waiting).then(() => ahead.delete(data.id));
  });
}
