/**
 * Where a car splashes: the streams and ditches it drives through. Drawing only. The simulation knows nothing of them, so
 * they slow no car and change no match.
 */
import { pointInRing, type Vec2 } from "../maps/city-compiler";

/** Slower than this a car wades through without a splash, in metres a second. */
export const SPLASH_SPEED = 3;
/** Drops a car throws up as it goes in, and at most this many each beat while it drives along a stream. */
export const SPLASH_DROPS = 16;
export const SPRAY_DROPS = 4;

/** Finds where a car that drove straight from `a` to `b` was in the water: at `b` if it is there still, or between where it went in and came out. */
export type Fords = (a: Vec2, b: Vec2) => { at: Vec2; still: boolean } | null;

/** Built once for a place, and asked for every car in every frame. */
export function createFords(water: readonly Vec2[][][] = []): Fords {
  const shapes = water.map((rings) => {
    const [xs, zs] = [rings[0]!.map((p) => p[0]), rings[0]!.map((p) => p[1])];
    return { rings, minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs) };
  });
  return (a, b) => {
    let [first, last] = [Infinity, -Infinity];
    const [dx, dz] = [b[0] - a[0], b[1] - a[1]];
    for (const { rings, minX, maxX, minZ, maxZ } of shapes) {
      if (Math.max(a[0], b[0]) < minX || Math.min(a[0], b[0]) > maxX || Math.max(a[1], b[1]) < minZ || Math.min(a[1], b[1]) > maxZ) continue;
      if (pointInRing(b, rings[0]!) && !rings.slice(1).some((hole) => pointInRing(b, hole))) return { at: b, still: true };
      for (const ring of rings) for (let i = 0; i < ring.length; i += 1) {
        const [c, d] = [ring[i]!, ring[(i + 1) % ring.length]!];
        const [ex, ez] = [d[0] - c[0], d[1] - c[1]];
        const cross = dx * ez - dz * ex;
        if (cross === 0) continue;
        const t = ((c[0] - a[0]) * ez - (c[1] - a[1]) * ex) / cross;
        const u = ((c[0] - a[0]) * dz - (c[1] - a[1]) * dx) / cross;
        if (t < 0 || t > 1 || u < 0 || u > 1) continue;
        first = Math.min(first, t);
        last = Math.max(last, t);
      }
    }
    const t = (first + last) / 2;
    return last < 0 ? null : { at: [a[0] + dx * t, a[1] + dz * t], still: false };
  };
}
