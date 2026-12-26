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

/** Whether a point lies in one of these shapes. Built once for a place, and asked for every car in every frame. */
export function createFords(water: readonly Vec2[][][] = []): (x: number, z: number) => boolean {
  const shapes = water.map((rings) => {
    const [xs, zs] = [rings[0]!.map((p) => p[0]), rings[0]!.map((p) => p[1])];
    return { rings, minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs) };
  });
  return (x, z) => shapes.some(({ rings, minX, maxX, minZ, maxZ }) => x >= minX && x <= maxX && z >= minZ && z <= maxZ
    && pointInRing([x, z], rings[0]!) && !rings.slice(1).some((hole) => pointInRing([x, z], hole)));
}
