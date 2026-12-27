import { lineClear } from "./arena";
import { difficultyRules, type BotRules } from "./difficulty";
import type { CombatArenaLayout, CombatVehicleState, PickupState } from "./contracts";
import type { CityData } from "../maps/city-compiler";
import { createSpatialIndex } from "../maps/spatial-index";
import { createRng, VEHICLE_RADIUS, type CityGeometry } from "./world";
import { atan2, cos, hypot, sin } from "./exact-math";

/** What a bot needs to know about a city: where the streets lead and what a building hides. */
export interface BotNav {
  /** No building wall lies on the straight line between two points. */
  clear(ax: number, az: number, bx: number, bz: number): boolean;
  /** A car can drive that line too: no water and no statue lies on it. */
  wayClear(ax: number, az: number, bx: number, bz: number): boolean;
  /** A point inside the district and at least `margin` metres from every building, and from water unless told to ignore it. */
  open(x: number, z: number, margin: number, ignoreWater?: boolean): boolean;
  /**
   * The next point to steer for when travelling by street from one place to another, or null with no
   * route. Given the car's heading, a junction behind it costs a U-turn's worth of extra distance.
   */
  waypoint(x: number, z: number, gx: number, gz: number, heading?: number): { x: number; z: number } | null;
  /**
   * Where to steer to stay on the lane centre when travelling by street to a goal: a point a short
   * look-ahead along the street path, and the next sharp corner on it (how far, how sharp) if any.
   */
  steer(x: number, z: number, gx: number, gz: number, heading: number, speed: number): { x: number; z: number; corner?: { distance: number; angle: number } } | null;
  /** Is this spot on a street? */
  onStreet(x: number, z: number): boolean;
  /** A car can get from one place to the other by street, without a building in the way. */
  joined(ax: number, az: number, bx: number, bz: number): boolean;
  /** A street spot near (x, z) that a threat at (tx, tz) cannot see, or null when there is none. */
  coverSpot(x: number, z: number, tx: number, tz: number): { x: number; z: number } | null;
}

export interface BotView {
  self: CombatVehicleState;
  vehicles: readonly CombatVehicleState[];
  pickups: readonly PickupState[];
  layout: CombatArenaLayout;
  tick: number;
  /** Present in a city match: bots then route by street and see buildings as cover. */
  nav?: BotNav;
  /** It is not this bot's turn to shoot at the player: circle, and hold fire. */
  waiting?: boolean;
}

export interface BotCommand {
  steer: number;
  throttle: number;
  brake: boolean;
  fire: boolean;
  missile: boolean;
  special: boolean;
  /** Set only by a Minelayer's brain: lay a mine this tick. Every other brain leaves the key out. */
  mine?: boolean;
}

export interface BotBrain {
  think(view: BotView): BotCommand;
}

const GUN_RANGE = 30;
/** A Rammer starts its charge only inside this distance (metres) of a target in a clear line. */
export const RAM_CHARGE_RANGE = 30;
/** ...and only with the target this close (radians) to straight ahead. */
const RAM_CHARGE_CONE = 0.35;
/** A Minelayer runs from a target nearer than this (metres)... */
export const MINELAYER_KEEP_AWAY = 22;
/** ...and drops a mine only with the target this close (metres) and behind it. */
export const MINELAYER_DROP_RANGE = 30;
/** "Behind it" means within this many radians of straight back. */
const MINELAYER_DROP_CONE = 0.6;
/** How far (metres) past itself, straight away from its target, a Minelayer aims when it runs. */
const MINELAYER_FLEE_M = 50;
const LOW_HEALTH = 0.4;
/** A bot waiting its turn swings off this far to the side (radians) once it is this near. */
const WAIT_TURN = 1.25;
const WAIT_RANGE = 26;
/** Out of turn it also keeps its blasts away from the player when it fights another bot: this far for a missile, and for a shockwave. */
const WAIT_MISSILE_M = 30;
const WAIT_SHOCKWAVE_M = 13;
const WAIT_CONE = 0.45;
const COVER_TICKS = 150;
const COVER_COOLDOWN_TICKS = 600;
const STUCK_TICKS = 30;
/** A stuck bot backs off for this long, and in a city up to twice as long: two that block each other must not move in step. */
const REVERSE_TICKS = 40;
/** A bot that has turned at full lock beside its target for this long is going round in circles: it backs up instead. */
const CIRCLING_TICKS = 150;
/** With the way this far behind its nose (radians), a car turns round rather than taking a corner. */
const TURN_ROUND_ANGLE = 1.9;
/** The bit of street a car keeps in front of it when it stops to turn round. */
const KERB_M = 1;
/** The same on its way somewhere, round a street corner it cannot reach: two whole turns. */
const CIRCLING_ON_THE_WAY_TICKS = 420;

function wrap(angle: number): number {
  let a = angle;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

/** A waypoint counts as reached inside this distance, so a bot turns the corner instead of circling it. */
const REACH_M = 11;
const COVER_SEARCH_M = 140;
/** Extra road distance charged for a first junction that lies behind the car. */
const U_TURN_M = 60;
/** Extra route length (metres) for a street that runs through a building: longer than any way round. */
const BLOCKED_STREET_M = 5000;
/** Beyond this a car is no longer on or beside the street nearest to it. */
const OFF_STREET_M = 12;
/** What a street hidden by a building counts for, against one in sight. */
const HIDDEN_STREET_M = 60;
/** A street that never leads to the goal comes after every one that does. */
const CUT_OFF_M = 5000;
/** The most open ground a car crosses to get from one part of the streets to another. */
const OPEN_GROUND_M = 60;
const INF = Number.POSITIVE_INFINITY;
/** Look-ahead on the lane centre: this far, plus this much per m/s of speed. */
const LANE_LOOKAHEAD_M = 7;
const LANE_LOOKAHEAD_PER_MS = 0.35;
/** A turn sharper than this (radians) at a junction is a corner worth braking for. */
const CORNER_MIN_ANGLE = 0.5;
const CORNER_SCAN_M = 90;
/** Inside this distance, with nothing in the way, a bot drives straight at its goal instead of by street. */
const DIRECT_M = 26;
/** Off the street a rival drives no faster than this, in metres per second, unless it chases a car that does. */
const OFF_STREET_SPEED = 11;
/** The braking a bot plans a corner with, m/s squared: well under what the car can do. */
const PLANNED_BRAKE = 24;
/** Cell edge of the street-segment grid, metres. */
const SNAP_CELL_M = 32;

/**
 * Street routing for a city match. Streets are treated as two-way (a wreck-fest ignores one-way
 * signs), all-pairs shortest paths are precomputed once, and a trip is snapped onto the nearest
 * street segment at both ends, so asking for the next waypoint is a handful of lookups.
 */
export function createStreetNav(city: CityData, geometry: CityGeometry & Partial<Pick<BotNav, "wayClear">>): BotNav {
  const nodes = city.graph.nodes;
  const count = nodes.length;
  // Flat typed arrays: the all-pairs sweep below is n cubed, so it must not chase nested arrays.
  const dist = new Float64Array(count * count).fill(INF);
  const next = new Int32Array(count * count).fill(-1);
  for (let i = 0; i < count; i += 1) dist[i * count + i] = 0;
  /** Is there room for a car all the way? An alley can be clear to look through and still too narrow to drive. */
  const passes = (a: { x: number; z: number }, b: { x: number; z: number }): boolean => {
    if (!geometry.clear(a.x, a.z, b.x, b.z)) return false;
    const steps = Math.ceil(hypot(b.x - a.x, b.z - a.z) / 2);
    for (let k = 1; k < steps; k += 1) {
      const t = k / steps;
      if (geometry.wallDistance(a.x + (b.x - a.x) * t, a.z + (b.z - a.z) * t, VEHICLE_RADIUS) < VEHICLE_RADIUS) return false;
    }
    return true;
  };
  const seen = new Set<string>();
  const segments: { a: number; b: number; blocked: boolean }[] = [];
  for (const e of city.graph.edges) {
    const key = e.from < e.to ? `${e.from}-${e.to}` : `${e.to}-${e.from}`;
    if (e.from === e.to || seen.has(key)) continue;
    seen.add(key);
    // Some mapped streets pass under or through a building, where no car gets through: a last resort only.
    const blocked = !passes(nodes[e.from]!, nodes[e.to]!);
    const cost = e.length + (blocked ? BLOCKED_STREET_M : 0);
    segments.push({ a: e.from, b: e.to, blocked });
    dist[e.from * count + e.to] = cost;
    dist[e.to * count + e.from] = cost;
    next[e.from * count + e.to] = e.to;
    next[e.to * count + e.from] = e.from;
  }
  for (let k = 0; k < count; k += 1) {
    for (let i = 0; i < count; i += 1) {
      const ik = dist[i * count + k]!;
      if (ik === INF) continue;
      for (let j = 0; j < count; j += 1) {
        const through = ik + dist[k * count + j]!;
        if (through < dist[i * count + j]!) {
          dist[i * count + j] = through;
          next[i * count + j] = next[i * count + k]!;
        }
      }
    }
  }

  // Segments are filed in a grid, so snapping a car to the street looks at the few nearest ones.
  const segmentGrid = createSpatialIndex(city.bounds, SNAP_CELL_M, segments.length);
  segments.forEach((s, i) => {
    const a = nodes[s.a]!;
    const b = nodes[s.b]!;
    segmentGrid.insert(i, Math.min(a.x, b.x), Math.min(a.z, b.z), Math.max(a.x, b.x), Math.max(a.z, b.z));
  });
  // Every rival looks for its nearest street many times a second, so the ends lie flat: x, z, and the way to the other end.
  const ends = new Float64Array(segments.length * 4);
  segments.forEach((s, i) => {
    const a = nodes[s.a]!;
    const b = nodes[s.b]!;
    ends.set([a.x, a.z, b.x - a.x, b.z - a.z], i * 4);
  });
  /** Where on street segment `i` the point (x, z) lands, as a fraction of its length. */
  const along = (i: number, x: number, z: number): number => {
    const dx = ends[i * 4 + 2]!;
    const dz = ends[i * 4 + 3]!;
    const len2 = dx * dx + dz * dz;
    return len2 === 0 ? 0 : clamp(((x - ends[i * 4]!) * dx + (z - ends[i * 4 + 1]!) * dz) / len2, 0, 1);
  };
  const distanceToSegment = (i: number, x: number, z: number): number => {
    const t = along(i, x, z);
    const px = x - (ends[i * 4]! + ends[i * 4 + 2]! * t);
    const pz = z - (ends[i * 4 + 1]! + ends[i * 4 + 3]! * t);
    return Math.sqrt(px * px + pz * pz);
  };
  /** The streets that can be the nearest one somewhere in a grid cell, worked out when a car first gets there. */
  const streetsNear = new Map<number, number[]>();
  const nearestStreet = (x: number, z: number): number => {
    const cell = segmentGrid.cellAt(x, z);
    if (!cell) return segmentGrid.nearest(x, z, (i) => distanceToSegment(i, x, z))?.id ?? -1;
    let near = streetsNear.get(cell.id);
    if (!near) {
      // From the middle, no point of the cell can be nearer to a street, or farther from it, than `reach` makes up for.
      const seen: { i: number; d: number }[] = [];
      const closest = segmentGrid.nearest(cell.x, cell.z, (i) => {
        const d = distanceToSegment(i, cell.x, cell.z) + cell.reach;
        seen.push({ i, d });
        return d;
      });
      near = seen.filter(({ d }) => d <= closest!.distance + 2 * cell.reach + 1e-6).map(({ i }) => i);
      streetsNear.set(cell.id, near);
    }
    let best = -1;
    let bestD = INF;
    for (const i of near) {
      const d = distanceToSegment(i, x, z);
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  };
  /** The nearest street, where `detour` adds metres to a street that is worse than its distance says. */
  const findStreet = (x: number, z: number, detour?: (seg: number, sx: number, sz: number) => number): { seg: number; x: number; z: number } => {
    const spot = (i: number): { x: number; z: number } => {
      const t = along(i, x, z);
      return { x: ends[i * 4]! + ends[i * 4 + 2]! * t, z: ends[i * 4 + 1]! + ends[i * 4 + 3]! * t };
    };
    const seg = !detour ? nearestStreet(x, z) : segmentGrid.nearest(x, z, (i) => {
      const s = spot(i);
      return distanceToSegment(i, x, z) + detour(i, s.x, s.z);
    })?.id ?? -1;
    return seg < 0 ? { seg, x, z } : { seg, ...spot(seg) };
  };
  // Rivals often drive to the same car or pickup, so the last few answers are kept.
  const found: { x: number; z: number; at: ReturnType<typeof findStreet> }[] = [];
  let oldest = 0;
  const snap = (x: number, z: number, detour?: Parameters<typeof findStreet>[2]): ReturnType<typeof findStreet> => {
    if (detour) return findStreet(x, z, detour);
    const known = found.find((f) => f.x === x && f.z === z);
    if (known) return known.at;
    const at = findStreet(x, z);
    found[oldest] = { x, z, at };
    oldest = (oldest + 1) % 8;
    return at;
  };
  /** A car well off the street, as in a yard, heads for a street it can see rather than one behind a building. */
  const snapInSight = (x: number, z: number): { seg: number; x: number; z: number } => {
    const near = snap(x, z);
    if (near.seg < 0 || hypot(near.x - x, near.z - z) <= OFF_STREET_M || geometry.clear(x, z, near.x, near.z)) return near;
    return snap(x, z, (_, sx, sz) => (geometry.clear(x, z, sx, sz) ? 0 : HIDDEN_STREET_M));
  };

  /** The street path to a goal: the car's own spot on the nearest street, then junctions, then the goal's spot. */
  const route = (x: number, z: number, gx: number, gz: number, heading?: number): { start: { x: number; z: number }; path: { x: number; z: number }[]; blocked: boolean } | null => {
    let from = snapInSight(x, z);
    let to = snap(gx, gz);
    if (from.seg < 0 || to.seg < 0) return null;
    // A river, or the edge of the district, can cut streets off from each other. Then cross a little open ground to a
    // street that leads there, or drive to the spot nearest the goal that the streets do reach.
    const leads = (a: number, b: number): boolean => dist[segments[a]!.a * count + segments[b]!.a]! < INF;
    const cut = !leads(from.seg, to.seg);
    if (cut) {
      const over = snap(x, z, (seg) => (leads(seg, to.seg) ? 0 : CUT_OFF_M));
      const here = from;
      const gap = hypot(over.x - x, over.z - z);
      if (gap <= OPEN_GROUND_M && (geometry.wayClear ?? geometry.clear)(x, z, over.x, over.z)) from = over;
      else to = snap(gx, gz, (seg) => (leads(here.seg, seg) ? 0 : CUT_OFF_M));
    }
    const start = { x: from.x, z: from.z };
    /** The extra cost of the wall, if there is one, between a spot on street `seg` and a point on the same street. */
    const wall = (seg: number, a: { x: number; z: number }, b: { x: number; z: number }): number =>
      segments[seg]!.blocked && !passes(a, b) ? BLOCKED_STREET_M : 0;
    if (from.seg === to.seg && wall(from.seg, from, to) === 0) return { start, path: [{ x: to.x, z: to.z }], blocked: cut };
    const [fx, fz] = heading === undefined ? [0, 0] : [sin(heading), cos(heading)];
    let bestCost = INF;
    let bestS = -1;
    let bestE = -1;
    const ends = [segments[to.seg]!.a, segments[to.seg]!.b].map((e) => ({ e, metres: hypot(nodes[e]!.x - to.x, nodes[e]!.z - to.z), wall: wall(to.seg, to, nodes[e]!) }));
    for (const s of [segments[from.seg]!.a, segments[from.seg]!.b]) {
      const node = nodes[s]!;
      const behind = (node.x - x) * fx + (node.z - z) * fz < 0;
      const metres = hypot(node.x - from.x, node.z - from.z);
      const walled = wall(from.seg, from, node);
      for (const end of ends) {
        const cost = metres + dist[s * count + end.e]! + end.metres + (behind ? U_TURN_M : 0) + walled + end.wall;
        if (cost < bestCost) { bestCost = cost; bestS = s; bestE = end.e; }
      }
    }
    if (bestS < 0) return null;
    const path = [{ x: nodes[bestS]!.x, z: nodes[bestS]!.z }];
    for (let at = bestS; at !== bestE;) {
      at = next[at * count + bestE]!;
      path.push({ x: nodes[at]!.x, z: nodes[at]!.z });
    }
    path.push({ x: to.x, z: to.z });
    return { start, path, blocked: cut || bestCost >= BLOCKED_STREET_M };
  };

  const { bounds } = city;
  const spots: { x: number; z: number }[] = [...nodes.map((n) => ({ x: n.x, z: n.z }))];
  for (const s of segments) {
    const a = nodes[s.a]!;
    const b = nodes[s.b]!;
    for (const t of [0.25, 0.5, 0.75]) spots.push({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t });
  }

  return {
    clear: geometry.clear,
    wayClear: geometry.wayClear ?? geometry.clear,
    open: (x, z, margin, ignoreWater) => x > bounds.minX + margin && x < bounds.maxX - margin && z > bounds.minZ + margin && z < bounds.maxZ - margin
      && geometry.wallDistance(x, z, margin, ignoreWater) >= margin,
    waypoint(x, z, gx, gz, heading) {
      const path = route(x, z, gx, gz, heading)?.path;
      if (!path) return null;
      let i = 0;
      while (i < path.length - 1 && hypot(path[i]!.x - x, path[i]!.z - z) < REACH_M) i += 1;
      return path[i]!;
    },
    steer(x, z, gx, gz, heading, speed) {
      const lane = route(x, z, gx, gz, heading);
      if (!lane) return null;
      // Pure pursuit on the lane centre: aim a look-ahead past the car's own spot on the street, so a
      // car that has drifted to the kerb, or been shoved off, swings back onto the lane by itself.
      const reach = LANE_LOOKAHEAD_M + Math.abs(speed) * LANE_LOOKAHEAD_PER_MS;
      const points = [lane.start, ...lane.path];
      let aim = points[points.length - 1]!;
      let aimed = false;
      let corner: { distance: number; angle: number } | undefined;
      let travelled = 0;
      for (let k = 0; k + 1 < points.length && travelled < CORNER_SCAN_M && !(aimed && corner); k += 1) {
        const a = points[k]!;
        const b = points[k + 1]!;
        const leg = hypot(b.x - a.x, b.z - a.z);
        if (leg < 1e-6) continue;
        if (!aimed && travelled + leg >= reach) {
          const t = (reach - travelled) / leg;
          aim = { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t };
          aimed = true;
        }
        const c = points[k + 2];
        if (!corner && c) {
          const turn = Math.abs(wrap(atan2(c.x - b.x, c.z - b.z) - atan2(b.x - a.x, b.z - a.z)));
          if (turn > CORNER_MIN_ANGLE) corner = { distance: travelled + leg, angle: turn };
        }
        travelled += leg;
      }
      return { x: aim.x, z: aim.z, corner };
    },
    onStreet: geometry.onRoad,
    joined: (ax, az, bx, bz) => route(ax, az, bx, bz)?.blocked === false,
    coverSpot(x, z, tx, tz) {
      let best: { x: number; z: number } | null = null;
      let bestD = INF;
      for (const spot of spots) {
        const d = hypot(spot.x - x, spot.z - z);
        if (d > COVER_SEARCH_M || d >= bestD || hypot(spot.x - tx, spot.z - tz) < 14 || geometry.clear(spot.x, spot.z, tx, tz)) continue;
        best = spot;
        bestD = d;
      }
      return best;
    },
  };
}

/** The speed a car can hold through a junction turn of this angle (radians) without leaving the street. */
function cornerSpeed(angle: number): number {
  return angle > 1.2 ? 8 : angle > 0.8 ? 11 : 15;
}

/**
 * A bot driver: chases the nearest threat (favouring the player), weaves while it fires, grabs
 * pickups when hurt or empty, ducks behind cover when badly hurt, and backs out when stuck.
 * A Minelayer never fires: it runs from a target on its tail and drops mines behind it.
 * All randomness comes from the seed it was built with, so a seeded match replays exactly. The rules
 * (a difficulty level) set how soon it fires, how true it aims and how often it launches a missile.
 */
export function createBotBrain(
  seed: number,
  rules: BotRules = difficultyRules(),
  { follower = false, rammer = false, minelayer = false }: { follower?: boolean; rammer?: boolean; minelayer?: boolean } = {},
): BotBrain {
  const rng = createRng(seed);
  let weaveUntil = 0;
  let weaveDir = 1;
  let coverUntil = 0;
  let coverReadyAt = 0;
  let stuck = 0;
  let circling = 0;
  let circlingTarget = false;
  let reverseUntil = 0;
  let reverseSteer = 1;

  return {
    think(view): BotCommand {
      const { self, tick, layout, nav } = view;
      const lineOk = (ax: number, az: number, bx: number, bz: number): boolean => (nav ? nav.clear(ax, az, bx, bz) : lineClear(layout, ax, az, bx, bz));
      const command: BotCommand = { steer: 0, throttle: 0, brake: false, fire: false, missile: false, special: false };
      if (!self.alive) return command;

      const enemies = view.vehicles.filter((v) => v.alive && v.playerId !== self.playerId);
      let target: CombatVehicleState | null = null;
      let best = Infinity;
      for (const enemy of enemies) {
        const score = hypot(enemy.x - self.x, enemy.z - self.z) * (enemy.bot ? 1 : 0.45);
        if (score < best) {
          best = score;
          target = enemy;
        }
      }
      const distance = target ? hypot(target.x - self.x, target.z - self.z) : Infinity;
      const healthFraction = self.health / self.maxHealth;
      const lowHealth = healthFraction < LOW_HEALTH;
      const waiting = view.waiting === true && target !== null && !target.bot;
      // A missile flies at the car it is locked on, which need not be the one the bot is chasing.
      const locked = enemies.find((enemy) => enemy.playerId === self.lockId) ?? self;
      const nearPlayer = (at: { x: number; z: number }, metres: number): boolean =>
        view.waiting === true && enemies.some((enemy) => !enemy.bot && hypot(enemy.x - at.x, enemy.z - at.z) < metres);

      const readyPad = (kind: "health" | "ammo"): PickupState | undefined => view.pickups.find((p) => p.kind === kind && p.ready);
      let goal: { x: number; z: number } | null = null;
      let holdPosition = false;
      const healthPad = lowHealth ? readyPad("health") : undefined;
      // A Rammer has no gun and no use for ammo.
      const ammoPad = !rammer && !minelayer && self.missiles === 0 && (!target || distance > 14) ? readyPad("ammo") : undefined;
      if (healthPad) goal = healthPad;
      else if (minelayer && target && distance < MINELAYER_KEEP_AWAY) {
        // Too close to a target: aim well past ourselves on the far side from it. The street routing then
        // snaps that goal onto the nearest street, so the Minelayer runs away along the streets.
        const awayX = self.x - target.x;
        const awayZ = self.z - target.z;
        const awayLength = hypot(awayX, awayZ) || 1;
        goal = { x: self.x + (awayX / awayLength) * MINELAYER_FLEE_M, z: self.z + (awayZ / awayLength) * MINELAYER_FLEE_M };
      } else if (ammoPad) goal = ammoPad;
      else if (lowHealth && target && tick >= coverReadyAt) {
        if (coverUntil === 0) coverUntil = tick + COVER_TICKS;
        if (tick >= coverUntil) {
          coverReadyAt = tick + COVER_COOLDOWN_TICKS;
          coverUntil = 0;
          goal = target;
        } else if (nav) {
          // In a city, cover is a street spot the threat cannot see.
          const spot = nav.coverSpot(self.x, self.z, target.x, target.z);
          goal = spot ?? target;
          holdPosition = spot !== null && hypot(spot.x - self.x, spot.z - self.z) < 3;
        } else {
          let nearest = layout.obstacles[0];
          let nearestDistance = Infinity;
          for (const box of layout.obstacles) {
            const d = hypot(box.x - self.x, box.z - self.z);
            if (d < nearestDistance) {
              nearestDistance = d;
              nearest = box;
            }
          }
          const awayX = nearest.x - target.x;
          const awayZ = nearest.z - target.z;
          const awayLength = hypot(awayX, awayZ) || 1;
          const reach = Math.max(nearest.halfX, nearest.halfZ) + 2.5;
          goal = { x: nearest.x + (awayX / awayLength) * reach, z: nearest.z + (awayZ / awayLength) * reach };
          holdPosition = hypot(goal.x - self.x, goal.z - self.z) < 2;
        }
      } else if (target) {
        goal = target;
      }

      // Weave: alternate aiming straight (to shoot) with a sideways drift.
      if (!rammer && !minelayer && tick >= weaveUntil) {
        weaveDir = rng() < 0.5 ? -1 : 1;
        weaveUntil = tick + 40 + Math.floor(rng() * 60);
      }
      const weaving = !rammer && !minelayer && target !== null && goal === target && distance < 24 && (weaveUntil - tick) % 100 < 35;

      if (stuck >= STUCK_TICKS && tick >= reverseUntil) {
        reverseUntil = tick + REVERSE_TICKS + (nav ? Math.floor(rng() * REVERSE_TICKS) : 0);
        reverseSteer = rng() < 0.5 ? -1 : 1;
        stuck = 0;
      }
      if (tick < reverseUntil) {
        command.throttle = -1;
        command.steer = reverseSteer;
        command.brake = nav !== undefined && self.speed > 2;
        return command;
      }

      // A Rammer charges once the grace is over, with its afterburner ready and the target close, in plain
      // sight and nearly dead ahead. The afterburner does the rest of the run.
      const aimAtTarget = target ? wrap(atan2(target.x - self.x, target.z - self.z) - self.heading) : 0;
      const charging = rammer && target !== null && tick >= rules.botGraceTicks && self.specialCooldown === 0
        && distance <= RAM_CHARGE_RANGE && Math.abs(aimAtTarget) <= RAM_CHARGE_CONE && lineOk(self.x, self.z, target.x, target.z);

      let desired = self.heading;
      if (goal) {
        // By street, along the lane centre, unless the goal is close and in plain sight: then straight at it.
        let aim: { x: number; z: number } = goal;
        let byStreet = false;
        let ahead: { distance: number; angle: number } | undefined;
        const toGoal = hypot(goal.x - self.x, goal.z - self.z);
        if (nav && !(toGoal < DIRECT_M && nav.wayClear(self.x, self.z, goal.x, goal.z))) {
          const lane = nav.steer(self.x, self.z, goal.x, goal.z, self.heading, self.speed);
          if (lane) {
            aim = lane;
            byStreet = true;
            ahead = lane.corner;
          }
        }
        desired = atan2(aim.x - self.x, aim.z - self.z);
        if (waiting && goal === target && distance < WAIT_RANGE) desired += weaveDir * WAIT_TURN;
        else if (weaving) desired += weaveDir * 0.55;
        // Look ahead for cover or walls and swing wide when the way is blocked.
        const lookAhead = nav ? 7 + Math.abs(self.speed) * 0.45 : 7;
        // A street over a bridge has water close on both sides. While the way to the next bit of street is dry, that water
        // is nothing to swerve from.
        const onBridge = byStreet && nav !== undefined && nav.wayClear(self.x, self.z, aim.x, aim.z);
        const probe = (angle: number): boolean => {
          const px = self.x + sin(angle) * lookAhead;
          const pz = self.z + cos(angle) * lookAhead;
          if (nav) return onBridge ? nav.clear(self.x, self.z, px, pz) && nav.open(px, pz, 2.5, true) : nav.wayClear(self.x, self.z, px, pz) && nav.open(px, pz, 2.5);
          if (Math.abs(px) > layout.halfExtent - 3 || Math.abs(pz) > layout.halfExtent - 3) return false;
          return lineClear(layout, self.x, self.z, px, pz) && layout.obstacles.every((o) => Math.abs(px - o.x) > o.halfX + 1.5 || Math.abs(pz - o.z) > o.halfZ + 1.5);
        };
        if (!probe(desired)) {
          const options = [0.8, -0.8, 1.6, -1.6];
          const swing = options.map((o) => desired + o).find((angle) => probe(angle));
          if (swing !== undefined) desired = swing;
        }
        const error = wrap(desired - self.heading);
        command.steer = clamp(-error * 2.5, -1, 1);
        const arrived = hypot(goal.x - self.x, goal.z - self.z) < 3;
        // Lift for a corner: a city car at full speed cannot make a right angle between walls.
        const corner = nav !== undefined && Math.abs(error) > 0.6 && Math.abs(self.speed) > 14;
        command.throttle = holdPosition || (arrived && goal !== target) ? 0 : Math.abs(error) > 1.4 ? 0.3 : corner ? 0.35 : distance < 9 && goal === target ? 0.4 : 1;
        if (!charging && nav && Math.abs(error) > 0.6 && self.speed > (Math.abs(error) > 1.4 ? 9 : 18)) {
          // Turning round, or into a side street: shed speed first so the car stays on the road.
          command.throttle = 0;
          command.brake = true;
        }
        if (nav && byStreet && distance > DIRECT_M && self.speed > 0 && Math.abs(error) > TURN_ROUND_ANGLE) {
          // Turning round takes more room than a street has: stop at the kerb and bring the nose round in reverse.
          const stop = self.speed * self.speed / (2 * PLANNED_BRAKE) + KERB_M;
          if (!nav.onStreet(self.x + sin(self.heading) * stop, self.z + cos(self.heading) * stop)) {
            reverseUntil = tick + REVERSE_TICKS;
            reverseSteer = Math.sign(error);
          }
        }
        if (!charging && ahead && self.speed > cornerSpeed(ahead.angle) && (self.speed * self.speed - cornerSpeed(ahead.angle) * cornerSpeed(ahead.angle)) / (2 * PLANNED_BRAKE) >= ahead.distance - 3) {
          // A sharp junction is coming up faster than the car can take it: shed the speed now.
          command.throttle = 0;
          command.brake = true;
        }
        const chasing = target !== null && goal === target && Math.abs(target.speed) > OFF_STREET_SPEED;
        if (nav && !charging && !chasing && self.speed > OFF_STREET_SPEED && !nav.onStreet(self.x, self.z)) command.throttle = 0;
        if (holdPosition) command.brake = true;
      }

      // Two cars can circle each other for good, and one car a street corner, neither getting its nose round: back up and turn the nose in reverse.
      const beside = goal === target && distance < DIRECT_M;
      circling = nav && Math.abs(command.steer) === 1 && beside === circlingTarget ? circling + 1 : 0;
      circlingTarget = beside;
      if (circling >= (beside ? CIRCLING_TICKS : CIRCLING_ON_THE_WAY_TICKS)) {
        circling = 0;
        reverseUntil = tick + REVERSE_TICKS + Math.floor(rng() * REVERSE_TICKS);
        reverseSteer = -command.steer;
      }

      if (command.throttle > 0.2 && Math.abs(self.speed) < 1.5) stuck += 1;
      else stuck = Math.max(0, stuck - 2);

      if (charging && target) {
        // Straight at the target at full throttle, lighting the afterburner.
        command.steer = clamp(-aimAtTarget * 2.5, -1, 1);
        command.throttle = 1;
        command.brake = false;
        command.special = true;
      }
      if (rammer) return command;

      // A follower crossed a square line already in the fight, so a new match gives it no grace.
      if (target && (follower || tick >= rules.botGraceTicks)) {
        const aim = wrap(atan2(target.x - self.x, target.z - self.z) - self.heading);
        // Out of turn it also holds fire while the player is in the way of a shot at another bot.
        const inTheWay = view.waiting === true && enemies.some((enemy) => !enemy.bot
          && Math.abs(wrap(atan2(enemy.x - self.x, enemy.z - self.z) - self.heading)) < WAIT_CONE);
        command.fire = !minelayer && !waiting && !inTheWay && distance < GUN_RANGE && Math.abs(aim) < rules.botGunAlignment
          // The sight line costs the most, so it comes last.
          && lineOk(self.x, self.z, target.x, target.z);
        command.missile = !minelayer && !waiting && !nearPlayer(self, WAIT_MISSILE_M) && !nearPlayer(locked, WAIT_MISSILE_M) && self.missiles > 0 && self.lockId !== null && distance > 9 && rng() < rules.botMissileChance;
        command.special =
          self.specialCooldown === 0 &&
          (self.special === "repair" ? healthFraction < 0.55 : self.special === "shockwave" ? !waiting && !nearPlayer(self, WAIT_SHOCKWAVE_M) && distance < 9 : distance > 18 || lowHealth);
      }
      if (minelayer && target && tick >= rules.botGraceTicks && (self.mineCooldown ?? 0) === 0 && distance <= MINELAYER_DROP_RANGE) {
        // Only with the target behind it: the mine lands in the path of a car on its tail.
        const toTarget = wrap(atan2(target.x - self.x, target.z - self.z) - self.heading);
        if (Math.PI - Math.abs(toTarget) <= MINELAYER_DROP_CONE) command.mine = true;
      }
      return command;
    },
  };
}
