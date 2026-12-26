import { Color, type BufferGeometry } from "three";
import type { StreetRail, Vec2 } from "../maps/city-compiler";
import { MeshBuilder, type V3 } from "./meshBuilder";

/** Height of the road surface in the city scene. */
export const ROAD_Y = 0.02;
/** The rails lie this far above the road, so they and its paint show without a bump. */
const LIFT_M = 0.012;
const RAIL_WIDTH_M = 0.09;
const SLOT_WIDTH_M = 0.04;
const STEEL = new Color("#a7abae");
const SLOT = new Color("#151617");

/** A flat strip of `width` along a -> b, moved `offset` to the side, lying at the height of the rails. */
function strip(builder: MeshBuilder, a: Vec2, b: Vec2, width: number, offset: number): void {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const length = Math.hypot(dx, dz);
  if (length === 0) return;
  const nx = dz / length;
  const nz = -dx / length;
  const near = offset - width / 2;
  const far = offset + width / 2;
  const y = ROAD_Y + LIFT_M;
  builder.face([[a[0] + nx * near, y, a[1] + nz * near], [b[0] + nx * near, y, b[1] + nz * near], [b[0] + nx * far, y, b[1] + nz * far], [a[0] + nx * far, y, a[1] + nz * far]] as V3[], [0, 1, 0]);
}

/** Every rail and slot of a city in one flat geometry, or null when the city has none. */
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
