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

/** One stretch of water on a car's way: its middle, whether the way began in it, and whether it ended there. */
export interface Dip { at: Vec2; begun: boolean; still: boolean }
/** The stretches of water on the straight way from `a` to `b`, in order. A slow phone draws so seldom that one way can lead through two ditches. */
export type Fords = (a: Vec2, b: Vec2) => readonly Dip[];

const DRY: readonly Dip[] = [];

/** Built once for a place, and asked for every car in every frame. */
export function createFords(water: readonly Vec2[][][] = []): Fords {
  const shapes = water.map((rings) => {
    const [xs, zs] = [rings[0]!.map((p) => p[0]), rings[0]!.map((p) => p[1])];
    return { rings, minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs) };
  });
  return (a, b) => {
    const near = shapes.filter(({ minX, maxX, minZ, maxZ }) => Math.max(a[0], b[0]) >= minX && Math.min(a[0], b[0]) <= maxX && Math.max(a[1], b[1]) >= minZ && Math.min(a[1], b[1]) <= maxZ);
    if (near.length === 0) return DRY;
    const [dx, dz] = [b[0] - a[0], b[1] - a[1]];
    const at = (t: number): Vec2 => [a[0] + dx * t, a[1] + dz * t];
    const edges = [0, 1];
    for (const { rings } of near) for (const ring of rings) for (let i = 0; i < ring.length; i += 1) {
      const [c, d] = [ring[i]!, ring[(i + 1) % ring.length]!];
      const [ex, ez] = [d[0] - c[0], d[1] - c[1]];
      const cross = dx * ez - dz * ex;
      if (cross === 0) continue;
      const t = ((c[0] - a[0]) * ez - (c[1] - a[1]) * ex) / cross;
      const u = ((c[0] - a[0]) * dz - (c[1] - a[1]) * dx) / cross;
      if (t > 0 && t < 1 && u >= 0 && u <= 1) edges.push(t);
    }
    edges.sort((p, q) => p - q);
    // Between two edges the way is all wet or all dry.
    const wet: [number, number][] = [];
    for (let i = 1; i < edges.length; i += 1) {
      const [from, to] = [edges[i - 1]!, edges[i]!];
      const p = at((from + to) / 2);
      if (from === to || !near.some(({ rings }) => pointInRing(p, rings[0]!) && !rings.slice(1).some((hole) => pointInRing(p, hole)))) continue;
      const last = wet[wet.length - 1];
      if (last && last[1] === from) last[1] = to; else wet.push([from, to]);
    }
    return wet.map(([from, to]) => ({ at: at((from + to) / 2), begun: from === 0, still: to === 1 }));
  };
}
