import { fetchTileFeatures } from "./live-tiles";
import { buildTileCity, type PreparedTileCity, type TileRequest } from "./tile-city";

export interface CityBuildMessage { id: number; request: TileRequest }

export type CityBuildReply =
  | { id: number; kind: "features"; count: number }
  | ({ id: number; kind: "done" } & PreparedTileCity)
  | { id: number; kind: "failed"; message: string };

export async function handleCityBuild(
  { id, request }: CityBuildMessage,
  post: (reply: CityBuildReply) => void,
  fetchTiles = fetchTileFeatures,
): Promise<void> {
  try {
    const tiles = await fetchTiles(request);
    post({ id, kind: "features", count: tiles.features.length });
    const built = buildTileCity(tiles, request.center);
    post({ id, kind: "done", tileVersion: tiles.tileVersion, built });
  } catch (error) {
    post({ id, kind: "failed", message: error instanceof Error ? error.message : String(error) });
  }
}

if (typeof window === "undefined" && typeof self !== "undefined" && typeof self.postMessage === "function") {
  self.addEventListener("message", (event: MessageEvent<CityBuildMessage>) => {
    void handleCityBuild(event.data, (reply) => self.postMessage(reply));
  });
}
