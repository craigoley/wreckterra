import { fetchTileFeatures } from "./live-tiles";
import { buildTileCity, type PreparedTileCity, type TileRequest } from "./tile-city";

/** `ahead` marks a build nobody waits for yet; a CityHurryMessage follows when a player does. */
export interface CityBuildMessage { id: number; request: TileRequest; ahead?: boolean }
export interface CityHurryMessage { id: number; hurry: true }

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
  const ahead = new Map<number, () => void>();
  self.addEventListener("message", ({ data }: MessageEvent<CityBuildMessage | CityHurryMessage>) => {
    if ("hurry" in data) { ahead.get(data.id)?.(); return; }
    const waiting = data.ahead ? new Promise<void>((resolve) => { ahead.set(data.id, resolve); }) : undefined;
    void handleCityBuild(data, (reply) => self.postMessage(reply), undefined, waiting).then(() => ahead.delete(data.id));
  });
}
