/**
 * Tiles cut a building that lies across their edge, and each tile holds its own piece with the same id. Drawn as they
 * are, the pieces overlap and flicker, so they are put together again.
 */
import { FillRule, unionD } from "clipper2-ts";
import type { LonLat, TileFeature } from "./tile-city";

/** Seven decimals of a degree: about a centimetre. */
const PRECISION = 7;

const area = (ring: readonly { x: number; y: number }[]): number => ring.reduce((sum, p, i) => { const q = ring[(i + 1) % ring.length]!; return sum + p.x * q.y - q.x * p.y; }, 0) / 2;

/** Join the polygons that share an `id` property. Features without one, or with an id of their own, stay as they are. */
export function joinAcrossTiles(features: readonly TileFeature[]): TileFeature[] {
  const pieces = new Map<string, TileFeature[]>();
  const keyOf = (f: TileFeature): string | null => (typeof f.properties.id === "string" && f.geometry === "Polygon" ? f.properties.id : null);
  for (const f of features) { const key = keyOf(f); if (key) pieces.set(key, [...(pieces.get(key) ?? []), f]); }
  return features.flatMap((f) => {
    const key = keyOf(f);
    const same = key ? pieces.get(key)! : [f];
    if (same.length < 2) return [f];
    if (same[0] !== f) return [];
    const rings = same.flatMap((piece) => piece.parts).map((ring) => {
      const path = ring.map(([x, y]) => ({ x, y }));
      return area(path) >= 0 ? path : path.reverse();
    });
    const joined = unionD(rings, FillRule.NonZero, PRECISION).filter((ring) => area(ring) > 0);
    const parts = joined.map((ring) => [...ring, ring[0]!].map((p): LonLat => [p.x, p.y]));
    return parts.length > 0 ? [{ ...f, parts }] : [f];
  });
}
