/**
 * The small things that line a street: fences, walls, hedges, benches and bus stops, cut into the pieces a car knocks
 * over. Pure, like scenery-builder.ts, which hands in what is in the way.
 *
 * INVARIANT only-looks: the simulation never reads these. A car drives through them and the scene lets them fall, so a
 * place with them plays exactly like the same place without them.
 */
import { simplifyPathsD } from "clipper2-ts";
import { closestOnSegment, type Vec2 } from "./city-compiler";
import { BENCH_LONG_M, DEEP_M, SHELTER_LONG_M, type Barrier, type StreetThing } from "./scenery";
import type { LonLat } from "./tile-city";
import { atan2, cos, hypot, sin } from "../sim/exact-math";

/** A fence, wall or hedge along its lines, or a bench or bus stop at its point, in degrees. */
export type MappedStreetThing =
  | { kind: "barrier"; id: string; type: Barrier; lines: LonLat[][]; height?: number; colour?: string }
  /** `turn`, in radians, is where somebody who sits on it looks. */
  | { kind: "bench"; id: string; at: LonLat; turn?: number }
  | { kind: "stop"; id: string; at: LonLat; shelter: boolean };

/** What is in the way. */
export interface Surroundings {
  local(points: readonly LonLat[]): Vec2[];
  inPlay(p: Vec2, margin: number): boolean;
  /** Whether the strip along a line of a few metres, `beside` wide on both sides, is clear of every street, building and water. */
  clear(a: Vec2, b: Vec2, beside: number): boolean;
  /** The spot at the kerb nearest to a point, and the way from there to its street, in radians; null when there is no street beside it or no room. */
  atKerb(p: Vec2): { at: Vec2; turn: number } | null;
  /** The way to the nearest street, in radians. */
  toStreet(p: Vec2): number;
}

/** How long one piece of a fence is. Shorter ones look better when they fall, longer ones are fewer to draw. */
const PIECE_M = 2.6;
/** A shorter piece is a corner of a gate post, not worth drawing. */
const MIN_PIECE_M = 0.4;
/** Corners flatter than this are left out of a line. */
const FLAT_M = 0.2;
/** How far past the play square they are drawn. */
const THINGS_VIEW_M = 60;
/** The nearest ones, so a phone can draw them. */
export const MAX_BARRIERS = 1400;
export const MAX_BENCHES = 160;
export const MAX_STOPS = 60;
/** Lower than the camera, so none of them ever hides the car. */
const MAX_HEIGHT_M = 1.8;
const MIN_HEIGHT_M = 0.4;
const USUAL_HEIGHT_M: Record<Barrier, number> = { fence: 1.3, boards: 1.6, wall: 1, hedge: 1.1 };
/** A shelter stands this far behind the kerb. */
const SHELTER_BACK_M = 1.3;

/** Clear ground around everything. It covers what rounding to a centimetre moves. */
const SPARE_M = 0.05;

const cm = (v: number): number => Math.round(v * 100) / 100;
const nearest = <T extends { x: number; z: number }>(found: T[], most: number): T[] => found.map((t) => ({ t, d: hypot(t.x, t.z) })).sort((a, b) => a.d - b.d).slice(0, most).map(({ t }) => t);

/** A line without its flattest corners. An open line keeps both of its ends. */
const straighten = (line: readonly Vec2[]): Vec2[] => (line.length < 3 ? [...line] : simplifyPathsD([line.map(([x, y]) => ({ x, y }))], FLAT_M, false)[0]!.map((p): Vec2 => [p.x, p.y]));

/** Cut and place everything on open ground, clear of streets, buildings and water. */
export function placeStreetThings(mapped: readonly MappedStreetThing[], around: Surroundings): StreetThing[] {
  const { local, inPlay, clear, atKerb, toStreet } = around;
  /** Whether there is room for a thing of this length and depth, turned as it stands. */
  const room = ([x, z]: Vec2, turn: number, long: number, deep: number): boolean => {
    const [ux, uz] = [(cos(turn) * long) / 2, (-sin(turn) * long) / 2];
    return inPlay([x, z], THINGS_VIEW_M) && clear([x - ux, z - uz], [x + ux, z + uz], deep / 2 + SPARE_M);
  };

  const barriers: StreetThing[] = [];
  // A fence at a tile's edge is in both tiles, each time cut a little past the edge.
  const laid = new Map<string, { a: Vec2; b: Vec2 }[]>();
  for (const f of mapped) {
    if (f.kind !== "barrier") continue;
    const before = laid.get(f.id) ?? [];
    const now: { a: Vec2; b: Vec2 }[] = [];
    const height = cm(Math.min(MAX_HEIGHT_M, Math.max(MIN_HEIGHT_M, f.height ?? USUAL_HEIGHT_M[f.type])));
    for (const line of f.lines.map((points) => straighten(local(points)))) for (let i = 1; i < line.length; i += 1) {
      const [p, q] = [line[i - 1]!, line[i]!];
      const length = hypot(q[0] - p[0], q[1] - p[1]);
      if (length < MIN_PIECE_M) continue;
      const count = Math.max(1, Math.round(length / PIECE_M));
      const at = (k: number): Vec2 => [p[0] + ((q[0] - p[0]) * k) / count, p[1] + ((q[1] - p[1]) * k) / count];
      for (let k = 0; k < count; k += 1) {
        const [a, middle, b] = [at(k), at(k + 0.5), at(k + 1)];
        if (!inPlay(middle, THINGS_VIEW_M) || !clear(a, b, DEEP_M[f.type] / 2 + SPARE_M)) continue;
        if (before.some((other) => { const c = closestOnSegment(middle, other.a, other.b); return hypot(c[0] - middle[0], c[1] - middle[1]) < 0.3; })) continue;
        now.push({ a, b });
        barriers.push({ kind: f.type, x: cm(middle[0]), z: cm(middle[1]), turn: cm(atan2(-(b[1] - a[1]), b[0] - a[0])), long: cm(length / count), height, ...(f.colour ? { colour: f.colour } : {}) });
      }
    }
    laid.set(f.id, [...before, ...now]);
  }

  const seen = new Set<string>();
  const once = (id: string): boolean => !seen.has(id) && Boolean(seen.add(id));
  const benches = mapped.flatMap((f): StreetThing[] => {
    if (f.kind !== "bench" || !once(f.id)) return [];
    const p = local([f.at])[0]!;
    if (!inPlay(p, THINGS_VIEW_M)) return [];
    const turn = cm(f.turn ?? toStreet(p));
    return room(p, turn, BENCH_LONG_M, DEEP_M.bench) ? [{ kind: "bench", x: p[0], z: p[1], turn }] : [];
  });
  const stops = mapped.flatMap((f): StreetThing[] => {
    if (f.kind !== "stop" || !once(f.id)) return [];
    const p = local([f.at])[0]!;
    if (!inPlay(p, THINGS_VIEW_M)) return [];
    const spot = atKerb(p);
    if (!spot) return [];
    const { at: kerb, turn } = spot;
    const pole: StreetThing = { kind: "stop", x: kerb[0], z: kerb[1], turn: cm(turn) };
    if (!f.shelter) return [pole];
    // The open side of a shelter faces the street. Where it has no room, the pole alone stands.
    const [ox, oz] = [sin(turn), cos(turn)];
    const [along, back] = [SHELTER_LONG_M / 2 + 0.6, SHELTER_BACK_M];
    const middle: Vec2 = [cm(kerb[0] + oz * along - ox * back), cm(kerb[1] - ox * along - oz * back)];
    return room(middle, cm(turn), SHELTER_LONG_M, DEEP_M.shelter) ? [pole, { kind: "shelter", x: middle[0], z: middle[1], turn: cm(turn) }] : [pole];
  });
  return [...nearest(barriers, MAX_BARRIERS), ...nearest(benches, MAX_BENCHES), ...nearest(stops, MAX_STOPS)];
}
