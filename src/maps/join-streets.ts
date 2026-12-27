/**
 * Streets that meet on the ground meet in the street graph too. The map tiles draw every street as a line of its own, cut
 * at each tile's edge, and say nothing about where two of them share a junction. Without this, the cars that follow the
 * graph would find no way from one street into the next. Everything is driven at ground level, so a crossing is a junction.
 */
import { createSpatialIndex } from "./spatial-index";
import type { Vec2 } from "./city-compiler";
import { hypot } from "../sim/exact-math";

/** A street end this close to another street joins it: the tiles round every point to a grid. */
const JOIN_M = 2.5;
/** A crossing this close to a corner uses that corner. */
const CORNER_M = 1.5;
const CELL_M = 32;

export interface StreetLine { nodes: number[] }

/**
 * Add the missing shared nodes to `streets`. `at` gives a node's place, and `add` makes a node on the way from node `a`
 * to node `b`. Lines that already share a node are left as they are.
 */
export function joinStreets(streets: readonly StreetLine[], at: (node: number) => Vec2, add: (a: number, b: number, t: number) => number): void {
  const segments = streets.flatMap((street) => street.nodes.slice(1).map((b, i) => ({ street, i, a: street.nodes[i]!, b, cuts: [] as { t: number; node: number }[] })));
  if (segments.length === 0) return;
  const points = streets.flatMap((s) => s.nodes.map(at));
  const xs = points.map((p) => p[0]);
  const zs = points.map((p) => p[1]);
  const [minX, maxX, minZ, maxZ] = [xs, zs].flatMap((v) => [v.reduce((m, n) => Math.min(m, n), Infinity), v.reduce((m, n) => Math.max(m, n), -Infinity)]) as [number, number, number, number];
  const grid = createSpatialIndex({ minX, maxX, minZ, maxZ }, CELL_M, segments.length);
  const box = (a: Vec2, b: Vec2, by: number): [number, number, number, number] => [Math.min(a[0], b[0]) - by, Math.min(a[1], b[1]) - by, Math.max(a[0], b[0]) + by, Math.max(a[1], b[1]) + by];
  segments.forEach((s, i) => grid.insert(i, ...box(at(s.a), at(s.b), 0)));

  // Ends that lie together become one node.
  const same = new Map<number, number>();
  const settled = (node: number): number => { let n = node; while (same.has(n)) n = same.get(n)!; return n; };
  const merge = (a: number, b: number): void => {
    const [x, y] = [settled(a), settled(b)];
    if (x !== y) same.set(Math.max(x, y), Math.min(x, y));
  };
  const apart = (p: Vec2, q: Vec2): number => hypot(p[0] - q[0], p[1] - q[1]);

  const each = (a: Vec2, b: Vec2, by: number, visit: (segment: (typeof segments)[number], index: number) => void): void => {
    grid.query(...box(a, b, by), (i) => visit(segments[i]!, i));
  };

  segments.forEach((s, i) => {
    const [a, b] = [at(s.a), at(s.b)];
    each(a, b, 0, (o, j) => {
      if (j <= i || o.a === s.a || o.a === s.b || o.b === s.a || o.b === s.b) return;
      const [c, d] = [at(o.a), at(o.b)];
      const [ux, uz, vx, vz] = [b[0] - a[0], b[1] - a[1], d[0] - c[0], d[1] - c[1]];
      const cross = ux * vz - uz * vx;
      if (Math.abs(cross) < 1e-9) return;
      const t = ((c[0] - a[0]) * vz - (c[1] - a[1]) * vx) / cross;
      const u = ((c[0] - a[0]) * uz - (c[1] - a[1]) * ux) / cross;
      if (t < 0 || t > 1 || u < 0 || u > 1) return;
      const p: Vec2 = [a[0] + ux * t, a[1] + uz * t];
      const mine = apart(p, a) < CORNER_M ? s.a : apart(p, b) < CORNER_M ? s.b : null;
      const theirs = apart(p, c) < CORNER_M ? o.a : apart(p, d) < CORNER_M ? o.b : null;
      if (mine !== null && theirs !== null) return merge(mine, theirs);
      const node = mine ?? theirs ?? add(s.a, s.b, t);
      if (mine === null) s.cuts.push({ t, node });
      if (theirs === null) o.cuts.push({ t: u, node });
    });
  });

  for (const street of streets) {
    for (const end of new Set([street.nodes[0]!, street.nodes[street.nodes.length - 1]!])) {
      const p = at(end);
      each(p, p, JOIN_M, (o) => {
        if (o.street === street || o.a === end || o.b === end) return;
        const [c, d] = [at(o.a), at(o.b)];
        const [vx, vz] = [d[0] - c[0], d[1] - c[1]];
        const len2 = vx * vx + vz * vz;
        const u = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - c[0]) * vx + (p[1] - c[1]) * vz) / len2));
        if (apart(p, [c[0] + vx * u, c[1] + vz * u]) > JOIN_M) return;
        if (apart(p, c) <= JOIN_M) return merge(end, o.a);
        if (apart(p, d) <= JOIN_M) return merge(end, o.b);
        if (!o.cuts.some((cut) => settled(cut.node) === settled(end))) o.cuts.push({ t: u, node: end });
      });
    }
  }

  const bySegment = new Map(streets.map((street) => [street, [] as typeof segments]));
  for (const s of segments) bySegment.get(s.street)!.push(s);
  for (const [street, own] of bySegment) {
    const nodes = own.flatMap((s) => [s.a, ...s.cuts.sort((p, q) => p.t - q.t).map((cut) => cut.node)]);
    nodes.push(street.nodes[street.nodes.length - 1]!);
    street.nodes = nodes.map(settled).filter((node, i, all) => i === 0 || node !== all[i - 1]);
  }
}
