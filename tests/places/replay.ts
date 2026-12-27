import { readdirSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import type { LatLon } from "../../src/maps/city-cache";

/** One answer of a map server, as kept by scripts/keep-place.mjs. The bytes lie in the .bin file. */
interface Kept { url: string; range: string | null; status: number; type: string; at: number; length: number }
export interface KeptPlace { name: string; center: LatLon; readOn: string; answers: Kept[]; bytes: Buffer }
interface Answer { status: number; type: string; body: Buffer }

const FOLDER = "tests/places/";

/** The real places whose maps are kept in this folder. See NOTICE.txt there for the sources and the licence. */
export const keptPlaces = (): KeptPlace[] =>
  readdirSync(FOLDER).filter((file) => file.endsWith(".json")).sort().map((file) => ({
    ...(JSON.parse(readFileSync(FOLDER + file, "utf8")) as Omit<KeptPlace, "bytes">),
    bytes: gunzipSync(readFileSync(FOLDER + file.replace(/json$/, "bin.gz"))),
  }));

/** What the map servers answered when the place was kept, or null for anything else. */
export function answerOf(place: KeptPlace, url: string, range: string | null): Answer | null {
  const kept = place.answers.find((answer) => answer.url === url && answer.range === range);
  return kept ? { status: kept.status, type: kept.type, body: place.bytes.subarray(kept.at, kept.at + kept.length) } : null;
}

/** A fetch that knows only this place, so nothing reaches a map server. */
export const fetchFrom = (place: KeptPlace): typeof fetch => async (input, init) => {
  const found = answerOf(place, String(input), new Headers(init?.headers).get("range"));
  if (!found) throw new Error(`${place.name} was kept without ${String(input)}; keep it again with npm run keep-place`);
  return new Response(new Uint8Array(found.body), { status: found.status, headers: { "content-type": found.type } });
};
