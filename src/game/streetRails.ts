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

function fitsRoad(point: Vec2, gauge: number, roads: readonly Road[]): boolean {
  const outer = gauge / 2 + RAIL_WIDTH_M / 2;
  return roads.some((road) => {
    if (road.width / 2 < outer) return false;
    for (let i = 1; i < road.points.length; i += 1) {
      if (closestDistance(point, road.points[i - 1]!, road.points[i]!) + outer <= road.width / 2) return true;
    }
    return false;
  });
}

/** Keep only rail spans whose full steel width is supported by a rendered road surface. */
function supportedSpans(rail: StreetRail, roads: readonly Road[]): Array<[Vec2, Vec2]> {
  const spans: Array<[Vec2, Vec2]> = [];
  for (let i = 1; i < rail.points.length; i += 1) {
    const start = rail.points[i - 1]!;
    const end = rail.points[i]!;
    const length = Math.hypot(end[0] - start[0], end[1] - start[1]);
    const steps = Math.max(1, Math.ceil(length));
    for (let step = 0; step < steps; step += 1) {
      const from = step / steps;
      const to = (step + 1) / steps;
      const a: Vec2 = [start[0] + (end[0] - start[0]) * from, start[1] + (end[1] - start[1]) * from];
      const b: Vec2 = [start[0] + (end[0] - start[0]) * to, start[1] + (end[1] - start[1]) * to];
      const midpoint: Vec2 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      if (fitsRoad(a, rail.gauge, roads) && fitsRoad(midpoint, rail.gauge, roads) && fitsRoad(b, rail.gauge, roads)) spans.push([a, b]);
    }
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
