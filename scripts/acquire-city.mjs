#!/usr/bin/env node
// Developer-time acquisition of one pinned tour city. Production never calls a map data server.
//
//   node scripts/acquire-city.mjs <id>                            download from Overpass, pin it, compile city.json
//   node scripts/acquire-city.mjs <id> --from-extract <cut.json>  pin a square cut from a public OSM extract instead
//   node scripts/acquire-city.mjs <id> --compile-only           recompile city.json from the pinned sources
//   add --railways or --railways-from-extract <cut.json> to refresh only the railway snapshot
//   add --server <url> to ask an Overpass mirror instead of the main server
//   add --skip-invalid to drop (and record) ways with bad geometry
//
// <id> is a tour city in src/maps/pinned-cities.ts. The square is the one its live city covers.
// scripts/cut-city-extract.py makes <cut.json>. There is no synthetic stand-in: a city that cannot be
// acquired is not pinned.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runnerImport } from "vite";
import { askOverpass, overpassServer, railSelection, readExtract, selection, tidy } from "./osm-selection.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// The game's own modules, loaded the way the app resolves them, so the square cannot drift from the live one.
const load = async (path) => (await runnerImport(resolve(root, path), { root, configFile: false, logLevel: "error" })).module;
const { PINNED_CITIES } = await load("src/maps/pinned-cities.ts");
const { LIVE_HALF_SIZE_M, limitToPlaySquare, squareBox } = await load("src/maps/tile-city.ts");
const { compileCity, serializeCity } = await load("src/maps/city-compiler.ts");

const args = process.argv.slice(2);
const id = args[0];
const tourCities = PINNED_CITIES.filter((c) => c.id !== "midtown");
const city = tourCities.find((c) => c.id === id);
if (!city) throw new Error(`name a tour city: ${tourCities.map((c) => c.id).join(", ")}`);

const dir = resolve(root, "public/maps", city.id);
const sourcePath = resolve(dir, "source.osm.json");
const railwaysPath = resolve(dir, "railways.osm.json");
const origin = { lat: city.lat, lon: city.lon };
const box = squareBox(origin, LIVE_HALF_SIZE_M);
const area = `${box.south},${box.west},${box.north},${box.east}`;
const SERVER = overpassServer(args);
const extract = args.indexOf("--from-extract");
const railExtract = args.indexOf("--railways-from-extract");
const railwayOnly = railExtract >= 0 || args.includes("--railways");
const QUERY = railwayOnly ? railSelection(area) : selection(area);
const pinPath = railwayOnly ? railwaysPath : sourcePath;
if (railwayOnly && extract >= 0) throw new Error("choose either a city refresh or a railway refresh");

const sha256 = (elements) => createHash("sha256").update(JSON.stringify(elements)).digest("hex");

/** Pin the elements with their receipt, one element per line so the file stays reviewable. */
function pin(elements, receipt) {
  let kept = tidy(elements);
  if (railwayOnly) {
    const ways = kept.filter((e) => e.type === "way");
    if (ways.some((e) => !/^(rail|subway|light_rail|monorail|tram)$/.test(e.tags?.railway))) {
      throw new Error("the railway snapshot contains other ways; cut the extract with --railways");
    }
    const refs = new Set(ways.flatMap((e) => e.nodes));
    kept = kept.filter((e) => e.type === "way" || (e.type === "node" && refs.has(e.id)));
    if (kept.length !== ways.length + refs.size) throw new Error("the railway snapshot is missing referenced nodes");
  } else if (!kept.some((e) => e.type === "way")) {
    throw new Error("the source holds no ways; refusing to pin an empty snapshot");
  }
  const header = { kind: "openstreetmap", ...receipt, sha256: sha256(kept), bbox: box, origin };
  mkdirSync(dir, { recursive: true });
  writeFileSync(pinPath, `{\n  "wreckterra": ${JSON.stringify(header)},\n  "elements": [\n${kept.map((e) => `    ${JSON.stringify(e)}`).join(",\n")}\n  ]\n}\n`);
  console.log(`pinned ${kept.length} elements, sha256 ${header.sha256}`);
}

async function fromOverpass() {
  const { elements, note } = await askOverpass(SERVER, QUERY);
  pin(elements, { url: SERVER, query: QUERY, retrievedAt: new Date().toISOString().slice(0, 10), note });
}

function fromExtract(path) {
  const cut = readExtract(path, box);
  pin(cut.elements, { ...cut.receipt, query: QUERY });
}

function readPin(path) {
  const snapshot = JSON.parse(readFileSync(path, "utf8"));
  const actual = sha256(snapshot.elements);
  if (actual !== snapshot.wreckterra.sha256) throw new Error(`${path} does not match its pinned SHA-256 (${actual})`);
  return snapshot;
}

function compile(options) {
  const snapshot = readPin(sourcePath);
  const railways = existsSync(railwaysPath) ? { railways: readPin(railwaysPath).elements } : {};
  // Heights that the map does not state: measured by scripts/measure-heights.py, or published by the designers.
  const { heights } = JSON.parse(readFileSync(resolve(dir, "heights.json"), "utf8"));
  const compiled = limitToPlaySquare(compileCity(snapshot, { ...options, heights, ...railways }));
  writeFileSync(resolve(dir, "city.json"), serializeCity(compiled));
  const railCount = (compiled.railways ? `, ${compiled.railways.length} elevated railways` : "") + (compiled.streetRails ? `, ${compiled.streetRails.length} street rails` : "");
  console.log(`compiled ${compiled.buildings.length} buildings, ${compiled.roads.length} roads, ${compiled.spawns.length} spawns${railCount}; rejected ${compiled.rejected.length}`);
}

const cut = railwayOnly ? railExtract : extract;
if (cut >= 0) fromExtract(args[cut + 1]);
else if (!args.includes("--compile-only")) await fromOverpass();
compile({ invalid: args.includes("--skip-invalid") ? "skip" : "throw" });
