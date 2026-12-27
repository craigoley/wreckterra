/**
 * Keeps the maps of one real place in tests/places, as the map servers answer the game today, so that tests and the
 * player in e2e/play can use a real place without asking those servers.
 *
 * Run by hand only: `npm run keep-place -- <file name> <lat> <lon> "<name>"`. OpenFreeMap's terms allow a download that a
 * person starts and no automatic collecting (https://openfreemap.org/tos/), so nothing scheduled may run this.
 */
import { writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { runnerImport } from "vite";

const [id, lat, lon, name] = process.argv.slice(2);
const center = { lat: Number(lat), lon: Number(lon) };
if (process.env.CI || !/^[a-z-]+$/.test(id ?? "") || !lat || !lon || !Number.isFinite(center.lat) || !Number.isFinite(center.lon) || !name) {
  console.error('Usage, by hand: npm run keep-place -- <file-name> <lat> <lon> "<name>"');
  process.exit(1);
}
const load = async (path) => (await runnerImport(path, { configFile: false, logLevel: "error" })).module;
const { fetchTileFeatures } = await load("./src/maps/live-tiles.ts");
const { LIVE_HALF_SIZE_M } = await load("./src/maps/tile-city.ts");

const answers = [];
const parts = [];
let at = 0;
const keeping = async (url, init) => {
  const response = await fetch(url, { ...init, headers: { ...init?.headers, "User-Agent": "wreckterra-keep-place/1" } });
  const body = Buffer.from(await response.arrayBuffer());
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  answers.push({ url: String(url), range: new Headers(init?.headers).get("range"), status: response.status, type: response.headers.get("content-type") ?? "", at, length: body.length });
  parts.push(body);
  at += body.length;
  return new Response(body, { status: response.status, headers: response.headers });
};
// Never "waiting" for a player, so both kinds of detail are read to the end.
const tiles = await fetchTileFeatures({ center, halfSizeM: LIVE_HALF_SIZE_M }, { fetchImpl: keeping, waiting: new Promise(() => {}) });
if (!tiles.detail || !tiles.scenery) throw new Error("the detail could not be read; try again");
writeFileSync(`tests/places/${id}.json`, `${JSON.stringify({ name, center, readOn: tiles.retrievedAt, answers }, null, 1)}\n`);
writeFileSync(`tests/places/${id}.bin.gz`, gzipSync(Buffer.concat(parts), { level: 9 }));
console.log(`${name}: ${answers.length} answers, ${Math.round(at / 1024)} KB`);
process.exit();
