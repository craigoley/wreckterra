import { Color, type BufferGeometry } from "three";
import type { StreetRail, Vec2 } from "../maps/city-compiler";
import { MeshBuilder, type V3 } from "./meshBuilder";

/** CityScene's ROAD_Y (0.02) plus 12 mm, so the rails lie on the road and its paint without a bump. */
export const STREET_RAIL_Y = 0.032;
const STEEL = new Color("#a7abae");
const SLOT = new Color("#151617");
const RAIL_WIDTH_M = 0.09;
const SLOT_WIDTH_M = 0.04;

/** One flat strip along a to b, `offset` metres to the side of the line, as an upward quad. */
function strip(builder: MeshBuilder, a: Vec2, b: Vec2, width: number, offset: number): void {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const length = Math.hypot(dx, dz);
  if (length === 0) return;
  const nx = dz / length;
  const nz = -dx / length;
  const near = offset - width / 2;
  const far = offset + width / 2;
  const corner = (p: Vec2, across: number): V3 => [p[0] + nx * across, STREET_RAIL_Y, p[1] + nz * across];
  builder.face([corner(a, near), corner(b, near), corner(b, far), corner(a, far)], [0, 1, 0]);
}

type Interval = [number, number];
type Triangle = [Vec2, Vec2, Vec2];

/** Pieces of asphalt that meet to within this are one surface: the meshes hold their corners as 32-bit floats. */
const SEAM_M = 0.001;

/** Every triangle of the drawn asphalt, seen from above. */
function trianglesOf(asphalt: readonly BufferGeometry[]): Triangle[] {
  return asphalt.flatMap((geometry) => {
    const position = geometry.getAttribute("position");
    const index = geometry.getIndex()!;
    const at = (i: number): Vec2 => [position.getX(index.getX(i)), position.getZ(index.getX(i))];
    return Array.from({ length: index.count / 3 }, (_, i): Triangle => [at(3 * i), at(3 * i + 1), at(3 * i + 2)]);
  });
}

/** Where the line from a along the unit vector u, 0 to length metres, runs inside a triangle. */
function insideTriangle(a: Vec2, u: Vec2, length: number, triangle: Triangle): Interval | null {
  const [p, q, r] = triangle;
  const turn = Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  if (turn === 0) return null;
  let from = 0;
  let to = length;
  for (const [c, d] of [[p, q], [q, r], [r, p]] as const) {
    const ex = d[0] - c[0];
    const ez = d[1] - c[1];
    const inside = turn * (ex * (a[1] - c[1]) - ez * (a[0] - c[0]));
    const gain = turn * (ex * u[1] - ez * u[0]);
    if (Math.abs(gain) < 1e-9) { if (inside < 0) return null; }
    else if (gain > 0) from = Math.max(from, -inside / gain);
    else to = Math.min(to, -inside / gain);
  }
  return from < to ? [from, to] : null;
}

/** The stretches that any of the intervals cover. */
function union(intervals: Interval[]): Interval[] {
  const joined: Interval[] = [];
  for (const [from, to] of intervals.sort((a, b) => a[0] - b[0])) {
    const last = joined[joined.length - 1];
    if (last && from <= last[1] + SEAM_M) last[1] = Math.max(last[1], to);
    else joined.push([from, to]);
  }
  return joined;
}

/** The stretches that both lists cover. */
function overlap(some: Interval[], others: Interval[]): Interval[] {
  return some.flatMap(([a, b]) => others.map(([c, d]): Interval => [Math.max(a, c), Math.min(b, d)]).filter(([from, to]) => from < to));
}

/** The parts of a rail that have drawn asphalt under both edges and the middle of every strip of it. */
function supportedSpans({ points, gauge, cable }: StreetRail, triangles: readonly Triangle[]): Array<[Vec2, Vec2]> {
  const across = [-gauge / 2, gauge / 2].flatMap((x) => [x - RAIL_WIDTH_M / 2, x, x + RAIL_WIDTH_M / 2]);
  if (cable) across.push(-SLOT_WIDTH_M / 2, SLOT_WIDTH_M / 2);
  const reach = gauge / 2 + RAIL_WIDTH_M / 2;
  return points.slice(1).flatMap((end, i): Array<[Vec2, Vec2]> => {
    const start = points[i]!;
    const length = Math.hypot(end[0] - start[0], end[1] - start[1]);
    if (length === 0) return [];
    const u: Vec2 = [(end[0] - start[0]) / length, (end[1] - start[1]) / length];
    const near = triangles.filter((triangle) => ([0, 1] as const).every((axis) =>
      Math.min(triangle[0][axis], triangle[1][axis], triangle[2][axis]) <= Math.max(start[axis], end[axis]) + reach
      && Math.max(triangle[0][axis], triangle[1][axis], triangle[2][axis]) >= Math.min(start[axis], end[axis]) - reach));
    let supported: Interval[] = near.length ? [[0, length]] : [];
    for (const x of across) {
      if (supported.length === 0) return [];
      const from: Vec2 = [start[0] + u[1] * x, start[1] - u[0] * x];
      supported = overlap(supported, union(near.map((triangle) => insideTriangle(from, u, length, triangle)).filter((interval) => interval !== null)));
    }
    const at = (along: number): Vec2 => [start[0] + u[0] * along, start[1] + u[1] * along];
    return supported.map(([from, to]) => [at(from), at(to)]);
  });
}

/**
 * Every rail and slot of a city in one geometry: two steel strips per line and, for a cable line, the dark slot between them.
 * Given the drawn roads and junctions, only what lies on them is kept.
 */
export function createStreetRailGeometry(rails: readonly StreetRail[], asphalt?: readonly BufferGeometry[]): BufferGeometry | null {
  const builder = new MeshBuilder();
  const triangles = asphalt && rails.length ? trianglesOf(asphalt) : [];
  for (const { points, gauge, cable } of rails) {
    const spans = asphalt ? supportedSpans({ id: 0, points, gauge, cable }, triangles) : points.slice(1).map((point, i) => [points[i]!, point] as [Vec2, Vec2]);
    for (const [a, b] of spans) {
      builder.paint(STEEL);
      for (const side of [-1, 1]) strip(builder, a, b, RAIL_WIDTH_M, side * gauge / 2);
      if (cable) {
        builder.paint(SLOT);
        strip(builder, a, b, SLOT_WIDTH_M, 0);
      }
    }
  }
  return builder.empty ? null : builder.toGeometry();
}
