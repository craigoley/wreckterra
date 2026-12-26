/**
 * Scenery: rivers and ponds, the bridges over them, fountains, statues and trees, worked out from what the map holds
 * around a point. Pure and free of three.js and of tile decoding, so it runs in the build worker and under Node.
 *
 * INVARIANT real-data-only: everything here stands where the map puts it. Only what the map leaves out is filled in: how
 * high a jet or an unmeasured statue is, how wide a point fountain is, and where in a mapped wood or row each tree grows.
 * A lamp or a traffic light that the map puts on a street stands at the nearest kerb.
 *
 * INVARIANT way-across: water stops cars, but never where a street, path or railway crosses it. Those strips are cut out
 * of the water, so the street graph stays drivable.
 *
 * INVARIANT line-water: where the map has only the line of a river or a canal, it is water of a usual width that stops
 * cars like any other. A stream or a ditch is a ford: it is drawn, and a car drives through it.
 */
import { differenceD, EndType, FillRule, inflatePathsD, intersectD, JoinType, simplifyPathsD, unionD, type PathsD } from "clipper2-ts";
import { closestOnSegment, pointInRing, project, SIDEWALK_WIDTH_M, signedArea, type Building, type Road, type Vec2 } from "./city-compiler";
import { GROUND_KINDS, statueHalf, type Bank, type BridgeStructure, type Fountain, type GroundKind, type Scenery, type Span, type Statue, type StatueKind, type Streams, type TrafficLight } from "./scenery";
import { placeStreetThings, type MappedStreetThing } from "./street-things";
import type { LonLat } from "./tile-city";

/** A thing on the map, in degrees, as the tiles give it. */
export type MappedScenery =
  | MappedStreetThing
  | { kind: "tree" | "lamp" | "light"; id: string; at: LonLat }
  /** Trees in a line. */
  | { kind: "row"; id: string; lines: LonLat[][] }
  /** A beach is sand that belongs to the water beside it. A sandpit is not. */
  | { kind: "ground"; id: string; surface: GroundKind; outlines: LonLat[][]; holes?: LonLat[][]; beach?: true }
  | { kind: "statue"; id: string; at: LonLat; type: StatueKind; height?: number }
  | { kind: "fountain"; id: string; at?: LonLat; outlines?: LonLat[][] }
  | { kind: "bridge"; id: string; outlines: LonLat[][]; structure?: BridgeStructure; colour?: string };

export type WaterLine = "canal" | "river" | "stream" | "ditch";

export interface SceneryInput {
  center: { lat: number; lon: number };
  /** Half the side of the play square, metres. */
  half: number;
  /** Polygons of water from the map tiles, each with its islands. */
  water: LonLat[][][];
  /** The middle lines of rivers, canals and streams that run above ground. Most of the wide ones are polygons too. */
  waterLines: { line: LonLat[]; kind: WaterLine }[];
  /** Lines that cross water without being streets a car may use: foot and railway bridges, piers. */
  crossings: { line: LonLat[]; width: number }[];
  /** Outlines of bridges from the map tiles. */
  bridgeAreas: LonLat[][];
  woods: LonLat[][];
  roads: readonly Road[];
  buildings: readonly Building[];
  mapped: readonly MappedScenery[] | null;
}

/** How far past the play square water is drawn. */
const VIEW_M = 450;
const MIN_WATER_M2 = 4;
/** Water smaller than this is a basin or a garden pond. */
const POOL_M2 = 2500;
/** How wide water is that the map holds only as a line. Wider water is mapped with its banks. */
const LINE_WIDTH_M: Record<WaterLine, number> = { river: 7, canal: 6, stream: 2.8, ditch: 1.4 };
/** The soft bank along each side of a stream. */
const RIM_M = 0.9;
/** A line is followed in steps of this length. A stretch outside the mapped water shorter than MIN_RUN_M is a gap in the map, not a stream. */
const LINE_STEP_M = 2;
const MIN_RUN_M = 12;
/** A line that keeps to within 30 degrees of the street it lies under runs along it, however short that is. Others cross it. */
const ALONG_COS = Math.cos(Math.PI / 6);
/** Streets nearer to each other than this are the carriageways of one boulevard, and a canal runs under both and what is between them. */
const MEDIAN_M = 24;
/** A canal that shows for less than that between two streets, and runs into no mapped water, is a puddle with a wall around it. */
const PUDDLE_M2 = MEDIAN_M * LINE_WIDTH_M.canal;
/** Measured from street to street between points of a line in steps, each up to a step in from the edge. */
const GAP_M = MEDIAN_M + 2 * LINE_STEP_M;
/** A canal that lies in the open for longer than this from one carriageway to the other does not cross the boulevard, but runs along in the middle of it. */
const CROSSING_M = 120;
/** Between two lanes that are no carriageways it does so sooner: from this many times the way straight across. */
const SKEW = 3;
/** Two of these side by side are the carriageways of one street, and so are two one-way streets of one kind. */
const MAIN_STREETS = new Set(["motorway", "trunk", "primary", "secondary"]);
/** A house of this size still stands dry in the middle of a canal. */
const MIN_HOUSE_M2 = 0.25;
/** Left-overs beside a street or a house that are narrower than twice this are not worth a bank. */
const THIN_M: Record<"ford" | "deep", number> = { ford: 0.35, deep: 1 };
/** What a street or a house leaves of a canal or a stream is not worth drawing below this. */
const MIN_PIECE_M2: Record<"ford" | "deep", number> = { ford: 10, deep: 40 };
const MIN_SPAN_M = 60;
/** Lower than this, a gate on a bridge does not hold up its cables. */
const MIN_TOWER_M = 12;
/** The game's built-in cities have as many trees at most, so a phone is known to draw them. */
export const MAX_TREES = 600;
const MAX_STATUES = 80;
/** The nearest ones; all of them together are two draw calls. */
const MAX_LAMPS = 300;
const MAX_LIGHTS = 120;
/** Lights nearer to each other than this belong to one crossing. */
const LIGHTS_APART_M = 6;
const KERB_M = 0.7;
/** A bus stop is mapped on the pavement, up to this far from the street as the game draws it. */
const STOP_REACH_M = 10;
/** The corner of a crossing is no farther than this from its middle. */
const CORNER_M = 24;
/** How far past the play square open ground is drawn. */
const GROUND_VIEW_M = 120;
/** Between a mapped beach and its water the map often leaves a strip of nothing. Up to this wide it is beach too. */
const BEACH_GAP_M = 90;
/** How far a car can drive into the water at a beach, and the lines of foam from there on: how far out, how wide. */
const WADE_M = 5;
const FOAM: readonly (readonly [from: number, width: number])[] = [[0, 1.1], [4.5, 0.5]];
const OVERLAP_M = 0.3;
/** The edge of a beach is followed in steps of this length. */
const WAY_STEP_M = 4;
const SLIVER_M = 1;
/** Sand this near the water touches it: a gap of two slivers is not filled, and lines are simplified a little. */
const WATERLINE_M = 2 * SLIVER_M + 0.6;
const WOOD_STEP_M = 8;
const ROW_STEP_M = 9;
/** A tree this near a mapped row belongs to it. */
const BESIDE_ROW_M = 3;
/** Trees of one row stand at most this far apart. With more between them, some are missing on the map. */
const OWN_TREES_M = 40;
const POINT_FOUNTAIN_M = 2.4;

const cm = (v: number): number => Math.round(v * 100) / 100;

/** An even spread of numbers from 0 to 1 that depends only on its input. */
function spread(n: number): number {
  let h = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const circle = (x: number, z: number, r: number, corners = 12): Vec2[] =>
  Array.from({ length: corners }, (_, i): Vec2 => [cm(x + r * Math.cos((i / corners) * 2 * Math.PI)), cm(z + r * Math.sin((i / corners) * 2 * Math.PI))]);

/** Shapes go through the clipper as flat lists of rings: outer rings run one way and holes the other. */
const wound = (ring: readonly Vec2[], outer: boolean): Vec2[] => (signedArea(ring) > 0 === outer ? [...ring] : [...ring].reverse());
const toPaths = (rings: readonly (readonly Vec2[])[]): PathsD => rings.map((ring) => ring.map(([x, y]) => ({ x, y })));
/** Centimetres. */
const PRECISION = 2;

/** The strips that ways of one width take up. They reach half their width past each end, onto the bank. */
const strips = (lines: readonly (readonly Vec2[])[], halfWidth: number): PathsD =>
  inflatePathsD(toPaths(lines.filter((line) => line.length > 1)), halfWidth, JoinType.Round, EndType.Square, 2, PRECISION, 0.25);

const ringsOf = (paths: PathsD): Vec2[][] => paths.map((path) => path.map((p): Vec2 => [p.x, p.y]));
/** A ring cut into pieces no longer than `step`, closed. */
const inSteps = (ring: readonly Vec2[], step: number): Vec2[] => ring.flatMap((a, i) => {
  const b = ring[(i + 1) % ring.length]!;
  const count = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
  return Array.from({ length: count }, (_, k): Vec2 => [a[0] + ((b[0] - a[0]) * k) / count, a[1] + ((b[1] - a[1]) * k) / count]);
});

/** An open line as points no farther apart than `step`. */
const lineInSteps = (line: readonly Vec2[], step: number): Vec2[] => [line[0]!, ...line.slice(1).flatMap((b, i): Vec2[] => {
  const a = line[i]!;
  const count = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
  return Array.from({ length: count }, (_, k): Vec2 => [a[0] + ((b[0] - a[0]) * (k + 1)) / count, a[1] + ((b[1] - a[1]) * (k + 1)) / count]);
})];

const lengthOf = (line: readonly Vec2[]): number => line.reduce((sum, b, i) => (i === 0 ? 0 : sum + Math.hypot(b[0] - line[i - 1]![0], b[1] - line[i - 1]![1])), 0);

/** Where `yes` holds without a break: from the first point to the one after the last. */
function stretches(points: readonly Vec2[], yes: (p: Vec2, i: number) => boolean): [from: number, to: number][] {
  const out: [number, number][] = [];
  points.forEach((p, i) => {
    if (!yes(p, i)) return;
    const last = out[out.length - 1];
    if (last && last[1] === i) last[1] = i + 1; else out.push([i, i + 1]);
  });
  return out;
}

/** The strips of land that lie straight between the edge of a beach and the water nearest to it. */
function waysDown(beach: readonly Vec2[][], coast: readonly Vec2[][]): Vec2[][] {
  const edges = coast.flatMap((ring) => ring.map((a, i) => ({ a, b: ring[(i + 1) % ring.length]! })));
  const down = (p: Vec2): Vec2 | null => {
    let near = BEACH_GAP_M;
    let at: Vec2 | null = null;
    for (const { a, b } of edges) {
      const c = closestOnSegment(p, a, b);
      const d = Math.hypot(c[0] - p[0], c[1] - p[1]);
      if (d < near) { near = d; at = c; }
    }
    return at;
  };
  return beach.flatMap((ring) => {
    const points = inSteps(ring, WAY_STEP_M).map((p) => ({ p, c: down(p) }));
    return points.flatMap(({ p, c }, i) => {
      const next = points[(i + 1) % points.length]!;
      return c && next.c ? [[p, next.p, next.c], [p, next.c, c]].filter((t) => Math.abs(signedArea(t)) > 0.01).map((t) => wound(t, true)) : [];
    });
  });
}

/** Shapes made wider all round, or narrower when `by` is less than 0. */
const grow = (paths: PathsD, by: number): PathsD => inflatePathsD(paths, by, JoinType.Round, EndType.Polygon, 2, PRECISION, 0.25);

/** The stretches of the water's edge that lie inside `area`. */
function touching(water: readonly Vec2[][], area: readonly Vec2[][]): Vec2[][] {
  const boxes = area.map(boxOf);
  const inside = ([x, z]: Vec2): boolean => {
    let odd = false;
    area.forEach((ring, i) => { const [x0, z0, x1, z1] = boxes[i]!; if (x >= x0 && x <= x1 && z >= z0 && z <= z1 && pointInRing([x, z], ring)) odd = !odd; });
    return odd;
  };
  return water.flatMap((ring) => {
    const points = inSteps(ring, 1);
    const lines: Vec2[][] = [];
    let line: Vec2[] = [];
    points.forEach((a, i) => {
      const b = points[(i + 1) % points.length]!;
      if (inside([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2])) { if (line.length === 0) line.push(a); line.push(b); return; }
      if (line.length > 1) lines.push(line);
      line = [];
    });
    if (line.length > 1) lines.push(line);
    return lines;
  });
}

const boxOf = (ring: readonly Vec2[]): [number, number, number, number] => {
  let [x0, z0, x1, z1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, z] of ring) { x0 = Math.min(x0, x); z0 = Math.min(z0, z); x1 = Math.max(x1, x); z1 = Math.max(z1, z); }
  return [x0, z0, x1, z1];
};
const meets = (a: readonly number[], b: readonly number[]): boolean => a[0]! <= b[2]! && a[2]! >= b[0]! && a[1]! <= b[3]! && a[3]! >= b[1]!;

/** Polygons with their holes again, outer rings wound like a building footprint, so the inside is left of every edge. */
function polygonsOf(paths: PathsD, minHole = MIN_WATER_M2): Vec2[][][] {
  const rings = simplifyPathsD(paths, 0.12).map((path) => path.map((p): Vec2 => [cm(p.x), cm(p.y)])).filter((ring) => ring.length >= 3 && (signedArea(ring) >= MIN_WATER_M2 || -signedArea(ring) >= minHole));
  const outers = rings.filter((ring) => signedArea(ring) > 0).map((ring) => ({ rings: [ring], box: boxOf(ring), area: signedArea(ring) })).sort((a, b) => a.area - b.area);
  for (const hole of rings) {
    if (signedArea(hole) > 0) continue;
    // The smallest ring around it is the one it is a hole in.
    outers.find((o) => o.area > -signedArea(hole) && meets(o.box, boxOf(hole)) && hole.some((p) => pointInRing(p, o.rings[0]!)))?.rings.push(hole);
  }
  return outers.map((o) => o.rings);
}

/** Squares of this size, and how far around a box counts as near it. No question below asks about more. */
const NEAR_CELL_M = 24;
const NEAR_M = 6;
/** What is near a point, from boxes sorted into squares, so a question about one point does not go through a whole city. */
function nearBoxes<T>(items: readonly T[], box: (item: T) => readonly [number, number, number, number]): (p: Vec2) => readonly T[] {
  const cells = new Map<string, T[]>();
  const cell = (v: number): number => Math.floor(v / NEAR_CELL_M);
  for (const item of items) {
    const [x0, z0, x1, z1] = box(item);
    for (let i = cell(x0 - NEAR_M); i <= cell(x1 + NEAR_M); i += 1) for (let k = cell(z0 - NEAR_M); k <= cell(z1 + NEAR_M); k += 1) {
      const key = `${i},${k}`;
      const here = cells.get(key);
      if (here) here.push(item); else cells.set(key, [item]);
    }
  }
  return ([x, z]) => cells.get(`${cell(x)},${cell(z)}`) ?? [];
}

/** How near two straight lines come to each other; 0 where they cross. */
function apart(a: Vec2, b: Vec2, c: Vec2, d: Vec2): number {
  const side = (p: Vec2, q: Vec2, r: Vec2): number => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  if (side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0) return 0;
  const to = (p: Vec2, q: Vec2, r: Vec2): number => { const on = closestOnSegment(p, q, r); return Math.hypot(on[0] - p[0], on[1] - p[1]); };
  return Math.min(to(a, c, d), to(b, c, d), to(c, a, b), to(d, a, b));
}

/** The middle line of a bridge's outline, along its longest wall. */
function axisOf(rings: readonly Vec2[][]): { ox: number; oz: number; ux: number; uz: number; width: number } | null {
  let best = 0, ux = 1, uz = 0;
  for (const ring of rings) ring.forEach((a, i) => {
    const b = ring[(i + 1) % ring.length]!;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len > best) { best = len; ux = (b[0] - a[0]) / len; uz = (b[1] - a[1]) / len; }
  });
  const points = rings.flat();
  if (points.length === 0 || best === 0) return null;
  const vs = points.map(([x, z]) => -x * uz + z * ux);
  const us = points.map(([x, z]) => x * ux + z * uz);
  const [v0, v1, u0, u1] = [Math.min(...vs), Math.max(...vs), Math.min(...us), Math.max(...us)];
  const area = rings.reduce((sum, ring) => sum + Math.abs(signedArea(ring)), 0);
  const v = (v0 + v1) / 2;
  return { ox: -v * uz, oz: v * ux, ux, uz, width: Math.min(v1 - v0, area / Math.max(1, u1 - u0)) };
}

const middleOf = (ring: readonly Vec2[]): Vec2 => [ring.reduce((sum, p) => sum + p[0], 0) / ring.length, ring.reduce((sum, p) => sum + p[1], 0) / ring.length];
const round2 = ([x, z]: Vec2): Vec2 => [cm(x), cm(z)];

/** Work out the scenery around a point, and which buildings are the towers of a bridge. Deterministic: the same map gives the same scenery. */
export function buildScenery(input: SceneryInput): { scenery: Scenery; trees: Vec2[]; lamps: Vec2[]; bridgeTowers: Set<number> } {
  const { center, half, roads, buildings, mapped } = input;
  const local = (ring: readonly LonLat[]): Vec2[] => ring.map(([lon, lat]) => round2(project(lat, lon, center)));
  const view = half + VIEW_M;
  const frame = toPaths([[[-view, -view], [view, -view], [view, view], [-view, view]]]);
  const inPlay = ([x, z]: Vec2, margin = 0): boolean => Math.abs(x) <= half + margin && Math.abs(z) <= half + margin;
  const housesNear = nearBoxes(buildings.map((b) => ({ b, box: boxOf(b.footprint) })), ({ box }) => box);
  const built = ([x, z]: Vec2, margin: number): boolean => housesNear([x, z]).some(({ b, box: [x0, z0, x1, z1] }) => {
    if (x < x0 - margin || x > x1 + margin || z < z0 - margin || z > z1 + margin) return false;
    if (pointInRing([x, z], b.footprint)) return true;
    return margin > 0 && b.footprint.some((a, k) => { const c = closestOnSegment([x, z], a, b.footprint[(k + 1) % b.footprint.length]!); return Math.hypot(c[0] - x, c[1] - z) < margin; });
  });
  const segments = roads.flatMap((r) => r.points.slice(1).map((b, i) => ({ a: r.points[i]!, b, half: r.width / 2, highway: r.highway, oneway: r.oneway })));
  const streetsNear = nearBoxes(segments, ({ a, b, half: h }) => [Math.min(a[0], b[0]) - h, Math.min(a[1], b[1]) - h, Math.max(a[0], b[0]) + h, Math.max(a[1], b[1]) + h]);
  const onStreet = ([x, z]: Vec2, margin: number): boolean => streetsNear([x, z]).some((s) => {
    const reach = s.half + margin;
    if (x < Math.min(s.a[0], s.b[0]) - reach || x > Math.max(s.a[0], s.b[0]) + reach || z < Math.min(s.a[1], s.b[1]) - reach || z > Math.max(s.a[1], s.b[1]) + reach) return false;
    const c = closestOnSegment([x, z], s.a, s.b);
    return Math.hypot(c[0] - x, c[1] - z) < reach;
  });

  // A shape near a tile's edge is in both tiles, each time with the same id.
  const once = new Set<string>();
  const things = (mapped ?? []).filter((f) => { if (f.kind === "bridge" || f.kind === "ground" || f.kind === "row" || f.kind === "barrier") return true; const key = `${f.kind}|${f.id}`; if (once.has(key)) return false; once.add(key); return true; });

  /* ---- fountains are basins of water, so they come first */
  const basins: { ring: Vec2[]; x: number; z: number; r: number }[] = [];
  const addBasin = (ring: Vec2[]): void => {
    const x = ring.reduce((sum, p) => sum + p[0], 0) / (ring.length || 1);
    const z = ring.reduce((sum, p) => sum + p[1], 0) / (ring.length || 1);
    if (ring.length < 3 || !inPlay([x, z]) || built([x, z], 0) || basins.some((b) => Math.hypot(b.x - x, b.z - z) < b.r + 3)) return;
    basins.push({ ring, x, z, r: Math.sqrt(Math.abs(signedArea(ring)) / Math.PI) });
  };
  for (const f of things) if (f.kind === "fountain") for (const outline of f.outlines ?? []) addBasin(local(outline).slice(0, -1));
  for (const f of things) if (f.kind === "fountain" && f.at) {
    const p = local([f.at])[0]!;
    if (!onStreet(p, POINT_FOUNTAIN_M + 1) && !built(p, POINT_FOUNTAIN_M + 0.5)) addBasin(circle(p[0], p[1], POINT_FOUNTAIN_M));
  }

  /* ---- water, and the ways across it */
  /** Whether a line that comes from `a` and goes on to `b` lies at `p` on a street, pavement and all, that runs the same way. */
  function alongStreet(p: Vec2, a: Vec2, b: Vec2): boolean {
    const [dx, dz] = [b[0] - a[0], b[1] - a[1]];
    return streetsNear(p).some((s) => {
      const [ex, ez] = [s.b[0] - s.a[0], s.b[1] - s.a[1]];
      if (Math.abs(dx * ex + dz * ez) < ALONG_COS * Math.hypot(dx, dz) * Math.hypot(ex, ez)) return false;
      const c = closestOnSegment(p, s.a, s.b);
      return Math.hypot(c[0] - p[0], c[1] - p[1]) < s.half + SIDEWALK_WIDTH_M;
    });
  }
  /** The parts of a line in steps between two streets that are the carriageways of one boulevard. A side street that ends there makes no difference. */
  function medians(run: readonly Vec2[]): [from: number, to: number][] {
    const under = run.map((p) => streetsNear(p).filter((s) => { const c = closestOnSegment(p, s.a, s.b); return Math.hypot(c[0] - p[0], c[1] - p[1]) < s.half + SIDEWALK_WIDTH_M; }));
    const out: [number, number][] = [];
    under.forEach((here, i) => {
      const left = here.filter((s) => !under[i + 1]?.includes(s));
      if (left.length === 0) return;
      let gone = 0;
      for (let k = i + 1; k < run.length; k += 1) {
        gone += Math.hypot(run[k]![0] - run[k - 1]![0], run[k]![1] - run[k - 1]![1]);
        if (gone >= CROSSING_M) return;
        const [dx, dz] = [run[k]![0] - run[i]![0], run[k]![1] - run[i]![1]];
        const met = under[k]!.filter((s) => !under[k - 1]!.includes(s));
        const boulevard = met.some((t) => left.some((s) => {
          const [ex, ez] = [s.b[0] - s.a[0], s.b[1] - s.a[1]];
          const [fx, fz] = [t.b[0] - t.a[0], t.b[1] - t.a[1]];
          if (Math.abs(ex * fx + ez * fz) < ALONG_COS * Math.hypot(ex, ez) * Math.hypot(fx, fz)) return false;
          const straight = Math.abs(dx * ez - dz * ex) / Math.hypot(ex, ez);
          // Nearer than that it is the same street again.
          return straight < GAP_M && straight > 2 * LINE_STEP_M && (straight * SKEW >= gone || (s.highway === t.highway && (MAIN_STREETS.has(s.highway) || (s.oneway && t.oneway))));
        }));
        if (boulevard || (met.length > 0 && gone < GAP_M)) out.push([i + 1, k]);
      }
    });
    return out;
  }
  /** The strips of the water that the map holds only as a line: where it lies in the open and not in `mapped` water. */
  function lineWater(mapped: readonly Vec2[][]): { deep: PathsD; ford: PathsD } {
    const ways: Record<WaterLine, Vec2[][]> = { river: [], canal: [], stream: [], ditch: [] };
    const boxed = mapped.map((ring) => ({ ring, box: boxOf(ring), way: signedArea(ring) > 0 ? 1 : -1 }));
    const inMapped = ([x, z]: Vec2): boolean => boxed.reduce((sum, { ring, box: [x0, z0, x1, z1], way }) => (x >= x0 && x <= x1 && z >= z0 && z <= z1 && pointInRing([x, z], ring) ? sum + way : sum), 0) > 0;
    for (const { line, kind } of input.waterLines) {
      const way = local(line);
      if (way.length < 2 || !meets(boxOf(way), [-view, -view, view, view])) continue;
      const steps = lineInSteps(way, LINE_STEP_M);
      for (const points of stretches(steps, (p) => inPlay(p, VIEW_M)).map(([from, to]) => steps.slice(from, to))) for (const [from, to] of stretches(points, (p) => !inMapped(p))) {
        // Between two mapped waters, or at the end of one, a short stretch is only a gap in the map.
        if ((from > 0 || to < points.length) && lengthOf(points.slice(from, to)) < MIN_RUN_M) continue;
        // One step into the mapped water on each side, so no dry gap is left at its shore.
        const run = points.slice(Math.max(0, from - 1), to + 1);
        const hidden = new Set<number>();
        const hide = ([i, k]: readonly [number, number]): void => { for (let at = i; at < k; at += 1) hidden.add(at); };
        stretches(run, (p, i) => alongStreet(p, run[Math.max(0, i - 1)]!, run[Math.min(run.length - 1, i + 1)]!)).forEach(hide);
        if (kind === "canal" || kind === "river") medians(run).forEach(hide);
        for (const [i, k] of stretches(run, (_, at) => !hidden.has(at))) if (k - i > 1) ways[kind].push(run.slice(i, k));
      }
    }
    const strip = (...kinds: WaterLine[]): PathsD => {
      const all = kinds.flatMap((kind) => strips(ways[kind], LINE_WIDTH_M[kind] / 2));
      return all.length > 0 ? unionD(all, FillRule.NonZero, PRECISION) : [];
    };
    return { deep: strip("river", "canal"), ford: strip("stream", "ditch") };
  }
  let water: Vec2[][][] = [];
  let decks: Vec2[][][] = [];
  const bridges = new Map<string, { rings: Vec2[][]; structure?: BridgeStructure; colour?: string }>();
  for (const f of things) {
    if (f.kind !== "bridge") continue;
    const bridge = bridges.get(f.id) ?? { rings: [], ...(f.structure ? { structure: f.structure } : {}), ...(f.colour ? { colour: f.colour } : {}) };
    bridge.rings.push(...f.outlines.map(local));
    bridges.set(f.id, bridge);
  }
  const pools = [...input.water.flatMap((polygon) => polygon.map((ring, i) => wound(local(ring), i === 0))), ...basins.map((b) => wound(b.ring, true))].filter((ring) => ring.length >= 3);
  const lines = lineWater(pools);
  let streams: Streams = { water: [], rims: [] };
  // Houses are cut out of the water of a line, and leave smaller holes there than the islands of mapped water.
  const minHole = lines.deep.length + lines.ford.length > 0 ? MIN_HOUSE_M2 : MIN_WATER_M2;
  if (pools.length + lines.deep.length + lines.ford.length > 0) {
    const clip = (paths: PathsD): PathsD => intersectD(paths, frame, FillRule.NonZero, PRECISION);
    const whole = clip(unionD(toPaths(pools), FillRule.NonZero, PRECISION));
    const byWidth = new Map<number, Vec2[][]>();
    const cross = (line: Vec2[], halfWidth: number): void => { byWidth.set(halfWidth, [...(byWidth.get(halfWidth) ?? []), line]); };
    for (const road of roads) cross(road.points, road.width / 2 + SIDEWALK_WIDTH_M + 0.4);
    for (const { line, width } of input.crossings) cross(local(line), width / 2);
    const outlines = [...input.bridgeAreas.map(local), ...[...bridges.values()].flatMap((b) => b.rings)].filter((ring) => ring.length >= 3).map((ring) => wound(ring, true));
    const across = unionD([...[...byWidth].flatMap(([halfWidth, lines]) => strips(lines, halfWidth)), ...toPaths(outlines)], FillRule.NonZero, PRECISION);
    const wide = differenceD(whole, across, FillRule.NonZero, PRECISION);
    water = polygonsOf(wide);
    if (lines.deep.length + lines.ford.length === 0) {
      decks = polygonsOf(intersectD(whole, across, FillRule.NonZero, PRECISION));
    } else {
      const houses = toPaths(buildings.map((b) => wound(b.footprint, true)));
      const less = (paths: PathsD, ...off: PathsD[]): PathsD => off.reduce((left, by) => (by.length > 0 ? differenceD(left, by, FillRule.NonZero, PRECISION) : left), paths);
      const open = (paths: PathsD, kind: "ford" | "deep"): PathsD => grow(grow(paths, -THIN_M[kind]), THIN_M[kind]);
      const pieces = (paths: PathsD, kind: "ford" | "deep"): PathsD => { const areas = ringsOf(paths).map(signedArea); return paths.filter((_, i) => areas[i]! < 0 || areas[i]! >= MIN_PIECE_M2[kind]); };
      const deep = clip(less(lines.deep, houses));
      // Shrunk and grown again its corners are rounded, so it is cut once more where it would lie on a street.
      const added = pieces(less(open(less(deep, across), "deep"), across, houses), "deep");
      if (added.length > 0) {
        // Only the mapped water that a line runs into is joined to it. All other mapped water stays just as it is without the lines.
        const joined = new Set(water.filter((polygon) => intersectD(toPaths(polygon), added, FillRule.NonZero, PRECISION).length > 0));
        const shores = toPaths([...joined].flat());
        const meetsStreets = (outer: Vec2[]): number => ringsOf(intersectD(grow(toPaths([outer]), RIM_M), across, FillRule.NonZero, PRECISION)).filter((ring) => signedArea(ring) > 0).length;
        const fresh = polygonsOf(unionD([...shores, ...added], FillRule.NonZero, PRECISION), minHole)
          .filter((polygon) => signedArea(polygon[0]!) >= PUDDLE_M2 || meetsStreets(polygon[0]!) < 2 || (shores.length > 0 && intersectD(toPaths(polygon), shores, FillRule.NonZero, PRECISION).length > 0));
        water = [...water.filter((polygon) => !joined.has(polygon)), ...fresh];
      }
      const all = toPaths(water.flat());
      const ford = clip(less(lines.ford, houses));
      const narrow = pieces(less(open(less(ford, all, across), "ford"), all, across, houses), "ford");
      // A street needs no bridge where nothing is left of the line on either side.
      const wet = grow([...whole, ...all, ...narrow], RIM_M);
      decks = polygonsOf(intersectD(unionD([...whole, ...deep, ...ford], FillRule.NonZero, PRECISION), across, FillRule.NonZero, PRECISION)).filter((deck) => intersectD(toPaths(deck), wet, FillRule.NonZero, PRECISION).length > 0);
      streams = { water: polygonsOf(narrow, minHole), rims: polygonsOf(less(grow(narrow, RIM_M), all, across, houses), minHole) };
    }
  }

  /* ---- beaches: the map's sand down to the water, and no wall between them */
  const surfaces = (kind: GroundKind, reach: number, beach?: boolean): Vec2[][] => things.flatMap((f) => (f.kind === "ground" && f.surface === kind && (beach === undefined || beach === Boolean(f.beach)) ? [...f.outlines.map((ring) => ({ ring: local(ring), outer: true })), ...(f.holes ?? []).map((ring) => ({ ring: local(ring), outer: false }))] : []))
    .filter(({ ring }) => ring.length >= 3 && meets(boxOf(ring), [-reach, -reach, reach, reach])).map(({ ring, outer }) => wound(ring, outer));
  const seas = toPaths(water.filter((polygon) => signedArea(polygon[0]!) >= POOL_M2).flat());
  let beach = intersectD(unionD(toPaths(surfaces("sand", view, true)), FillRule.NonZero, PRECISION), frame, FillRule.NonZero, PRECISION);
  let shore: Scenery["shore"];
  if (beach.length > 0 && seas.length > 0) {
    const nearBeach = grow(beach, BEACH_GAP_M);
    const coast = simplifyPathsD(intersectD(seas, nearBeach, FillRule.NonZero, PRECISION), 0.5);
    // Closing the gap: what a disc of this size cannot get into from outside.
    const closed = grow(grow(unionD([...simplifyPathsD(beach, 0.5), ...coast], FillRule.NonZero, PRECISION), BEACH_GAP_M / 2), -BEACH_GAP_M / 2);
    // Only straight from the sand to the water, never along the bank: a quay beside the beach stays a quay.
    const between = differenceD(intersectD(closed, unionD(toPaths(waysDown(ringsOf(beach), ringsOf(coast))), FillRule.NonZero, PRECISION), FillRule.NonZero, PRECISION), [...seas, ...beach, ...toPaths(GROUND_KINDS.flatMap((kind) => (kind === "sand" ? [] : surfaces(kind, view))))], FillRule.NonZero, PRECISION);
    // Slivers along the bank are rounding, not beach. The rest is grown a little, so no hairline of grass is left.
    beach = differenceD(unionD([...beach, ...grow(grow(between, -SLIVER_M), SLIVER_M + OVERLAP_M)], FillRule.NonZero, PRECISION), toPaths([...water.flat(), ...decks.flat()]), FillRule.NonZero, PRECISION);
    const wet = intersectD(inflatePathsD(toPaths(touching(ringsOf(seas), ringsOf(grow(beach, WATERLINE_M)))), WADE_M, JoinType.Round, EndType.Butt, 2, PRECISION, 0.25), seas, FillRule.NonZero, PRECISION);
    if (wet.length > 0) {
      const open = differenceD(seas, wet, FillRule.NonZero, PRECISION);
      const foam = FOAM.flatMap(([from, width]) => intersectD(differenceD(grow(wet, from + width), from > 0 ? grow(wet, from) : wet, FillRule.NonZero, PRECISION), open, FillRule.NonZero, PRECISION));
      // A hole too small for an island is a house that stands in the water of a line, or it is none.
      const small = (ring: readonly Vec2[]): boolean => -signedArea(ring) < MIN_WATER_M2;
      const dry = water.flatMap((polygon) => polygon.slice(1).filter(small));
      const cut = polygonsOf(open, minHole).map(([outer, ...holes]) => [outer!, ...holes.filter((hole) => !small(hole) || dry.some((ring) => meets(boxOf(ring), boxOf(hole))))]);
      water = [...cut, ...water.filter((polygon) => signedArea(polygon[0]!) < POOL_M2)];
      shore = { wet: polygonsOf(grow(wet, 2 * SLIVER_M)), foam: polygonsOf(foam) };
    }
  }
  const sand = unionD([...beach, ...differenceD(intersectD(unionD(toPaths(surfaces("sand", view, false)), FillRule.NonZero, PRECISION), frame, FillRule.NonZero, PRECISION), toPaths([...water.flat(), ...decks.flat()]), FillRule.NonZero, PRECISION)], FillRule.NonZero, PRECISION);
  const onWetSand = (p: Vec2): boolean => shore !== undefined && shore.wet.some((polygon) => pointInRing(p, polygon[0]!) && !polygon.slice(1).some((hole) => pointInRing(p, hole)));
  const onEdge = (v: number, w: number): boolean => Math.abs(v) >= view - 0.02 && v === w;
  const banks = water.flatMap((polygon) => {
    const pool = signedArea(polygon[0]!) < POOL_M2 ? { pool: true as const } : {};
    return polygon.flatMap((ring) => ring.map((a, i): Bank => ({ a, b: ring[(i + 1) % ring.length]!, ...pool })));
  }).filter(({ a, b }) => !onEdge(a[0], b[0]) && !onEdge(a[1], b[1]) && (inPlay(a, 150) || inPlay(b, 150))).filter(({ a, b }) => {
    // The land is right of every edge.
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return !onWetSand([(a[0] + b[0]) / 2 + ((b[1] - a[1]) / length) * WADE_M / 2, (a[1] + b[1]) / 2 - ((b[0] - a[0]) / length) * WADE_M / 2]);
  });
  const inOne = (polygons: readonly Vec2[][][], p: Vec2): boolean => polygons.some((polygon) => pointInRing(p, polygon[0]!) && !polygon.slice(1).some((hole) => pointInRing(p, hole)));
  const inWater = (p: Vec2): boolean => inOne(water, p) || inOne(streams.rims, p);

  /* ---- what stands above a bridge's deck */
  const spans: Span[] = [];
  const motorways = roads.filter((r) => r.highway === "motorway").flatMap((r) => r.points.slice(1).map((b, i) => ({ a: r.points[i]!, b })));
  // A tall building on the deck with an archway for the street is one of the bridge's own towers.
  const bridgeTowers = new Set<number>();
  const gates = buildings.flatMap((b) => {
    const lintel = b.height >= MIN_TOWER_M ? b.look?.parts?.find((part) => part.from > 0) : undefined;
    return lintel ? [{ id: b.id, height: b.height, at: middleOf(lintel.ring) }] : [];
  });
  for (const { rings, structure, colour } of bridges.values()) {
    const axis = structure ? axisOf(rings) : null;
    if (!structure || !axis) continue;
    // Most arches carry the deck from below, where nobody sees them. Those of motorway bridges rise above it.
    if (structure === "arch" && !motorways.some((g) => rings.some((ring) => pointInRing(closestOnSegment(middleOf(ring), g.a, g.b), ring)))) continue;
    // Where its middle line is over water. The deck itself can be wider than the outline or narrower.
    const reach = rings.flat().map(([x, z]) => x * axis.ux + z * axis.uz);
    let [u0, u1] = [Infinity, -Infinity];
    for (let u = Math.min(...reach); u <= Math.max(...reach); u += 1) {
      const p: Vec2 = [axis.ox + axis.ux * u, axis.oz + axis.uz * u];
      if (decks.some((polygon) => pointInRing(p, polygon[0]!) && !polygon.slice(1).some((hole) => pointInRing(p, hole)))) { u0 = Math.min(u0, u); u1 = Math.max(u1, u); }
    }
    if (!(u1 - u0 >= MIN_SPAN_M)) continue;
    const at = (u: number): Vec2 => round2([axis.ox + axis.ux * u, axis.oz + axis.uz * u]);
    const own = gates.filter((g) => rings.some((ring) => pointInRing(g.at, ring))).map((g) => ({ ...g, u: g.at[0] * axis.ux + g.at[1] * axis.uz - u0 })).sort((p, q) => p.u - q.u);
    for (const g of own) bridgeTowers.add(g.id);
    const [first, last] = [own[0], own[own.length - 1]];
    const towers = structure === "suspension" && first && last && last.u - first.u >= MIN_SPAN_M && first.u > 0 && last.u < u1 - u0
      ? { towers: [cm(first.u), cm(last.u)] as [number, number], top: Math.min(first.height, last.height) } : {};
    spans.push({ a: at(u0), b: at(u1), width: cm(axis.width), structure, ...(colour ? { colour } : {}), ...towers });
  }

  const fountains = basins.map((b): Fountain => ({ x: cm(b.x), z: cm(b.z), jet: cm(Math.min(30, Math.max(1.6, b.r * 1.3))) }));

  const usual: Record<StatueKind, number> = { statue: 4.4, bust: 2.4, sculpture: 3.6, obelisk: 9 };
  // A stream's width is only the usual one, so a statue on its bank, or in the middle of it, stays.
  const statues = things.flatMap((f): Statue[] => {
    if (f.kind !== "statue") return [];
    const p = local([f.at])[0]!;
    // A height on the map is often that of the figure alone; it is taken as the whole.
    const statue: Statue = { x: p[0], z: p[1], type: f.type, height: Math.min(40, Math.max(1.6, f.height ?? usual[f.type])), turn: 0 };
    if (!inPlay(p) || built(p, statueHalf(statue)) || onStreet(p, statueHalf(statue) + 0.6) || inOne(water, p)) return [];
    return [statue];
  }).sort((a, b) => Math.hypot(a.x, a.z) - Math.hypot(b.x, b.z)).slice(0, MAX_STATUES);
  const toStreet = ([x, z]: Vec2): number => {
    let near = Infinity;
    let turn = 0;
    for (const g of segments) {
      const c = closestOnSegment([x, z], g.a, g.b);
      const d = Math.hypot(c[0] - x, c[1] - z);
      if (d < near) { near = d; turn = cm(Math.atan2(c[0] - x, c[1] - z)); }
    }
    return turn;
  };
  // A statue faces the nearest street, where people see it from.
  for (const s of statues) s.turn = toStreet([s.x, s.z]);

  /* ---- trees: the mapped ones, then the mapped woods */
  const room = (p: Vec2): boolean => inPlay(p, 60) && !onStreet(p, 0.8) && !built(p, 0.8) && !inWater(p);
  const single = things.flatMap((f) => (f.kind === "tree" ? [local([f.at])[0]!] : [])).filter(room);
  const own = [...single];
  for (const f of things) if (f.kind === "row") for (const row of f.lines.map(local)) {
    let next = 0;
    let walked = 0;
    // A row is often mapped twice: as a line and as its trees. Between two of its own trees nothing is missing.
    const planted = own.flatMap((q) => {
      let far = 0;
      for (let i = 1; i < row.length; i += 1) {
        const c = closestOnSegment(q, row[i - 1]!, row[i]!);
        if (Math.hypot(c[0] - q[0], c[1] - q[1]) < BESIDE_ROW_M) return [far + Math.hypot(c[0] - row[i - 1]![0], c[1] - row[i - 1]![1])];
        far += Math.hypot(row[i]![0] - row[i - 1]![0], row[i]![1] - row[i - 1]![1]);
      }
      return [];
    }).sort((a, b) => a - b);
    const full = (along: number): boolean => planted.some((from, i) => along >= from && i + 1 < planted.length && along <= planted[i + 1]! && planted[i + 1]! - from <= OWN_TREES_M);
    for (let i = 1; i < row.length; i += 1) {
      const [a, b] = [row[i - 1]!, row[i]!];
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      for (; next < length; next += ROW_STEP_M) {
        const p = round2([a[0] + ((b[0] - a[0]) * next) / length, a[1] + ((b[1] - a[1]) * next) / length]);
        if (!full(walked + next) && room(p) && !single.some((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < ROW_STEP_M * 0.7)) single.push(p);
      }
      next -= length;
      walked += length;
    }
  }
  let trees = single.length <= MAX_TREES ? single
    : single.map((p, i) => ({ p, i, at: spread(i) })).sort((a, b) => a.at - b.at).slice(0, MAX_TREES).sort((a, b) => a.i - b.i).map(({ p }) => p);
  if (trees.length < MAX_TREES) {
    const grown: Vec2[] = [];
    for (const wood of input.woods.map(local)) {
      const [x0, z0, x1, z1] = boxOf(wood);
      for (let gx = Math.max(-half - 60, Math.floor(x0 / WOOD_STEP_M) * WOOD_STEP_M); gx <= Math.min(half + 60, x1); gx += WOOD_STEP_M) {
        for (let gz = Math.max(-half - 60, Math.floor(z0 / WOOD_STEP_M) * WOOD_STEP_M); gz <= Math.min(half + 60, z1); gz += WOOD_STEP_M) {
          const n = Math.round(gx) * 4001 + Math.round(gz);
          const p: Vec2 = [cm(gx + spread(n) * WOOD_STEP_M * 0.8), cm(gz + spread(n + 7) * WOOD_STEP_M * 0.8)];
          if (pointInRing(p, wood) && room(p) && !single.some((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < WOOD_STEP_M * 0.7)) grown.push(p);
        }
      }
    }
    const left = MAX_TREES - trees.length;
    trees = [...trees, ...(grown.length <= left ? grown : grown.map((p, i) => ({ p, at: spread(i) })).sort((a, b) => a.at - b.at).slice(0, left).map(({ p }) => p))];
  }

  /* ---- lamps and traffic lights, at the kerb */
  const free = (q: Vec2): boolean => inPlay(q, 60) && !onStreet(q, KERB_M - 0.1) && !built(q, 0.2) && !inWater(q);
  const atKerb = (p: Vec2): { at: Vec2; turn: number } | null => {
    let near = Infinity, at = p, turn = 0;
    for (const g of segments) {
      const c = closestOnSegment(p, g.a, g.b);
      const d = Math.hypot(p[0] - c[0], p[1] - c[1]);
      if (d - g.half >= near) continue;
      near = d - g.half;
      const length = Math.hypot(g.b[0] - g.a[0], g.b[1] - g.a[1]) || 1;
      const [ux, uz] = [(g.b[0] - g.a[0]) / length, (g.b[1] - g.a[1]) / length];
      // On the middle line there is no nearer side; the right one is taken.
      const side = (p[0] - c[0]) * -uz + (p[1] - c[1]) * ux < -0.01 ? -1 : 1;
      const out = g.half + KERB_M;
      at = d - g.half < KERB_M ? round2([c[0] - uz * side * out, c[1] + ux * side * out]) : p;
      turn = cm(Math.atan2(ux, uz));
    }
    if (free(at)) return { at, turn };
    // In the middle of a crossing the kerb of one street lies on the other: take the nearest corner.
    let corner: { at: Vec2; turn: number } | null = null;
    let nearest = CORNER_M;
    for (const g of segments) {
      const c = closestOnSegment(p, g.a, g.b);
      if (Math.hypot(p[0] - c[0], p[1] - c[1]) > g.half) continue;
      const length = Math.hypot(g.b[0] - g.a[0], g.b[1] - g.a[1]) || 1;
      const [ux, uz] = [(g.b[0] - g.a[0]) / length, (g.b[1] - g.a[1]) / length];
      const out = g.half + KERB_M;
      for (let k = 1; k < CORNER_M; k += 0.5) for (const along of [k, -k]) for (const side of [1, -1]) {
        const q = round2([c[0] + ux * along - uz * side * out, c[1] + uz * along + ux * side * out]);
        const d = Math.hypot(q[0] - p[0], q[1] - p[1]);
        if (d < nearest && free(q)) { nearest = d; corner = { at: q, turn: cm(Math.atan2(ux, uz)) }; }
      }
    }
    return corner;
  };
  const byDistance = <T extends { at: Vec2 }>(found: T[]): T[] => found.sort((a, b) => Math.hypot(...a.at) - Math.hypot(...b.at));
  const standing = (kind: "lamp" | "light") => byDistance(things.flatMap((f) => {
    const p = f.kind === kind ? local([f.at])[0]! : null;
    // A tile is far larger than the square, so most of what it holds is out of reach.
    const spot = p && inPlay(p, 80) ? atKerb(p) : null;
    return spot ? [spot] : [];
  }));
  const lamps = standing("lamp").slice(0, MAX_LAMPS).map(({ at }) => at);
  const lights: TrafficLight[] = [];
  for (const { at: [x, z], turn } of standing("light")) {
    if (lights.length < MAX_LIGHTS && !lights.some((l) => Math.hypot(l.x - x, l.z - z) < LIGHTS_APART_M)) lights.push({ x, z, turn });
  }

  /* ---- fences, walls, benches and bus stops */
  const street = things.filter((f): f is MappedStreetThing => f.kind === "barrier" || f.kind === "bench" || f.kind === "stop");
  const shoresNear = nearBoxes([...water, ...streams.rims, ...(shore?.wet ?? [])].flatMap((polygon) => polygon.flatMap((ring) => ring.map((a, i) => ({ a, b: ring[(i + 1) % ring.length]! })))), ({ a, b }) => boxOf([a, b]));
  const clear = (a: Vec2, b: Vec2, beside: number): boolean => {
    const middle: Vec2 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const [x0, z0, x1, z1] = boxOf([a, b]);
    const reaches = (c: Vec2, d: Vec2, by: number): boolean => Math.min(c[0], d[0]) < x1 + by && Math.max(c[0], d[0]) > x0 - by && Math.min(c[1], d[1]) < z1 + by && Math.max(c[1], d[1]) > z0 - by && apart(a, b, c, d) < by;
    return !streetsNear(middle).some((s) => reaches(s.a, s.b, s.half + beside))
      && !housesNear(middle).some(({ b: { footprint }, box }) => meets(box, [x0 - beside, z0 - beside, x1 + beside, z1 + beside]) && (pointInRing(a, footprint) || footprint.some((c, i) => reaches(c, footprint[(i + 1) % footprint.length]!, beside))))
      && !shoresNear(middle).some((edge) => reaches(edge.a, edge.b, beside)) && !inWater(a) && !onWetSand(a);
  };
  /** The nearest kerb with room for a bus stop. Between two carriageways the nearest one can lie on the other street. */
  const stopAt = (p: Vec2): { at: Vec2; turn: number } | null => {
    const kerbs = segments.flatMap((g) => {
      const c = closestOnSegment(p, g.a, g.b);
      const d = Math.hypot(p[0] - c[0], p[1] - c[1]);
      if (d - g.half > STOP_REACH_M) return [];
      const [out, length] = [g.half + KERB_M, Math.hypot(g.b[0] - g.a[0], g.b[1] - g.a[1]) || 1];
      const [nx, nz] = [-(g.b[1] - g.a[1]) / length, (g.b[0] - g.a[0]) / length];
      return [1, -1].map((side) => ({ at: round2([c[0] + nx * side * out, c[1] + nz * side * out]), turn: Math.atan2(-nx * side, -nz * side) }));
    }).map(({ at, turn }) => ({ at, turn, d: Math.hypot(at[0] - p[0], at[1] - p[1]) })).sort((a, b) => a.d - b.d);
    const beside = kerbs.find(({ at }) => free(at));
    if (beside) return beside;
    // In the middle of a crossing the kerb is round the corner. The point is on the street there, so that is where it looks.
    const corner = onStreet(p, 0) ? atKerb(p) : null;
    if (!corner) return null;
    const [ax, az] = [Math.cos(corner.turn), -Math.sin(corner.turn)];
    const side = (p[0] - corner.at[0]) * ax + (p[1] - corner.at[1]) * az >= 0 ? 1 : -1;
    return { at: corner.at, turn: Math.atan2(ax * side, az * side) };
  };
  const small = placeStreetThings(street, { local, inPlay, clear, toStreet, atKerb: stopAt });

  /* ---- open ground, each kind clear of those on top of it */
  const ground: { kind: GroundKind; polygons: Vec2[][][] }[] = [];
  const near = half + GROUND_VIEW_M;
  const nearFrame = toPaths([[[-near, -near], [near, -near], [near, near], [-near, near]]]);
  let above: PathsD = toPaths(water.flat());
  for (const kind of [...GROUND_KINDS].reverse()) {
    const rings = kind === "sand" ? [] : surfaces(kind, near);
    if (rings.length === 0 && (kind !== "sand" || sand.length === 0)) continue;
    // A beach is seen from far along the coast, so it is drawn as far as the water is.
    const whole = kind === "sand" ? sand : intersectD(unionD(toPaths(rings), FillRule.NonZero, PRECISION), nearFrame, FillRule.NonZero, PRECISION);
    const polygons = polygonsOf(differenceD(whole, above, FillRule.NonZero, PRECISION));
    above = unionD([...above, ...whole], FillRule.NonZero, PRECISION);
    if (polygons.length > 0) ground.unshift({ kind, polygons });
  }

  return { scenery: { water, decks, banks, spans, fountains, statues, ground, lights, things: small, streams, ...(shore ? { shore } : {}), ...(mapped ? { full: true as const } : {}) }, trees, lamps, bridgeTowers };
}
