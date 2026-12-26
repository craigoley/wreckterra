/**
 * Lists every kind of thing the maps hold at sample places around the world and how much of it the game draws, most
 * common first, so a kind at 0% is one the game does not draw yet. It is how the next kind of thing to draw is picked.
 * Whether a thing is drawn is asked of the game's own reader (src/maps/scenery-tiles.ts), so this list cannot fall
 * behind it. No kind is left out, however rare.
 *
 * Run by hand: `npm run map-gaps`. It reads a few files per place from Overture Maps, so it is no part of the tests.
 */
import { VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { runnerImport } from "vite";

const load = async (path) => (await runnerImport(path, { configFile: false, logLevel: "error" })).module;
const { readTheme } = await load("./src/maps/detail-tiles.ts");
const { decodeScenery } = await load("./src/maps/scenery-tiles.ts");
const { pointInRing, segmentsIntersect } = await load("./src/maps/city-compiler.ts");
const { LIVE_HALF_SIZE_M, squareBox, tilePointToLonLat } = await load("./src/maps/tile-city.ts");

/** Old and new, dense and empty, by a river, at the sea and on a plain, on five continents. */
const PLACES = {
  "White House": [38.8977, -77.0365], "Lincoln Memorial": [38.8893, -77.0502], "Fort Pitt": [40.4405, -80.0095], "Trafalgar Square": [51.508, -0.1281],
  "Place de la Concorde": [48.8656, 2.3212], "Charles Bridge": [50.0865, 14.4114], "Sydney Opera House": [-33.8588, 151.214], Copacabana: [-22.9711, -43.1822],
  "Gateway of India": [18.922, 72.8347], Nairobi: [-1.2864, 36.8172], "Senso-ji": [35.7148, 139.7967], "Oak Park": [41.885, -87.7845],
  "Bibury village": [51.7589, -1.8354], "Port of Hamburg": [53.5436, 9.9886], "Las Vegas Strip": [36.1127, -115.1728], "Tahrir Square": [30.0444, 31.2357],
};
/** The map tiles hold these too, and the game draws them from there (src/maps/build-tile-city.ts). Water in a pipe is not drawn. */
const FROM_MAP_TILES = /^(water\/(?!physical)|land_use\/park\/|land\/forest\/).*\(area\)$|^infrastructure\/(bridge\/bridge|pier\/pier) \(line\)$|^water\/(river|canal|stream)\/.* \(line\)$/;
const SHAPES = ["?", "point", "line", "area"];

/** Whether any of a shape lies in the square: a corner of it, a line that crosses it, or an area that holds it whole. */
function touches({ west, east, south, north }, parts, shape) {
  if (parts.flat().some(([x, y]) => x > west && x < east && y > south && y < north)) return true;
  const corners = [[west, south], [east, south], [east, north], [west, north]];
  if (parts.some((part) => part.slice(1).some((b, i) => corners.some((c, k) => segmentsIntersect(part[i], b, c, corners[(k + 1) % 4]))))) return true;
  // Inside a hole counts twice, once for the area and once for the hole.
  return shape === "area" && parts.filter((ring) => pointInRing([(west + east) / 2, (south + north) / 2], ring)).length % 2 === 1;
}

const kinds = new Map();
let placesRead = 0;
for (const [place, [lat, lon]] of Object.entries(PLACES)) {
  const box = squareBox({ lat, lon }, LIVE_HALF_SIZE_M);
  const read = await readTheme("base", 13, { center: { lat, lon }, halfSizeM: LIVE_HALF_SIZE_M }, { timeoutMs: 60_000 }, (bytes, tile) => {
    const drawn = new Set(decodeScenery(bytes, tile).map((f) => f.id));
    return Object.entries(new VectorTile(new PbfReader(bytes)).layers).flatMap(([name, layer]) => Array.from({ length: layer.length }, (_, i) => {
      const feature = layer.feature(i);
      const shape = SHAPES[feature.type];
      const parts = feature.loadGeometry().map((part) => part.map((p) => tilePointToLonLat(tile, p.x, p.y, layer.extent)));
      const { id, subtype, class: kind } = feature.properties;
      return touches(box, parts, shape) ? { id, kind: `${name}/${subtype}/${kind ?? "any"} (${shape})`, drawn: drawn.has(String(id)) } : null;
    }).filter(Boolean));
  });
  if (!read) { console.error(`${place}: the maps could not be read`); process.exitCode = 1; continue; }
  placesRead += 1;
  const seen = new Set();
  for (const { id, kind, drawn } of read.features) {
    if (seen.has(id)) continue;
    seen.add(id);
    const entry = kinds.get(kind) ?? { places: new Set(), count: 0, drawn: 0 };
    entry.places.add(place);
    entry.count += 1;
    if (drawn) entry.drawn += 1;
    kinds.set(kind, entry);
  }
}
const common = [...kinds].sort(([, a], [, b]) => b.places.size - a.places.size || b.count - a.count);
console.log(`places of ${placesRead} | things | read by the game | kind`);
for (const [kind, { places, count, drawn }] of common) {
  const share = drawn === 0 && FROM_MAP_TILES.test(kind) ? "tiles" : `${Math.round((100 * drawn) / count)}%`;
  console.log(`${String(places.size).padStart(2)} | ${String(count).padStart(5)} | ${share.padStart(5)} | ${kind}`);
}
console.log('"tiles": the game draws this kind from the map tiles instead.');
process.exit();
