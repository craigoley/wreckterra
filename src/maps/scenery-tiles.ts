/**
 * Scenery detail: the statues, fountains, trees, bridges, lamps, fences, bus stops and open ground around a picked point, from the same Overture Maps release as
 * the buildings (see detail-tiles.ts). The map tiles already hold rivers, woods and streets; these smaller things they
 * leave out. Optional in the same way: without it, a place simply shows none of them.
 */
import { classifyRings, VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { mapColour, mapNumber } from "./building-look";
import { readTheme, type DetailOptions } from "./detail-tiles";
import { BRIDGE_STRUCTURES, STATUE_KINDS, type Barrier, type BridgeStructure, type GroundKind, type StatueKind } from "./scenery";
import type { MappedScenery } from "./scenery-builder";
import type { MappedStreetThing } from "./street-things";
import { tilePointToLonLat, type LonLat, type TileCoord, type TileRequest } from "./tile-city";

/** The deepest zoom this theme is published at. */
const SCENERY_ZOOM = 13;

export interface SceneryDetail { release: string; features: MappedScenery[] }

/** Works of art that stand free. A mural or a plaque hangs on a wall the game draws already. */
const STATUES: Record<string, StatueKind> = { ...Object.fromEntries(STATUE_KINDS.map((k) => [k, k])), sculpture: "sculpture", installation: "sculpture", stone: "sculpture", obelisk: "obelisk" };
const HARD_COURT = /tennis|basketball|netball|padel|pickleball|squash|skateboard|roller/;
/** Tags that put an area inside a building or under something. */
const INDOORS = ["building", "building:part", "tunnel", "covered", "indoor"];
/** Parking on open ground. Everything else is a building, a roof, a cellar or a strip of the street. */
const OPEN_PARKING = /^(undefined|yes|surface|street_side|layby)$/;
/** What a mapped area is made of, or null for one that is not open ground at street level. */
function groundOf(name: string, p: Record<string, unknown>, tags: Record<string, unknown>): GroundKind | null {
  if (Number(p.level ?? 0) !== 0 || INDOORS.some((key) => (tags[key] ?? "no") !== "no") || tags.location === "underground") return null;
  const surface = String(tags.surface ?? p.surface);
  if (name === "infrastructure") return p.class === "parking" && OPEN_PARKING.test(String(tags.parking)) ? "parking" : null;
  if (p.class === "beach" || p.class === "sand") return "sand";
  if (name !== "land_use") return null;
  if (p.class === "pedestrian" || p.class === "plaza") return "paving";
  if (p.class === "grass" || p.class === "garden") return "grass";
  if (p.class !== "pitch") return null;
  if (/sand/.test(surface) || /beach/.test(String(tags.sport))) return "sand";
  return HARD_COURT.test(String(tags.sport)) || /asphalt|concrete|tartan|paved|acrylic/.test(surface) ? "court" : "turf";
}
const NOT_A_BASIN = /drinking|bottle_refill|nozzle/;

function tagsOf(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return {};
  try {
    const tags: unknown = JSON.parse(value);
    return typeof tags === "object" && tags !== null ? (tags as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const BARRIERS: Record<string, Barrier> = { fence: "fence", wall: "wall", retaining_wall: "wall", hedge: "hedge" };
/** Where a mapper says that a thing is, when that is not outdoors on the ground. */
const OFF_THE_STREET = /roof|under|indoor|inside|bridge|tunnel/i;
/** Boards instead of bars. */
const WOODEN = /wood|panel|board|picket|bamboo/;
const WALL_COLOURS: Record<string, string> = { brick: "#94584a", concrete: "#a8a7a2", stone: "#a39a8a", sandstone: "#bfa67f", limestone: "#c9c0aa", granite: "#8d8b8a" };
const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

/** Metres. Mappers write feet as 4'0". */
function metres(value: unknown): number | undefined {
  const n = mapNumber(value);
  return n !== undefined && typeof value === "string" && value.includes("'") ? n * 0.3048 : n;
}

/** Where a mapped compass direction points, in the game's radians: south is +z and east is +x. */
function headingOf(direction: unknown): number | undefined {
  const named = COMPASS.indexOf(String(direction).toUpperCase());
  const degrees = named >= 0 ? named * 45 : /^\d+(\.\d+)?$/.test(String(direction)) ? Number(direction) : undefined;
  return degrees === undefined ? undefined : Math.PI - (degrees * Math.PI) / 180;
}

/** Read one feature of the map's infrastructure, or null when it is none of these things or not at street level. */
function readStreetThing(id: string, kind: unknown, p: Record<string, unknown>, tags: Record<string, unknown>, at: LonLat | null, lines: () => LonLat[][]): MappedStreetThing | null {
  if ([p.level, tags.level, tags.layer].some((level) => level !== undefined && Number(level) !== 0)) return null;
  if (["tunnel", "indoor", "bridge"].some((key) => (tags[key] ?? "no") !== "no") || OFF_THE_STREET.test(String(tags.location))) return null;
  if (at) {
    if (kind === "bench") { const turn = headingOf(tags.direction); return { kind, id, at, ...(turn === undefined ? {} : { turn }) }; }
    return kind === "bus_stop" ? { kind: "stop", id, at, shelter: tags.shelter === "yes" || tags.covered === "yes" } : null;
  }
  const barrier = typeof kind === "string" && Object.hasOwn(BARRIERS, kind) ? BARRIERS[kind]! : null;
  if (!barrier) return null;
  const made = `${String(tags.fence_type)} ${String(tags["fence:material"])} ${String(tags.material)} ${String(tags.wall)}`.toLowerCase();
  const type = barrier === "fence" && WOODEN.test(made) ? "boards" : barrier;
  const colour = mapColour(tags.colour ?? tags[`${String(kind)}:colour`]) ?? (barrier === "wall" ? Object.entries(WALL_COLOURS).find(([name]) => made.includes(name))?.[1] : undefined);
  const height = metres(tags.height ?? p.height);
  return { kind: "barrier", id, type, lines: lines(), ...(height ? { height } : {}), ...(colour ? { colour } : {}) };
}

/** Decode one tile into the few kinds of scenery the game draws. */
export function decodeScenery(bytes: Uint8Array, tile: TileCoord): MappedScenery[] {
  const decoded = new VectorTile(new PbfReader(bytes));
  const features: MappedScenery[] = [];
  for (const name of ["infrastructure", "land", "land_use"] as const) {
    const layer = decoded.layers[name];
    if (!layer) continue;
    for (let i = 0; i < layer.length; i += 1) {
      const feature = layer.feature(i);
      const p = feature.properties;
      const at = (q: { x: number; y: number }): LonLat => tilePointToLonLat(tile, q.x, q.y, layer.extent);
      const id = String(p.id ?? `${name}-${i}`);
      const point = (): LonLat => at(feature.loadGeometry()[0]![0]!);
      const outlines = (): LonLat[][] => classifyRings(feature.loadGeometry()).map((polygon) => polygon[0]!.map(at));
      if (feature.type === 1 && (p.class === "tree" || p.class === "street_lamp" || p.class === "traffic_signals")) {
        features.push({ kind: p.class === "tree" ? "tree" : p.class === "street_lamp" ? "lamp" : "light", id, at: point() });
        continue;
      }
      if (name === "infrastructure") {
        const lines = (): LonLat[][] => feature.loadGeometry().map((part) => part.map(at));
        const thing = readStreetThing(id, p.class, p, tagsOf(p.source_tags), feature.type === 1 ? point() : null, lines);
        if (thing) { features.push(thing); continue; }
      }
      if (feature.type === 2 && p.class === "tree_row") features.push({ kind: "row", id, lines: feature.loadGeometry().map((line) => line.map(at)) });
      if (feature.type !== 3 && p.class !== "artwork" && p.class !== "fountain") continue;
      const tags = tagsOf(p.source_tags);
      const surface = feature.type === 3 ? groundOf(name, p, tags) : null;
      if (surface) {
        // A square is often mapped with a hole where its lawn is.
        const holes = classifyRings(feature.loadGeometry()).flatMap((polygon) => polygon.slice(1).map((ring) => ring.map(at)));
        features.push({ kind: "ground", id, surface, outlines: outlines(), ...(holes.length > 0 ? { holes } : {}), ...(p.class === "beach" ? { beach: true as const } : {}) });
        continue;
      }
      if (name !== "infrastructure") continue;
      const height = mapNumber(p.height ?? tags.height);
      if (p.class === "artwork" && feature.type === 1) {
        const type = STATUES[String(tags.artwork_type)];
        if (type) features.push({ kind: "statue", id, at: point(), type, ...(height ? { height } : {}) });
      } else if (p.class === "fountain" && !NOT_A_BASIN.test(String(tags.fountain))) {
        if (feature.type === 1) features.push({ kind: "fountain", id, at: point() });
        else if (feature.type === 3) features.push({ kind: "fountain", id, outlines: outlines() });
      } else if (p.subtype === "bridge" && feature.type === 3) {
        const structure = BRIDGE_STRUCTURES.find((s) => s === String(tags["bridge:structure"])) as BridgeStructure | undefined;
        const colour = mapColour(tags.colour);
        features.push({ kind: "bridge", id, outlines: outlines(), ...(structure ? { structure } : {}), ...(colour ? { colour } : {}) });
      }
    }
  }
  return features;
}

/** The scenery around a point, or null when it cannot be had in time. Never throws. */
export function fetchSceneryDetail(request: TileRequest, options: DetailOptions = {}): Promise<SceneryDetail | null> {
  return readTheme("base", SCENERY_ZOOM, request, options, decodeScenery);
}
