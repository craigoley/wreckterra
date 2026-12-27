import { Color, type BufferGeometry } from "three";
import type { Road, StreetRail, Vec2 } from "../maps/city-compiler";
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

function closestDistance(point: Vec2, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const length2 = dx * dx + dz * dz;
  const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dz) / length2));
  return Math.hypot(point[0] - a[0] - dx * t, point[1] - a[1] - dz * t);
}

/** One straight piece of road, with how far from its middle a rail's middle may lie and still be all on the road. */
interface RoadPiece { a: Vec2; b: Vec2; reach: number }

/** The road pieces that can carry any of the span start to end; the rest of the city need not be measured for it. */
function piecesNear(start: Vec2, end: Vec2, outer: number, roads: readonly Road[]): RoadPiece[] {
  const near: RoadPiece[] = [];
  for (const road of roads) {
    const reach = road.width / 2 - outer;
    if (reach < 0) continue;
    for (let i = 1; i < road.points.length; i += 1) {
      const a = road.points[i - 1]!;
      const b = road.points[i]!;
      const apart = [0, 1].some((axis) =>
        Math.min(a[axis]!, b[axis]!) - reach > Math.max(start[axis]!, end[axis]!) || Math.max(a[axis]!, b[axis]!) + reach < Math.min(start[axis]!, end[axis]!));
      if (!apart) near.push({ a, b, reach });
    }
  }
  return near;
}

/**
 * Keep only rail spans whose full steel width is supported by a rendered road surface. Each metre is checked at both ends and
 * the middle; supported metres that follow each other on a straight become one span, so a long rail stays a few triangles.
 */
function supportedSpans(rail: StreetRail, roads: readonly Road[]): Array<[Vec2, Vec2]> {
  const spans: Array<[Vec2, Vec2]> = [];
  for (let i = 1; i < rail.points.length; i += 1) {
    const start = rail.points[i - 1]!;
    const end = rail.points[i]!;
    const near = piecesNear(start, end, rail.gauge / 2 + RAIL_WIDTH_M / 2, roads);
    if (near.length === 0) continue;
    const steps = Math.max(1, Math.ceil(Math.hypot(end[0] - start[0], end[1] - start[1])));
    const at = (step: number): Vec2 => [start[0] + (end[0] - start[0]) * (step / steps), start[1] + (end[1] - start[1]) * (step / steps)];
    const fits = (step: number) => near.some(({ a, b, reach }) => closestDistance(at(step), a, b) <= reach);
    let from: number | null = null;
    let startFits = fits(0);
    for (let step = 0; step < steps; step += 1) {
      const endFits = fits(step + 1);
      const supported = startFits && endFits && fits(step + 0.5);
      if (supported && from === null) from = step;
      if (!supported && from !== null) { spans.push([at(from), at(step)]); from = null; }
      startFits = endFits;
    }
    if (from !== null) spans.push([at(from), end]);
  }
  return spans;
}

/** Every rail and slot of a city in one geometry: two steel strips per line and, for a cable line, the dark slot between them. */
export function createStreetRailGeometry(rails: readonly StreetRail[], roads?: readonly Road[]): BufferGeometry | null {
  const builder = new MeshBuilder();
  for (const { points, gauge, cable } of rails) {
    const spans = roads ? supportedSpans({ id: 0, points, gauge, cable }, roads) : points.slice(1).map((point, i) => [points[i]!, point] as [Vec2, Vec2]);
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
