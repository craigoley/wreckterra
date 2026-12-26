/**
 * Building shapes: walls, storefronts and roofs for one body or for each piece the map gives. Drawing only; what a car
 * hits is the footprint in the simulation.
 */
import { Color } from "three";
import type { BuildingPart, RoofShape, Skin } from "../maps/building-look";
import { pointInRing, type Building, type Vec2 } from "../maps/city-compiler";
import { buildingStyle, footprintArea, soften, type BuildingStyle, type regionStyle } from "./buildingStyle";
import type { CityLook } from "./cityLook";
import { BAY_WIDTH_M, DOOR_FLOOR_M, FLOOR_HEIGHT_M, GROUND_FLOOR_M, STREET_KINDS, WALL_KINDS } from "./cityMaterials";
import { MeshBuilder, type V2, type V3 } from "./meshBuilder";

export interface BuildingBuilders { upper: MeshBuilder[]; ground: MeshBuilder[]; roof: MeshBuilder[] }

export function createBuildingBuilders(): BuildingBuilders {
  return { upper: WALL_KINDS.map(() => new MeshBuilder()), ground: STREET_KINDS.map(() => new MeshBuilder()), roof: [new MeshBuilder()] };
}

/** Roofs with a ridge, seen end on: how far from the ridge (0 to 1 each way) and how high (0 to 1). */
const PROFILES: Partial<Record<RoofShape, readonly V2[]>> = {
  gabled: [[-1, 0], [0, 1], [1, 0]],
  gambrel: [[-1, 0], [-0.6, 0.7], [0, 1], [0.6, 0.7], [1, 0]],
  round: Array.from({ length: 7 }, (_, i): V2 => { const t = -1 + i / 3; return [t, Math.sqrt(Math.max(0, 1 - t * t))]; }),
  skillion: [[-1, 1], [1, 0]],
};
/** Roofs that rise from every side towards the middle: how far in (0 is the wall, 1 the middle) and how high. */
const RISES: Partial<Record<RoofShape, readonly V2[]>> = {
  pyramidal: [[0, 0], [1, 1]],
  mansard: [[0, 0], [0.22, 1], [1, 1]],
  dome: Array.from({ length: 6 }, (_, i): V2 => [1 - Math.cos((i / 5) * (Math.PI / 2)), Math.sin((i / 5) * (Math.PI / 2))]),
  onion: [[0, 0], [-0.12, 0.2], [-0.05, 0.42], [0.35, 0.62], [0.8, 0.8], [1, 1]],
};

interface Frame { cx: number; cz: number; ax: number; az: number; along: number; across: number; mid: number; midAlong: number }

/** The box around a ring, turned to its longest wall. `ax, az` points along the box's long side. */
function frameOf(ring: readonly Vec2[], turn?: { ax: number; az: number }): Frame {
  let ax = 1, az = 0, longest = 0;
  if (turn) ({ ax, az } = turn);
  else ring.forEach((a, i) => {
    const b = ring[(i + 1) % ring.length]!;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len > longest) { longest = len; ax = (b[0] - a[0]) / len; az = (b[1] - a[1]) / len; }
  });
  const [cx, cz] = ring[0]!;
  const us = ring.map((p) => (p[0] - cx) * ax + (p[1] - cz) * az);
  const vs = ring.map((p) => -(p[0] - cx) * az + (p[1] - cz) * ax);
  const [u0, u1, v0, v1] = [Math.min(...us), Math.max(...us), Math.min(...vs), Math.max(...vs)];
  if (!turn && v1 - v0 > u1 - u0) return frameOf(ring, { ax: -az, az: ax });
  return { cx, cz, ax, az, along: (u1 - u0) / 2, across: (v1 - v0) / 2, mid: (v0 + v1) / 2, midAlong: (u0 + u1) / 2 };
}

const offsetOf = (f: Frame, p: Vec2): number => (f.across < 1e-6 ? 0 : (-(p[0] - f.cx) * f.az + (p[1] - f.cz) * f.ax - f.mid) / f.across);

/** Keep the part of a ring where `side(p) >= 0`. */
function clipRing(ring: readonly Vec2[], side: (p: Vec2) => number): Vec2[] {
  const kept: Vec2[] = [];
  ring.forEach((a, i) => {
    const b = ring[(i + 1) % ring.length]!;
    const da = side(a), db = side(b);
    if (da >= 0) kept.push(a);
    if (da > 0 !== db > 0 && Math.abs(da - db) > 1e-9 && da !== 0 && db !== 0) {
      const t = da / (da - db);
      kept.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  });
  return kept;
}

function heightAt(profile: readonly V2[], t: number): number {
  for (let i = 1; i < profile.length; i += 1) {
    const [t0, h0] = profile[i - 1]!, [t1, h1] = profile[i]!;
    if (t <= t1 || i === profile.length - 1) return h0 + (h1 - h0) * Math.min(1, Math.max(0, (t - t0) / (t1 - t0)));
  }
  return 0;
}

function slopeNormal(a: V3, b: V3, c: V3): V3 {
  const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
  const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
  const n: V3 = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
  const len = Math.hypot(...n) || 1;
  const up = n[1] < 0 ? -1 : 1;
  return [(n[0] / len) * up, (n[1] / len) * up, (n[2] / len) * up];
}

function middle(ring: readonly Vec2[]): Vec2 {
  let twice = 0, x = 0, z = 0;
  const [ox, oz] = ring[0]!;
  ring.forEach((p, i) => {
    const q = ring[(i + 1) % ring.length]!;
    const cross = (p[0] - ox) * (q[1] - oz) - (q[0] - ox) * (p[1] - oz);
    twice += cross; x += (p[0] + q[0] - 2 * ox) * cross; z += (p[1] + q[1] - 2 * oz) * cross;
  });
  return Math.abs(twice) < 1e-6 ? [ox, oz] : [ox + x / (3 * twice), oz + z / (3 * twice)];
}

/** Can every wall be seen from the middle? Only then may a roof lean in towards it without folding over. */
function opensToMiddle(ring: readonly Vec2[], [x, z]: Vec2): boolean {
  return ring.every((a, i) => { const b = ring[(i + 1) % ring.length]!; return (a[0] - x) * (b[1] - z) - (b[0] - x) * (a[1] - z) > -0.05; });
}

/** The roof the footprint can carry: one that leans in from every side needs a plain outline. */
function buildable(shape: RoofShape, ring: readonly Vec2[]): RoofShape {
  if (shape === "flat" || PROFILES[shape] || opensToMiddle(ring, middle(ring))) return shape;
  return shape === "hipped" || shape === "pyramidal" ? "gabled" : "flat";
}

const PITCH = 0.62;

function riseOf(shape: RoofShape, body: number, across: number, mapped: number | undefined): number {
  if (shape === "flat") return 0;
  const usual = shape === "dome" || shape === "onion" ? across : shape === "mansard" ? 4 : shape === "skillion" ? Math.min(3, across * 0.5) : across * PITCH;
  return Math.min(mapped ?? usual, mapped ? body : body * 0.55, mapped ? Infinity : 9);
}

/** A spot of bare wall in every wall texture. */
const PLAIN: V2 = [0, 0.1];
/** How much taller than usual the storeys of a public building are. */
const LOFTY = 1.6;
const PARAPET_M = 0.8;
/** Walls shorter than this are corners and piers: they get wall, not a squeezed window. */
const NARROW_M = 1.5;

/** Two walls that meet at less than this angle (its cosine) are one curved front, and windows run on around it. */
const CURVE_COS = 0.85;

/** Where each wall starts and ends along its front, in whole window bays per front; an equal start and end is bare wall. */
function windowBays(ring: readonly Vec2[], narrowest: number): (readonly [number, number])[] {
  const n = ring.length;
  const walls = ring.map((a, i) => { const b = ring[(i + 1) % n]!; const dx = b[0] - a[0], dz = b[1] - a[1]; return { dx, dz, len: Math.hypot(dx, dz) }; });
  const corner = (i: number): boolean => { const p = walls[(i + n - 1) % n]!, q = walls[i]!; return p.dx * q.dx + p.dz * q.dz < CURVE_COS * p.len * q.len; };
  const first = Math.max(0, walls.findIndex((_, i) => corner(i)));
  const bays: (readonly [number, number])[] = Array.from({ length: n }, () => [0, 0]);
  for (let from = 0; from < n;) {
    let to = from + 1;
    while (to < n && !corner((first + to) % n)) to += 1;
    const front = Array.from({ length: to - from }, (_, k) => (first + from + k) % n);
    const total = front.reduce((sum, i) => sum + walls[i]!.len, 0);
    const count = total < narrowest ? 0 : Math.max(1, Math.round(total / BAY_WIDTH_M));
    let along = 0;
    for (const i of front) { const start = along; along += walls[i]!.len; bays[i] = [(start / total) * count, (along / total) * count]; }
    from = to;
  }
  return bays;
}

interface Body { ring: readonly Vec2[]; from: number; to: number; skin: Skin; id: number }

function addBody({ ring, from, to, skin, id }: Body, style: BuildingStyle, out: BuildingBuilders): void {
  const shape = buildable(style.shape, ring);
  const roof = out.roof[0]!;
  let frame = frameOf(ring);
  if (shape === "skillion") {
    // A one-slope roof falls towards a compass direction (north is -z); unmapped, it falls across the short side.
    const fall = skin.fall === undefined ? null : (skin.fall * Math.PI) / 180;
    if (fall !== null) frame = frameOf(ring, { ax: -Math.cos(fall), az: -Math.sin(fall) });
  } else if (skin.across) frame = frameOf(ring, { ax: -frame.az, az: frame.ax });
  const rise = riseOf(shape, to - from, frame.across, skin.rise);
  const eave = to - rise;
  const profile = PROFILES[shape];
  const topAt = (p: Vec2): number => (profile ? eave + rise * heightAt(profile, offsetOf(frame, p)) : eave);

  const walls: MeshBuilder = out.upper[WALL_KINDS.indexOf(style.walls === "plain" ? "stone" : style.walls)]!;
  walls.paint(style.wall);
  const atStreet = from < 1 && style.street !== "none" && eave - from > 2.4;
  const band = style.street === "shops" && eave - from >= GROUND_FLOOR_M ? GROUND_FLOOR_M : DOOR_FLOOR_M;
  const street = out.ground[STREET_KINDS.indexOf(band === GROUND_FLOOR_M ? "shops" : "doors")]!;
  if (atStreet) street.paint(style.wall);
  const base = atStreet ? Math.min(eave, from + band) : from;
  // Tall windows take two floors each, so those walls have an even number of them.
  const step = style.walls === "arched" ? 2 : 1;
  const floors = step * Math.max(1, Math.round((eave - base) / (FLOOR_HEIGHT_M * step * (style.lofty ? LOFTY : 1))));
  // Whole bays and whole floors per front, so no window is cut by a corner or a cornice.
  const bays = windowBays(ring, style.walls === "arched" ? BAY_WIDTH_M * 0.8 : NARROW_M);

  ring.forEach((a, i) => {
    const c = ring[(i + 1) % ring.length]!;
    const dx = c[0] - a[0], dz = c[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 1e-6) return;
    const normal: V3 = [dz / len, 0, -dx / len];
    const [b0, b1] = bays[i]!;
    // The picture is four bays wide; starting it elsewhere per building keeps neighbours from lighting the same windows.
    const [u0, u1] = [((id % 4) + b0) / 4, ((id % 4) + b1) / 4];
    const wall = (builder: MeshBuilder, low: number, high: number, v0: number, v1: number): void => {
      if (high - low > 0.05) builder.quad([[a[0], low, a[1]], [c[0], low, c[1]], [c[0], high, c[1]], [a[0], high, a[1]]], [[u0, v0], [u1, v0], [u1, v1], [u0, v1]], normal);
    };
    if (atStreet && band === GROUND_FLOOR_M) {
      // Four different shops share a picture eight bays wide; which one a building starts with differs.
      const [s0, s1] = [(id % 4) / 4 + b0 / 8, (id % 4) / 4 + b1 / 8];
      street.quad([[a[0], from, a[1]], [c[0], from, c[1]], [c[0], base, c[1]], [a[0], base, a[1]]], [[s0, 0], [s1, 0], [s1, 1], [s0, 1]], normal);
    } else if (atStreet) wall(street, from, base, 0, (base - from) / band);
    if (style.walls !== "plain") wall(walls, base, eave, 0, floors / 4);
    else if (eave - base > 0.05) walls.face([[a[0], base, a[1]], [c[0], base, c[1]], [c[0], eave, c[1]], [a[0], eave, a[1]]], normal, [PLAIN, PLAIN, PLAIN, PLAIN]);
    if (profile) {
      // The wall under a sloping roof, cut where the slope changes. It stays plain: a window here would be cut off.
      const ta = offsetOf(frame, a), tc = offsetOf(frame, c);
      const cuts = profile.map(([t]) => (Math.abs(tc - ta) < 1e-6 ? -1 : (t - ta) / (tc - ta))).filter((s) => s > 0.001 && s < 0.999);
      const stops = [0, ...cuts, 1].sort((p, q) => p - q);
      for (let k = 1; k < stops.length; k += 1) {
        const p: Vec2 = [a[0] + dx * stops[k - 1]!, a[1] + dz * stops[k - 1]!];
        const q: Vec2 = [a[0] + dx * stops[k]!, a[1] + dz * stops[k]!];
        const [hp, hq] = [topAt(p), topAt(q)];
        if (Math.max(hp, hq) - eave < 0.05) continue;
        walls.face([[p[0], eave, p[1]], [q[0], eave, q[1]], [q[0], hq, q[1]], [p[0], hp, p[1]]], normal, [PLAIN, PLAIN, PLAIN, PLAIN]);
      }
    } else if (shape === "flat" && eave - from > 7) {
      roof.paint(style.wall);
      roof.face([[a[0], eave, a[1]], [c[0], eave, c[1]], [c[0], eave + PARAPET_M, c[1]], [a[0], eave + PARAPET_M, a[1]]], normal);
    }
  });

  roof.paint(style.roof);
  if (profile) {
    for (let k = 1; k < profile.length; k += 1) {
      const [t0, h0] = profile[k - 1]!, [t1, h1] = profile[k]!;
      const strip = clipRing(clipRing(ring, (p) => offsetOf(frame, p) - t0), (p) => t1 - offsetOf(frame, p));
      if (strip.length < 3) continue;
      const drop = (rise * (h1 - h0)) / ((t1 - t0) * (frame.across || 1));
      const len = Math.hypot(drop, 1);
      // Across the ridge is (-az, ax) in the ground plane; the slope leans away from the way it climbs.
      roof.surface(strip, (p) => eave + rise * (h0 + ((h1 - h0) * (offsetOf(frame, p) - t0)) / (t1 - t0)), [(frame.az * drop) / len, 1 / len, (-frame.ax * drop) / len]);
    }
    return;
  }
  if (shape === "flat") { roof.polygon(ring, eave, 1); return; }
  const centre = middle(ring);
  const along = (p: Vec2): number => (p[0] - frame.cx) * frame.ax + (p[1] - frame.cz) * frame.az - frame.midAlong;
  const ridge = shape === "hipped" ? Math.max(0, frame.along - frame.across) : 0;
  const goal = (p: Vec2): Vec2 => {
    if (shape !== "hipped") return centre;
    const s = Math.max(-ridge, Math.min(ridge, along(p))) + frame.midAlong;
    return [frame.cx + frame.ax * s - frame.az * frame.mid, frame.cz + frame.az * s + frame.ax * frame.mid];
  };
  const steps = shape === "hipped" ? RISES.pyramidal! : RISES[shape]!;
  const at = (p: Vec2, [inward, up]: V2): V3 => { const g = goal(p); return [p[0] + (g[0] - p[0]) * inward, eave + rise * up, p[1] + (g[1] - p[1]) * inward]; };
  for (let k = 1; k < steps.length; k += 1) {
    ring.forEach((a, i) => {
      const c = ring[(i + 1) % ring.length]!;
      const [p, q, r, s] = [at(a, steps[k - 1]!), at(c, steps[k - 1]!), at(c, steps[k]!), at(a, steps[k]!)];
      const corners = Math.hypot(r[0] - s[0], r[2] - s[2]) < 0.01 ? [p, q, r] : [p, q, r, s];
      roof.face(corners, slopeNormal(p, q, r));
    });
  }
}

const same = (part: BuildingPart): Skin => { const { ring: _ring, from: _from, to: _to, ...skin } = part; return skin; };

const STOREY_MIN_M = 2.4;

/** A dome that ends no higher than the block around it would never be seen. Mappers give it the block's height and mean the one on top. */
function onTop(part: BuildingPart, parts: readonly BuildingPart[]): BuildingPart {
  if (part.shape !== "dome" && part.shape !== "onion") return { ...part };
  const under = parts.filter((p) => p !== part && p.shape !== part.shape && p.to >= part.to - 0.5 && pointInRing(middle(part.ring), p.ring)).reduce((top, p) => Math.max(top, p.to), 0);
  if (under === 0) return { ...part };
  const rise = Math.sqrt(footprintArea(part.ring) / Math.PI) * (part.shape === "onion" ? 1.6 : 0.9);
  return { ...part, from: under, to: under + rise, rise };
}

/** Add one building to the shared meshes. */
export function addBuilding(b: Building, look: CityLook, region: ReturnType<typeof regionStyle>, out: BuildingBuilders): void {
  const parts = b.look?.parts ?? [];
  if (parts.length === 0 && b.look?.use === "monument" && addObelisk(b, out.roof[0]!)) return;
  const style = buildingStyle(b, look, region);
  if (!b.look?.whole) {
    addBody({ ring: b.footprint, from: 0, to: b.height, skin: b.look ?? {}, id: b.id }, style, out);
    if (style.shape === "flat" && b.height > 14 && parts.length === 0) addPlantRoom(b, style.roof, out.roof[0]!);
  }
  // On a flat-topped body only what rises out of it is drawn, or two walls in one place would flicker.
  const body = !b.look?.whole && style.shape === "flat" ? b.height : 0;
  for (const mapped of parts) {
    const part = onTop(mapped, parts);
    if (part.to - Math.max(part.from, body) < 0.3) continue;
    part.from = Math.max(part.from, body);
    const skin = same(part);
    // A piece with no colour of its own wears the building's.
    const its = buildingStyle(b, look, region, { ...(b.look?.glass && !skin.wall ? { glass: true as const } : {}), shape: "flat", ...skin }, { from: part.from, across: Math.sqrt(footprintArea(part.ring)) });
    // Too low for a storey: a window squeezed in there would look like a row of slots.
    if (part.to - part.from < STOREY_MIN_M) its.walls = "plain";
    addBody({ ring: part.ring, from: part.from, to: part.to, skin, id: b.id }, its, out);
  }
}

const OBELISK_SLENDER = 5;
const OBELISK_STONE = "#d9d3c6";

/** A monument many times taller than wide narrows towards a pointed top. False when this one is not that slender. */
function addObelisk(b: Building, stone: MeshBuilder): boolean {
  const frame = frameOf(b.footprint);
  if (b.height < OBELISK_SLENDER * frame.along * 2 || frame.along > frame.across * 1.6) return false;
  const centre = middle(b.footprint);
  const shoulder = b.height * 0.9;
  const ring = (scale: number, y: number): V3[] => b.footprint.map((p) => [centre[0] + (p[0] - centre[0]) * scale, y, centre[1] + (p[1] - centre[1]) * scale]);
  stone.paint(soften(b.look?.wall ?? OBELISK_STONE));
  const levels = [ring(1, 0), ring(0.63, shoulder), ring(0, b.height)];
  for (let k = 1; k < levels.length; k += 1) {
    const low = levels[k - 1]!, high = levels[k]!;
    low.forEach((p, i) => {
      const j = (i + 1) % low.length;
      const corners = k === 2 ? [p, low[j]!, high[i]!] : [p, low[j]!, high[j]!, high[i]!];
      stone.face(corners, slopeNormal(p, low[j]!, high[i]!));
    });
  }
  return true;
}

/** A box for the lifts and tanks on a larger flat roof, when the middle of the footprint is inside it. */
function addPlantRoom(b: Building, colour: Color, roof: MeshBuilder): void {
  const xs = b.footprint.map((p) => p[0]);
  const zs = b.footprint.map((p) => p[1]);
  const [x0, x1, z0, z1] = [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)];
  const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
  const hx = Math.min(4, (x1 - x0) * 0.18), hz = Math.min(4, (z1 - z0) * 0.18);
  const inside = [[cx - hx, cz - hz], [cx + hx, cz - hz], [cx + hx, cz + hz], [cx - hx, cz + hz]].every((p) => pointInRing(p as Vec2, b.footprint));
  if (!inside || hx <= 1.2 || hz <= 1.2) return;
  roof.paint(colour);
  roof.box(cx, cz, hx, hz, b.height, b.height + 2.6 + (b.id % 3));
}
