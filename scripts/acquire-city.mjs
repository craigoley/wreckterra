#!/usr/bin/env node
// Developer-time acquisition of one pinned tour city. Production never calls a map data server.
//
//   node scripts/acquire-city.mjs <id>                            download from Overpass, pin it, compile city.json
//   node scripts/acquire-city.mjs <id> --from-extract <cut.json>  pin a square cut from a public OSM extract instead
//   node scripts/acquire-city.mjs <id> --compile-only             recompile city.json from the pinned source
//   add --skip-invalid to drop (and record) ways with bad geometry
//
// <id> is a tour city in src/maps/pinned-cities.ts. The square is the one its live city covers.
// scripts/cut-city-extract.py makes <cut.json>. There is no synthetic stand-in: a city that cannot be
// acquired is not pinned.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runnerImport } from "vite";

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
const origin = { lat: city.lat, lon: city.lon };
const box = squareBox(origin, LIVE_HALF_SIZE_M);
const area = `${box.south},${box.west},${box.north},${box.east}`;
const URL = "https://overpass-api.de/api/interpreter";
const QUERY = `[out:json][timeout:90];
(
  way["building"](${area});
  way["highway"](${area});
  way["leisure"="park"](${area});
  node["natural"="tree"](${area});
);
out body;
>;
out skel qt;`;

const sha256 = (elements) => createHash("sha256").update(JSON.stringify(elements)).digest("hex");

/** Pin the elements with their receipt, one element per line so the file stays reviewable. */
function pin(elements, receipt) {
  const kept = elements
    .filter((e) => e.type === "node" || e.type === "way")
    .sort((a, b) => (a.type === b.type ? a.id - b.id : a.type === "node" ? -1 : 1));
  if (!kept.some((e) => e.type === "way")) throw new Error("the source holds no ways; refusing to pin an empty snapshot");
  const header = { kind: "openstreetmap", ...receipt, sha256: sha256(kept), bbox: box, origin };
  mkdirSync(dir, { recursive: true });
  writeFileSync(sourcePath, `{\n  "wreckterra": ${JSON.stringify(header)},\n  "elements": [\n${kept.map((e) => `    ${JSON.stringify(e)}`).join(",\n")}\n  ]\n}\n`);
  console.log(`pinned ${kept.length} elements, sha256 ${header.sha256}`);
}

async function fromOverpass() {
  // Overpass refuses requests without a User-Agent (406); send a generic one that names no person.
  const response = await fetch(URL, {
    method: "POST",
    headers: { "User-Agent": "wreckterra-map-acquire/1.0", Accept: "application/json" },
    body: new URLSearchParams({ data: QUERY }),
  });
  if (!response.ok) throw new Error(`Overpass answered ${response.status} ${response.statusText}`);
  const body = await response.json();
  pin(body.elements ?? [], {
    url: URL,
    query: QUERY,
    retrievedAt: new Date().toISOString().slice(0, 10),
    note: `Overpass osm3s timestamp: ${body.osm3s?.timestamp_osm_base ?? "unknown"}`,
  });
}

function fromExtract(path) {
  const { source, elements } = JSON.parse(readFileSync(path, "utf8"));
  const same = ["south", "west", "north", "east"].every((side) => Math.abs(source.bbox[side] - box[side]) < 1e-9);
  if (!same) throw new Error(`the extract was cut for ${JSON.stringify(source.bbox)}, not for ${city.id}'s square ${area}`);
  pin(elements, {
    url: source.url,
    query: QUERY,
    retrievedAt: source.retrievedAt,
    note: `Cut from the public extract at the URL (SHA-256 ${source.extractSha256}, data timestamp ${source.dataTimestamp}) by scripts/cut-city-extract.py, which selects what the query selects.`,
  });
}

function compile(options) {
  const snapshot = JSON.parse(readFileSync(sourcePath, "utf8"));
  const actual = sha256(snapshot.elements);
  if (actual !== snapshot.wreckterra.sha256) throw new Error(`source.osm.json does not match its pinned SHA-256 (${actual})`);
  const compiled = limitToPlaySquare(compileCity(snapshot, options));
  writeFileSync(resolve(dir, "city.json"), serializeCity(compiled));
  console.log(`compiled ${compiled.buildings.length} buildings, ${compiled.roads.length} roads, ${compiled.spawns.length} spawns; rejected ${compiled.rejected.length}`);
}

const extract = args.indexOf("--from-extract");
if (extract >= 0) fromExtract(args[extract + 1]);
else if (!args.includes("--compile-only")) await fromOverpass();
compile({ invalid: args.includes("--skip-invalid") ? "skip" : "throw" });
