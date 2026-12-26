import { Color, type BufferGeometry } from "three";
import { closestOnSegment, type Railway, type Vec2 } from "../maps/city-compiler";
import { MeshBuilder, type V3 } from "./meshBuilder";

const STEEL = new Color("#2f3532");
const RAIL = new Color("#5a5e60");
const GIRDER_HEIGHT = 0.9;
const SLAB_HEIGHT = 0.6;

function bar(builder: MeshBuilder, a: Vec2, b: Vec2, width: number, height: number, bottom: number, offset = 0): void {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const length = Math.hypot(dx, dz);
  if (length === 0) return;
  const nx = dz / length;
  const nz = -dx / length;
  const middle = bottom + height / 2;
  const p: V3 = [a[0] + nx * offset, middle, a[1] + nz * offset];
  const q: V3 = [b[0] + nx * offset, middle, b[1] + nz * offset];
  builder.beam(p, q, width, height);
  for (const [end, sign] of [[p, -1], [q, 1]] as const) {
    const left = end[0] - nx * width / 2;
    const right = end[0] + nx * width / 2;
    const near = end[2] - nz * width / 2;
    const far = end[2] + nz * width / 2;
    const top = bottom + height;
    builder.face([[left, bottom, near], [right, bottom, far], [right, top, far], [left, top, near]], [sign * dx / length, 0, sign * dz / length]);
  }
}

export function createRailwayDeckGeometry(railways: readonly Railway[]): BufferGeometry | null {
  const builder = new MeshBuilder();
  for (const { points, width, clearance, columns } of railways) {
    const slabBottom = clearance + GIRDER_HEIGHT;
    const slabTop = slabBottom + SLAB_HEIGHT;
    for (let i = 1; i < points.length; i += 1) {
      const a = points[i - 1]!;
      const b = points[i]!;
      builder.paint(STEEL);
      bar(builder, a, b, width, SLAB_HEIGHT, slabBottom);
      for (const side of [-1, 1]) bar(builder, a, b, 0.24, GIRDER_HEIGHT, clearance, side * (width / 2 - 0.12));
      builder.paint(RAIL);
      for (const side of [-1, 1]) bar(builder, a, b, 0.12, 0.13, slabTop, side * 0.72);
    }
    // Crossbeams carry the deck out to columns moved to the kerb.
    builder.paint(STEEL);
    for (const column of columns) {
      let nearest = points[0]!;
      let distance = Infinity;
      for (let i = 1; i < points.length; i += 1) {
        const point = closestOnSegment(column, points[i - 1]!, points[i]!);
        const gap = Math.hypot(point[0] - column[0], point[1] - column[1]);
        if (gap >= distance) continue;
        nearest = point;
        distance = gap;
      }
      if (distance > width / 2 + 0.05) bar(builder, column, nearest, 0.5, 0.45, clearance);
    }
  }
  return builder.empty ? null : builder.toGeometry();
}

export function createRailwayColumnGeometry(): BufferGeometry {
  const builder = new MeshBuilder();
  builder.paint(STEEL);
  builder.box(0, 0, 0.25, 0.25, 0, 1);
  builder.face([[-0.25, 0, -0.25], [0.25, 0, -0.25], [0.25, 0, 0.25], [-0.25, 0, 0.25]], [0, -1, 0]);
  return builder.toGeometry();
}
