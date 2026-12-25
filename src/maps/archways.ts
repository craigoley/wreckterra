/**
 * Archways: a building that stands right across a street, such as the tower of a bridge or a gatehouse, gets a way
 * through. The map draws both as plain outlines, and a car would otherwise meet a wall in the middle of the road.
 */
import { differenceD, EndType, FillRule, inflatePathsD, JoinType, simplifyPathsD } from "clipper2-ts";
import type { BuildingPart, Skin } from "./building-look";
import { pointInRing, segmentsIntersect, signedArea, type Building, type Road, type Vec2 } from "./city-compiler";

/** Room on each side of the roadway. */
const ARCH_MARGIN_M = 0.8;
/** How high the way through is, where the building is tall enough. */
const ARCH_HEIGHT_M = 7;
/** Lower than this there is no room for a car and a roof over it. */
const MIN_BUILDING_M = 5;
/** The building must keep standing on at least this share of its ground, so that nothing floats. */
const MIN_STANDING = 0.12;
const MIN_LEG_M2 = 1.5;
const PRECISION = 2;

const cm = (n: number): number => Math.round(n * 100) / 100;

/** The stretches of `line` that pass through `ring`: in on one side and out on another. A street that ends inside is a garage. */
function runsThrough(line: readonly Vec2[], ring: readonly Vec2[]): boolean {
  if (pointInRing(line[0]!, ring as Vec2[]) || pointInRing(line[line.length - 1]!, ring as Vec2[])) return false;
  return line.some((a, i) => i + 1 < line.length && ring.some((c, j) => segmentsIntersect(a, line[i + 1]!, c, ring[(j + 1) % ring.length]!)));
}

/** Open a way through every building that a street runs through. Buildings already drawn piece by piece stay as mapped. */
export function openArchways(buildings: readonly Building[], roads: readonly Road[]): Building[] {
  const lines = roads.map((r) => {
    const xs = r.points.map((p) => p[0]);
    const zs = r.points.map((p) => p[1]);
    return { road: r, box: [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)] as const };
  });
  const legsOf: Building[] = [];
  const opened = buildings.map((b): Building => {
    if (b.look?.whole || b.height < MIN_BUILDING_M) return b;
    const xs = b.footprint.map((p) => p[0]);
    const zs = b.footprint.map((p) => p[1]);
    const [x0, z0, x1, z1] = [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)];
    const through = lines.filter(({ road, box }) => box[0] <= x1 && box[2] >= x0 && box[1] <= z1 && box[3] >= z0 && road.points.length > 1 && runsThrough(road.points, b.footprint));
    if (through.length === 0) return b;
    const ways = through.flatMap(({ road }) => inflatePathsD([road.points.map(([x, y]) => ({ x, y }))], road.width / 2 + ARCH_MARGIN_M, JoinType.Round, EndType.Butt, 2, PRECISION, 0.25));
    const left = simplifyPathsD(differenceD([b.footprint.map(([x, y]) => ({ x, y }))], ways, FillRule.NonZero, PRECISION), 0.05)
      .map((path) => path.map((p): Vec2 => [cm(p.x), cm(p.y)]))
      .filter((ring) => ring.length >= 3 && signedArea(ring) >= MIN_LEG_M2);
    const legs = left.sort((a, c) => signedArea(c) - signedArea(a));
    if (legs.length === 0 || legs.reduce((sum, ring) => sum + signedArea(ring), 0) < MIN_STANDING * signedArea(b.footprint)) return b;

    const top = cm(Math.min(ARCH_HEIGHT_M, b.height * 0.7));
    const { use, parts = [], ...skin } = b.look ?? {};
    const { shape: _shape, rise: _rise, fall: _fall, across: _across, ...walls } = skin as Skin;
    const pieces: BuildingPart[] = [
      ...legs.map((ring): BuildingPart => ({ ...walls, shape: "flat", ring, from: 0, to: top })),
      { ...(skin as Skin), ring: b.footprint, from: top, to: b.height },
      ...parts,
    ];
    legs.slice(1).forEach((footprint, i) => legsOf.push({ id: -(b.id * 100 + i + 1), footprint, height: b.height, heightSource: b.heightSource, look: { parts: [], whole: true } }));
    return { ...b, footprint: legs[0]!, look: { ...skin, ...(use ? { use } : {}), parts: pieces, whole: true } };
  });
  return [...opened, ...legsOf];
}
