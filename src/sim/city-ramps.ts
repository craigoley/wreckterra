import type { CityData } from "../maps/city-compiler";
import { createIndexedGeometry, type IndexedGeometry } from "../maps/midtown";
import type { PickupPad, Ramp } from "./contracts";
import { atan2, cos, hypot, sin } from "./exact-math";

/** A city match has this many jump ramps, when its streets have room for them. */
export const CITY_RAMPS = 3;
/** A ramp keeps this far from every spawn, pad and other ramp. */
export const RAMP_CLEAR_M = 20;
/** The first ramp is at least this far from the player's spawn, so it is not under the car at the start. */
const FIRST_RAMP_MIN_M = 30;
const MIN_EDGE_LENGTH_M = 50;
const MIN_EDGE_WIDTH_M = 8;
const END_MARGIN_M = 12;
const HALF_LENGTH_M = 2.5;
const MAX_HALF_WIDTH_M = 3;
const SEARCH_STEP_M = 3;

interface Candidate { ramp: Ramp; edge: number }

/** Is the whole footprint of the ramp on the road and clear of buildings? */
function footprintIsClear(ramp: Ramp, geometry: IndexedGeometry): boolean {
  const fx = sin(ramp.heading ?? 0);
  const fz = cos(ramp.heading ?? 0);
  for (const along of [-1, 0, 1]) {
    for (const across of [-1, 0, 1]) {
      const a = along * ramp.halfZ;
      const c = across * ramp.halfX;
      const x = ramp.x + fx * a + fz * c;
      const z = ramp.z + fz * a - fx * c;
      if (!geometry.onRoad(x, z) || geometry.solidAt(x, z)) return false;
    }
  }
  return geometry.contacts(ramp.x, ramp.z, hypot(ramp.halfX, ramp.halfZ)).length === 0;
}

/**
 * Where a city match's jump ramps lie: along the centre line of long, wide streets inside the play square, clear of
 * every spawn and pickup pad. Reads only the city data, with no random draw, so one city always gets the same ramps.
 * A city without room for three gets fewer, down to none.
 */
export function cityRamps(city: CityData, pads: readonly PickupPad[], geometry: IndexedGeometry = createIndexedGeometry(city)): Ramp[] {
  const { bounds, graph } = city;
  const inside = (x: number, z: number): boolean => x > bounds.minX && x < bounds.maxX && z > bounds.minZ && z < bounds.maxZ;
  const keep: readonly { x: number; z: number }[] = [...city.spawns, ...pads];
  const clearOfKeep = (x: number, z: number): boolean => keep.every((k) => hypot(k.x - x, k.z - z) >= RAMP_CLEAR_M);

  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  graph.edges.forEach((edge, index) => {
    const key = edge.from < edge.to ? `${edge.from}|${edge.to}` : `${edge.to}|${edge.from}`;
    if (seen.has(key)) return;
    const a = graph.nodes[edge.from];
    const b = graph.nodes[edge.to];
    if (!a || !b || !inside(a.x, a.z) || !inside(b.x, b.z)) return;
    const length = hypot(b.x - a.x, b.z - a.z);
    if (length < MIN_EDGE_LENGTH_M || edge.length < MIN_EDGE_LENGTH_M || edge.width < MIN_EDGE_WIDTH_M) return;
    seen.add(key);
    const heading = atan2(b.x - a.x, b.z - a.z);
    const halfX = Math.min(MAX_HALF_WIDTH_M, edge.width / 2 - 0.5);
    // From the middle of the street outwards, the first spot that is clear of the ends, spawns, pads and buildings.
    const room = length / 2 - END_MARGIN_M;
    for (let offset = 0; offset <= room + 1e-9; offset += SEARCH_STEP_M) {
      for (const sign of offset === 0 ? [1] : [-1, 1]) {
        const t = length / 2 + sign * offset;
        const x = a.x + ((b.x - a.x) * t) / length;
        const z = a.z + ((b.z - a.z) * t) / length;
        const ramp: Ramp = { x, z, halfX, halfZ: HALF_LENGTH_M, heading };
        if (clearOfKeep(x, z) && footprintIsClear(ramp, geometry)) {
          candidates.push({ ramp, edge: index });
          return;
        }
      }
    }
  });

  const origin = city.spawns[0] ?? { x: 0, z: 0 };
  const from = (c: Candidate, p: { x: number; z: number }): number => hypot(c.ramp.x - p.x, c.ramp.z - p.z);
  const chosen: Candidate[] = [];
  const first = candidates
    .filter((c) => from(c, origin) >= FIRST_RAMP_MIN_M)
    .sort((p, q) => from(p, origin) - from(q, origin) || p.edge - q.edge)[0];
  if (first) chosen.push(first);
  while (first && chosen.length < CITY_RAMPS) {
    let best: Candidate | null = null;
    let bestGap = -1;
    for (const c of candidates) {
      if (chosen.includes(c)) continue;
      const gap = Math.min(...chosen.map((o) => from(c, o.ramp)));
      if (gap < RAMP_CLEAR_M) continue;
      if (gap > bestGap || (gap === bestGap && best !== null && c.edge < best.edge)) { best = c; bestGap = gap; }
    }
    if (!best) break;
    chosen.push(best);
  }
  return chosen.map((c) => c.ramp);
}
