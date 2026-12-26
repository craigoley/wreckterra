// What a pinned city takes from OpenStreetMap, shared by the acquire scripts. Developer time only.

import { readFileSync } from "node:fs";

/** The public Overpass server to ask; `--server <url>` names a mirror when the main one is busy. Ask once, then wait. */
export function overpassServer(args) {
  const at = args.indexOf("--server");
  return at >= 0 ? args[at + 1] : "https://overpass-api.de/api/interpreter";
}

/** The Overpass query for an area "south,west,north,east". Landmarks are often relations, and their pieces building:part. */
export const selection = (area) => `[out:json][timeout:90];
(
  way["building"](${area});
  relation["building"]["type"="multipolygon"](${area});
  way["building:part"](${area});
  way["highway"](${area});
  way["leisure"="park"](${area});
  node["natural"="tree"](${area});
);
out body;
>;
out skel qt;`;

export const railSelection = (area) => `[out:json][timeout:90];
way["railway"~"^(rail|subway|light_rail|monorail|tram)$"](${area});
out body;
>;
out skel qt;`;

const ORDER = ["node", "way", "relation"];

/** Nodes, ways and relations by id, each once. An element can come back as a match and as a member; the match has its tags. */
export function tidy(elements) {
  const kept = new Map();
  for (const e of elements) {
    if (!ORDER.includes(e.type)) continue;
    const key = `${e.type}/${e.id}`;
    if (!kept.has(key) || (e.tags && !kept.get(key).tags)) kept.set(key, e);
  }
  return [...kept.values()].sort((a, b) => ORDER.indexOf(a.type) - ORDER.indexOf(b.type) || a.id - b.id);
}

/** Ask once. A busy server is an error to read, never a reason to ask again at once. */
export async function askOverpass(server, query) {
  // Overpass refuses requests without a User-Agent (406); send a generic one that names no person.
  const response = await fetch(server, {
    method: "POST",
    headers: { "User-Agent": "wreckterra-map-acquire/1.0", Accept: "application/json" },
    body: new URLSearchParams({ data: query }),
  });
  if (!response.ok) throw new Error(`Overpass answered ${response.status} ${response.statusText}`);
  const body = await response.json();
  // A query that ran out of time or memory still answers 200, with part of the data and a remark.
  if (body.remark) throw new Error(`Overpass did not finish: ${body.remark}`);
  if (!Array.isArray(body.elements)) throw new Error("Overpass returned no elements array");
  return { elements: tidy(body.elements), note: `Overpass osm3s timestamp: ${body.osm3s?.timestamp_osm_base ?? "unknown"}` };
}

/** The elements and receipt of a cut made by scripts/cut-city-extract.py for exactly this box. */
export function readExtract(path, box) {
  const { source, elements } = JSON.parse(readFileSync(path, "utf8"));
  const same = ["south", "west", "north", "east"].every((side) => Math.abs(source.bbox[side] - box[side]) < 1e-9);
  if (!same) throw new Error(`the extract was cut for ${JSON.stringify(source.bbox)}, not for ${JSON.stringify(box)}`);
  return {
    elements,
    receipt: {
      url: source.url,
      retrievedAt: source.retrievedAt,
      note: `Cut from the public extract at the URL (SHA-256 ${source.extractSha256}, data timestamp ${source.dataTimestamp}) by scripts/cut-city-extract.py, which selects what the query selects.`,
    },
  };
}
