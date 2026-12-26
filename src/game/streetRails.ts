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

/** Every rail and slot of a city in one geometry: two steel strips per line and, for a cable line, the dark slot between them. */
export function createStreetRailGeometry(rails: readonly StreetRail[]): BufferGeometry | null {
  const builder = new MeshBuilder();
  for (const { points, gauge, cable } of rails) {
    for (let i = 1; i < points.length; i += 1) {
      const a = points[i - 1]!;
      const b = points[i]!;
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
