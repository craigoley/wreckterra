import { ARENA, SPAWNS, VEHICLE_KINDS, VEHICLE_SPECS, rayCover, type Spawn } from "./arena";
import { difficultyRules, DEFAULT_MATCH_DIFFICULTY, type Difficulty } from "./difficulty";
import { createBotBrain, createStreetNav, type BotBrain, type BotCommand, type BotNav } from "./bots";
import {
  CONTRACT_VERSION,
  MAX_STEPS_PER_ADVANCE,
  TICK_RATE,
  TICK_SECONDS,
  type CombatAuthority,
  type CombatArenaLayout,
  type CombatSnapshot,
  type CombatVehicleState,
  type InputCommand,
  type InputRejection,
  type InputResult,
  type MatchReason,
  type MatchStatus,
  type MineState,
  type MissileState,
  type PickupKind,
  type PickupPad,
  type PickupState,
  type SimEvent,
  type VehicleKind,
  type WeaponKind,
} from "./contracts";
import { CITY_ACCEL_SCALE, CITY_SPEED_SCALE, CAR_HIT_RADIUS, createIndexedGeometry, hitCircles, OFFROAD_DRAG, OFFROAD_SPEED_KEPT, type IndexedGeometry } from "../maps/midtown";
import { mainStreets } from "../maps/main-streets";
import type { Bounds, CityData } from "../maps/city-compiler";
import { createRng, resolveBox, VEHICLE_RADIUS } from "./world";
import { cityRamps } from "./city-ramps";
import { atan2, cos, exp, hypot, sin } from "./exact-math";

export const MATCH_SECONDS = 300;
export const MATCH_TICKS = MATCH_SECONDS * TICK_RATE;
export const PLAYER_ID = "player-1";
export const MAX_BOTS = 4;
export const ENCOUNTER_BOTS = 2;
export const ENCOUNTER_MIN_GAP_M = 80;
export const FOLLOW_RADIUS_M = 60;

export const GUN_DAMAGE = 4;
export const GUN_COOLDOWN_TICKS = 7;
export const GUN_RANGE = 32;
export const MISSILE_DAMAGE = 30;
export const MISSILE_COOLDOWN_TICKS = 40;
export const MISSILE_START_AMMO = 4;
export const MISSILE_MAX_AMMO = 8;
export const HEALTH_PICKUP = 40;
export const AMMO_PICKUP = 3;
export const PICKUP_RESPAWN_TICKS = 15 * TICK_RATE;
export const SPECIAL_COOLDOWN_TICKS = 20 * TICK_RATE;
export const MINE_COOLDOWN_TICKS = 240;
export const MINE_ARM_TICKS = 30;
export const MINE_LIFETIME_TICKS = 1200;
export const MINE_MAX_LIVE = 3;
export const MINE_TRIGGER_RADIUS = 2.5;
export const MINE_DROP_BACK = 3;
export const MINE_DAMAGE = 35;
export const MINE_SLOW = 0.35;
export const RAM_DAMAGE = 60;
export const RAM_MIN_SPEED = 8;
export const RAM_COOLDOWN_TICKS = 90;
export const RAM_SLOW = 0.4;

const HIT_RADIUS = 1.35;
const PAD_RADIUS = 2.5;
const SPLASH_RADIUS = 4;
const MISSILE_SPEED = 38;
const MISSILE_TURN = 2.6;
const MISSILE_LIFE_TICKS = 150;
const LOCK_RANGE = 55;
const LOCK_CONE = 0.4;
const LOCK_KEEP_CONE = 0.7;
const PLAYER_SPREAD = 0.02;
const DRAG = 0.6;
const BRAKE_DECELERATION = 26;
const WALL_SPEED_KEPT = 0.35;
const IMPACT_MIN_SPEED = 3;
const RAMP_MIN_SPEED = 6;
export const RAMP_AIR_TICKS = 40;
const BOOST_TICKS = 90;
const SHOCKWAVE_RADIUS = 10;
export const SHOCKWAVE_DAMAGE = 22;
const REPAIR_AMOUNT = 35;
const EVENT_CAP = 1024;
/** How long a bot's turn to shoot lasts, and how much further away it counts as when the next turns are dealt. */
const ATTACK_TURN_TICKS = 4 * TICK_RATE;
const ATTACK_TURN_REST_M = 25;

export interface CombatOptions {
  seed: number;
  /** The vehicle the player drives. */
  playerVehicle?: VehicleKind;
  /** Number of bot opponents, 0 to 4. Defaults to 4. */
  bots?: number;
  /** How hard the bots fight. Omitted means Normal, the rules before levels existed. */
  difficulty?: Difficulty;
  /**
   * A training run: the bots drive and chase as moving targets but never fire, launch a missile or use a
   * special. Omitted or false is a skirmish, which runs exactly as it always did. Restart keeps it.
   */
  training?: boolean;
  /** An untimed city drive, optionally continuing from another square with an encounter. */
  freeDrive?: { start?: PlayerMotion; condition?: CarriedCondition; encounter?: { bots: number }; followers?: Follower[] };
}

interface PlayerMotion { x: number; z: number; heading: number; vx: number; vz: number }

export type CarriedCondition = { health: number; missiles: number; specialCooldown: number };

/** A bot that was on the car's tail when it crossed into this square: it keeps its car and condition. */
export type Follower = { kind: VehicleKind; x: number; z: number; heading: number; speed: number; condition: CarriedCondition };

export function carriedCondition({ health, missiles, specialCooldown }: CombatVehicleState): CarriedCondition {
  return { health, missiles, specialCooldown };
}

/** Local motion for handoffs between city squares, outside the snapshot contract. */
export interface CityMatchAuthority extends CombatAuthority {
  playerMotion(): PlayerMotion;
}

interface Rocket extends MissileState {
  age: number;
}

interface Mine extends MineState {
  /** The match tick the mine was laid on: arming and expiry both count from it, on the same tick source as the cooldown. */
  laidTick: number;
}

interface Car extends CombatVehicleState {
  /** Velocity in the city model, where a car slides; unused in the flat arena. */
  vx: number;
  vz: number;
  offRoad: boolean;
  gunCooldown: number;
  missileCooldown: number;
  prevMissile: boolean;
  prevSpecial: boolean;
  impacted: boolean;
  /** Ticks until a Rammer's next ram can land; internal, never in the snapshot. */
  ramCooldown: number;
}

/* ---------------------------------------------------------------- where a match is fought */

/** A pickup pad is this wide in a city, where a car crosses a junction in a blink. */
export const CITY_PAD_RADIUS = 4;
const CITY_PICKUPS = 4;
const CITY_BOT_POOL = 6;
const CITY_BOT_MIN_GAP = 60;
const CITY_DRAG = 0.35;
const CITY_BRAKE_DECELERATION = 38;
/** A car in the air keeps this share of its steering; a ramp launches only a car heading this nearly along it (the cosine). */
const AIR_STEER_KEPT = 0.25;
const RAMP_ALIGNED = 0.5;
const GRIP_RATE = 7;
const DRIFT_GRIP_RATE = 1.4;
/** The share of the sideways speed a car keeps each tick, on its tyres and on the handbrake. */
const GRIP_KEPT = exp(-GRIP_RATE * TICK_SECONDS);
const DRIFT_GRIP_KEPT = exp(-DRIFT_GRIP_RATE * TICK_SECONDS);
const HIT_OFFSET = 1.15;
const RESTITUTION = 0.25;
const CONTACT_FRICTION = 0.92;

interface CityPlace { geometry: IndexedGeometry; bounds: Bounds }

/** Everything that differs between the flat arena and a city: walls, spawns, pads and bot sight. */
interface Place {
  layout: CombatArenaLayout;
  padRadius: number;
  /** Start positions: the player's first, then one per bot. Draws from the match generator. */
  spawns(rng: () => number, botCount: number): Spawn[];
  /** Distance along a unit ray to the first wall, Infinity when open. A `limit` lets a city stop looking past it. */
  cover(ox: number, oz: number, dx: number, dz: number, limit?: number): number;
  /** True where a missile bursts on solid ground. */
  solid(x: number, z: number): boolean;
  /** True on water, where nothing can be laid down. */
  afloat?(x: number, z: number): boolean;
  /** Push a shoved car back out of walls. */
  settle(car: { x: number; z: number }): void;
  nav?: BotNav;
  city?: CityPlace;
}

function arenaPlace(): Place {
  const layout = ARENA;
  return {
    layout,
    padRadius: PAD_RADIUS,
    spawns(rng) {
      // The seed decides which spawn each bot takes.
      const slots = [1, 2, 3, 4];
      for (let i = slots.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rng() * (i + 1));
        [slots[i], slots[j]] = [slots[j]!, slots[i]!];
      }
      return [SPAWNS[0]!, ...slots.map((slot) => SPAWNS[slot]!)];
    },
    cover: (ox, oz, dx, dz) => rayCover(layout, ox, oz, dx, dz),
    solid: (x, z) =>
      Math.abs(x) >= layout.halfExtent ||
      Math.abs(z) >= layout.halfExtent ||
      layout.obstacles.some((o) => Math.abs(x - o.x) <= o.halfX && Math.abs(z - o.z) <= o.halfZ),
    settle(car) {
      for (const box of layout.obstacles) resolveBox(car, box, VEHICLE_RADIUS);
      car.x = Math.max(-layout.halfExtent + VEHICLE_RADIUS, Math.min(layout.halfExtent - VEHICLE_RADIUS, car.x));
      car.z = Math.max(-layout.halfExtent + VEHICLE_RADIUS, Math.min(layout.halfExtent - VEHICLE_RADIUS, car.z));
    },
  };
}

/** Pickups sit on street junctions, spread across the district: the busiest crossing first. */
function cityPads(city: CityData): PickupPad[] {
  const neighbours = new Map<number, Set<number>>();
  for (const e of city.graph.edges) {
    for (const [a, b] of [[e.from, e.to], [e.to, e.from]] as const) neighbours.set(a, (neighbours.get(a) ?? new Set<number>()).add(b));
  }
  // Streets run on past the play square, and no car can reach a junction out there or on a street that is cut off.
  const main = mainStreets(city);
  const nodes = city.graph.nodes
    .map((node, index) => ({ node, index, degree: neighbours.get(index)?.size ?? 0 }))
    .filter(({ index }) => main.has(index));
  let pool = nodes.filter((n) => n.degree >= 3);
  if (pool.length < CITY_PICKUPS) pool = nodes.filter((n) => n.degree >= 2);
  pool = pool.sort((a, b) => hypot(a.node.x, a.node.z) - hypot(b.node.x, b.node.z) || a.index - b.index);
  const chosen: typeof pool = [];
  while (chosen.length < Math.min(CITY_PICKUPS, pool.length)) {
    let best = pool[0]!;
    let bestGap = -1;
    for (const candidate of pool) {
      if (chosen.includes(candidate)) continue;
      const gap = chosen.length === 0 ? 0 : Math.min(...chosen.map((c) => hypot(c.node.x - candidate.node.x, c.node.z - candidate.node.z)));
      if (chosen.length === 0 || gap > bestGap) { best = candidate; bestGap = gap; }
      if (chosen.length === 0) break;
    }
    chosen.push(best);
  }
  return chosen.map((c, k): PickupPad => {
    const kind: PickupKind = k % 2 === 0 ? "health" : "ammo";
    return { id: `${kind}-${c.index}`, kind, x: c.node.x, z: c.node.z };
  });
}

function cityPlace(city: CityData, freeDrive: CombatOptions["freeDrive"], encounterBots: number, followers: number, training: boolean): Place {
  const geometry = createIndexedGeometry(city);
  const { bounds } = city;
  const layout: CombatArenaLayout = {
    halfExtent: Math.max(Math.abs(bounds.minX), Math.abs(bounds.maxX), Math.abs(bounds.minZ), Math.abs(bounds.maxZ)),
    obstacles: city.buildings.map((b) => {
      const xs = b.footprint.map((p) => p[0]);
      const zs = b.footprint.map((p) => p[1]);
      const [minX, maxX, minZ, maxZ] = [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)];
      return { x: (minX + maxX) / 2, z: (minZ + maxZ) / 2, halfX: (maxX - minX) / 2, halfZ: (maxZ - minZ) / 2 };
    }),
    ramps: [],
    pads: freeDrive ? [] : cityPads(city),
  };
  // Jump ramps are a rule of the level matches. Training and World Drive stay flat, so their replays do not move.
  if (!freeDrive && !training) layout.ramps = cityRamps(city, layout.pads, geometry);
  const margin = HIT_OFFSET + CAR_HIT_RADIUS;
  const inside = (x: number, z: number): boolean => x > bounds.minX && x < bounds.maxX && z > bounds.minZ && z < bounds.maxZ;
  const nav = !freeDrive || encounterBots > 0 || followers > 0 ? createStreetNav(city, geometry) : undefined;
  return {
    layout,
    padRadius: CITY_PAD_RADIUS,
    spawns(rng, botCount) {
      const pool: Spawn[] = city.spawns.length > 0 ? city.spawns : [{ x: 0, z: 0, heading: 0 }];
      // Cars that can never reach each other make no fight. Buildings can wall off a street or a yard, so in a match
      // the player starts where most of the others can be reached, and the bots start on streets that lead there.
      const reachable = (from: Spawn): Spawn[] => pool.filter((s) => s !== from && nav?.joined(from.x, from.z, s.x, s.z));
      const player = freeDrive ? freeDrive.start ?? pool[0]! : pool.find((s) => reachable(s).length >= pool.length / 2) ?? pool[0]!;
      if (freeDrive && botCount === 0) return [player];
      // Bots start on streets near the player, but not on top of them: a fight within seconds, not at once.
      const gap = (s: Spawn): number => hypot(s.x - player.x, s.z - player.z);
      const others = pool.filter((s) => s !== (freeDrive ? pool[0] : player));
      const joined = freeDrive ? others : reachable(player);
      const all = (joined.length >= botCount ? joined : others).sort((a, b) => gap(a) - gap(b));
      const apart = freeDrive
        ? all.filter((s) => gap(s) >= ENCOUNTER_MIN_GAP_M && inside(s.x, s.z))
        : all.filter((s) => gap(s) >= CITY_BOT_MIN_GAP);
      const starts = freeDrive || apart.length >= botCount ? apart : all;
      const near = starts.slice(0, Math.max(botCount, Math.min(CITY_BOT_POOL, starts.length)));
      for (let i = near.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rng() * (i + 1));
        [near[i], near[j]] = [near[j]!, near[i]!];
      }
      if (freeDrive) return [player, ...near.slice(0, botCount)];
      return [player, ...Array.from({ length: botCount }, (_, i) => near[i] ?? pool[(i + 1) % pool.length]!)];
    },
    cover: (ox, oz, dx, dz, limit = Infinity) => geometry.rayCoverWithin(ox, oz, dx, dz, limit),
    solid: (x, z) => !inside(x, z) || geometry.solidAt(x, z),
    afloat: geometry.inLowWall,
    settle(car) {
      for (let pass = 0; pass < 3; pass += 1) {
        const contacts = geometry.contacts(car.x, car.z, VEHICLE_RADIUS);
        for (const c of contacts) { car.x += c.nx * c.depth; car.z += c.nz * c.depth; }
        if (contacts.length === 0) break;
      }
      car.x = Math.max(bounds.minX + margin, Math.min(bounds.maxX - margin, car.x));
      car.z = Math.max(bounds.minZ + margin, Math.min(bounds.maxZ - margin, car.z));
    },
    nav,
    city: { geometry, bounds },
  };
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function isFiniteIn(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function validate(raw: unknown): { ok: true; input: InputCommand } | { ok: false; reason: InputRejection } {
  if (typeof raw !== "object" || raw === null) return { ok: false, reason: "bad-shape" };
  const c = raw as Record<string, unknown>;
  if (c.v !== CONTRACT_VERSION) return { ok: false, reason: c.v === undefined ? "bad-shape" : "bad-version" };
  if (typeof c.playerId !== "string" || typeof c.brake !== "boolean" || typeof c.tick !== "number") return { ok: false, reason: "bad-shape" };
  if (![c.fire, c.missile, c.special, c.mine].every(isOptionalBoolean)) return { ok: false, reason: "bad-shape" };
  if (c.playerId !== PLAYER_ID) return { ok: false, reason: "unknown-player" };
  if (!isFiniteIn(c.steer, -1, 1) || !isFiniteIn(c.throttle, -1, 1) || !Number.isInteger(c.tick) || c.tick < 0) return { ok: false, reason: "out-of-range" };
  return {
    ok: true,
    input: {
      v: CONTRACT_VERSION,
      tick: c.tick,
      playerId: PLAYER_ID,
      steer: c.steer,
      throttle: c.throttle,
      brake: c.brake,
      fire: c.fire === true,
      missile: c.missile === true,
      special: c.special === true,
      mine: c.mine === true,
    },
  };
}

/**
 * Create one deterministic, seeded combat match in the original arena. Pure TypeScript with no
 * React, DOM or timers, so a test, a render loop or a later server tick produce identical results.
 */
export function createCombatMatch(options: CombatOptions): CombatAuthority {
  return createMatch(arenaPlace(), options, undefined);
}

/**
 * Create one deterministic, seeded combat match in a compiled city: the player and the bots start on
 * road spawns, drive with footprint collision, and buildings block shots, locks and missiles. The
 * weapons, ammo, pickups, five-minute limit and win and loss rules are the arena's, unchanged.
 */
export function createCityMatch(city: CityData, options: CombatOptions): CityMatchAuthority {
  const { freeDrive } = options;
  const encounterBots = Math.max(0, Math.min(ENCOUNTER_BOTS, Math.floor(freeDrive?.encounter?.bots || 0)));
  const { bounds } = city;
  const room = Math.max(0, MAX_BOTS - encounterBots);
  const followers = (options.training ? [] : freeDrive?.followers ?? [])
    .filter((f) => f.x > bounds.minX && f.x < bounds.maxX && f.z > bounds.minZ && f.z < bounds.maxZ)
    .slice(0, room);
  return createMatch(cityPlace(city, freeDrive, encounterBots, followers.length, options.training === true), options, freeDrive, encounterBots, followers);
}

function createMatch(place: Place, options: CombatOptions, freeDrive: CombatOptions["freeDrive"], encounterBots = 0, followers: Follower[] = []): CityMatchAuthority {
  const { seed } = options;
  const playerKind = options.playerVehicle ?? "switchback";
  const botCount = freeDrive ? encounterBots : Math.max(0, Math.min(MAX_BOTS, Math.floor(options.bots ?? MAX_BOTS)));
  const layout = place.layout;
  const training = options.training === true;
  // A training run is Easy with a grace that never ends, so the bots' fire gate (`tick >= botGraceTicks`) never opens. Nobody fires, so nobody takes turns either.
  const difficulty = training ? "easy" : options.difficulty ?? DEFAULT_MATCH_DIFFICULTY;
  // Bots hit softer than the player so four of them are a threat, not an instant loss; the level sets how much.
  const rules = training ? { ...difficultyRules("easy"), botGraceTicks: Number.POSITIVE_INFINITY, botAttackers: undefined } : difficultyRules(difficulty);

  let rng = createRng(seed);
  let cars: Car[] = [];
  let brains: (BotBrain | null)[] = [];
  let pickups: PickupState[] = [];
  let missiles: Rocket[] = [];
  let nextMissileId = 1;
  let mines: Mine[] = [];
  let nextMineId = 1;
  /** The bots whose turn it is to shoot at the player, when the level limits how many may. */
  let attackers: string[] = [];
  let input: InputCommand;
  let tick = 0;
  let accumulator = 0;
  let disposed = false;
  let status: MatchStatus = "running";
  let reason: MatchReason | null = null;
  let endedTick: number | null = null;
  let events: SimEvent[] = [];
  // Pairs of cars that overlapped on the last tick, keyed by the two playerIds in loop order. Never in the snapshot.
  const touching = new Set<string>();

  function emit(event: SimEvent): void {
    events.push(event);
    if (events.length > EVENT_CAP) events.splice(0, events.length - EVENT_CAP);
  }

  function makeCar(playerId: string, kind: VehicleKind, bot: boolean, spawn: Spawn): Car {
    const spec = VEHICLE_SPECS[kind];
    return {
      playerId, x: spawn.x, z: spawn.z, heading: spawn.heading, speed: 0, vx: 0, vz: 0, offRoad: false,
      kind, bot, health: spec.maxHealth, maxHealth: spec.maxHealth, alive: true,
      missiles: MISSILE_START_AMMO, maxMissiles: MISSILE_MAX_AMMO,
      special: spec.special, specialCooldown: 0, lockId: null,
      lastHitTick: -1000, wreckedTick: null, airborne: 0, boost: 0,
      gunCooldown: 0, missileCooldown: 0, prevMissile: false, prevSpecial: false, impacted: false, ramCooldown: 0,
    };
  }

  function reset(): void {
    rng = createRng(seed);
    tick = 0;
    accumulator = 0;
    status = "running";
    reason = null;
    endedTick = null;
    nextMissileId = 1;
    missiles = [];
    mines = [];
    nextMineId = 1;
    attackers = [];
    events = [];
    input = { v: CONTRACT_VERSION, tick: 0, playerId: PLAYER_ID, steer: 0, throttle: 0, brake: false, fire: false, missile: false, special: false, mine: false };
    // The seed decides which spawn each bot takes and which vehicle it drives.
    const start = freeDrive?.start;
    const starts = place.spawns(rng, botCount);
    const player = makeCar(PLAYER_ID, playerKind, false, starts[0]!);
    if (start) {
      player.vx = start.vx;
      player.vz = start.vz;
      player.speed = start.vx * sin(start.heading) + start.vz * cos(start.heading);
      player.offRoad = !place.city!.geometry.onRoad(start.x, start.z);
    }
    if (freeDrive?.condition) {
      const { health, missiles, specialCooldown } = freeDrive.condition;
      // Bot gun damage can leave fractional health. Ammo and cooldown ticks are whole units.
      if (Number.isFinite(health)) player.health = Math.max(1, Math.min(player.maxHealth, health));
      if (Number.isFinite(missiles)) player.missiles = Math.max(0, Math.min(MISSILE_MAX_AMMO, Math.round(missiles)));
      if (Number.isFinite(specialCooldown)) {
        player.specialCooldown = Math.max(0, Math.min(SPECIAL_COOLDOWN_TICKS, Math.round(specialCooldown)));
      }
    }
    cars = [player];
    touching.clear();
    brains = [null];
    for (let i = 1; i <= botCount && i < starts.length; i += 1) {
      const kind = VEHICLE_KINDS[Math.floor(rng() * VEHICLE_KINDS.length)]!;
      const car = makeCar(`bot-${i}`, kind, true, starts[i]!);
      // A city match's last bot is the Rammer. Its kind was still drawn above, so no other draw moves.
      const rammer = i === MAX_BOTS && botCount === MAX_BOTS && !training && !freeDrive && place.city !== undefined;
      if (rammer) {
        const spec = VEHICLE_SPECS.rivet;
        car.kind = "rivet";
        car.special = "afterburner";
        car.health = spec.maxHealth;
        car.maxHealth = spec.maxHealth;
        car.role = "rammer";
      }
      // ...and the bot before it is the Minelayer. It keeps the kind, special and health the rng drew.
      const minelayer = i === MAX_BOTS - 1 && botCount === MAX_BOTS && !training && !freeDrive && place.city !== undefined;
      if (minelayer) car.role = "minelayer";
      cars.push(car);
      brains.push(
        rammer ? createBotBrain(seed + 7919 * i, rules, { rammer: true })
          : minelayer ? createBotBrain(seed + 7919 * i, rules, { minelayer: true })
            : createBotBrain(seed + 7919 * i, rules),
      );
    }
    // Followers come last and draw nothing, so the encounter and every rng draw are as without them.
    for (const f of followers) {
      const i = cars.length;
      const car = makeCar(`bot-${i}`, f.kind, true, { x: f.x, z: f.z, heading: f.heading });
      car.speed = f.speed;
      car.vx = f.speed * sin(f.heading);
      car.vz = f.speed * cos(f.heading);
      car.offRoad = !place.city!.geometry.onRoad(f.x, f.z);
      const { health, missiles, specialCooldown } = f.condition;
      if (Number.isFinite(health)) car.health = Math.max(1, Math.min(car.maxHealth, health));
      if (Number.isFinite(missiles)) car.missiles = Math.max(0, Math.min(MISSILE_MAX_AMMO, Math.round(missiles)));
      if (Number.isFinite(specialCooldown)) car.specialCooldown = Math.max(0, Math.min(SPECIAL_COOLDOWN_TICKS, Math.round(specialCooldown)));
      cars.push(car);
      brains.push(createBotBrain(seed + 7919 * i, rules, { follower: true }));
    }
    pickups = layout.pads.map((pad) => ({ ...pad, ready: true, respawnTicks: 0 }));
    emit({ v: CONTRACT_VERSION, tick: 0, kind: "spawned", playerId: PLAYER_ID });
    for (const car of cars) if (car.bot) emit({ v: CONTRACT_VERSION, tick: 0, kind: "spawned", playerId: car.playerId });
  }

  function carById(id: string | null): Car | undefined {
    return id === null ? undefined : cars.find((c) => c.playerId === id);
  }

  function damage(target: Car, amount: number, sourceId: string | null, weapon: WeaponKind, x: number, z: number): void {
    if (!target.alive || amount <= 0) return;
    const dealt = Math.min(target.health, amount);
    target.health -= dealt;
    target.lastHitTick = tick;
    emit({ v: CONTRACT_VERSION, tick, kind: "hit", playerId: sourceId ?? "arena", targetId: target.playerId, weapon, damage: dealt, x, z });
    if (target.health <= 0) {
      target.health = 0;
      target.alive = false;
      target.speed = 0;
      target.lockId = null;
      target.wreckedTick = tick;
      emit({ v: CONTRACT_VERSION, tick, kind: "wrecked", playerId: target.playerId, byId: sourceId, x: target.x, z: target.z });
    }
  }

  /** Deal the turns to shoot: the nearest bots go first, and those who just had a turn go to the back. Draws nothing from the generator. */
  function takeTurns(): void {
    const most = rules.botAttackers;
    if (most === undefined) return;
    const held = attackers.filter((id) => carById(id)?.alive);
    if (tick % ATTACK_TURN_TICKS !== 1 && held.length === attackers.length && attackers.length > 0) return;
    const player = cars[0]!;
    const gap = (car: Car): number => hypot(car.x - player.x, car.z - player.z) + (tick % ATTACK_TURN_TICKS === 1 && held.includes(car.playerId) ? ATTACK_TURN_REST_M : 0);
    // A Rammer has no gun, so it takes no turn from those that do, and waits for none.
    attackers = cars.filter((car) => car.bot && car.alive && car.role !== "rammer").sort((a, b) => gap(a) - gap(b)).slice(0, most).map((car) => car.playerId);
  }

  function commandFor(car: Car, index: number): BotCommand {
    if (!car.bot) {
      return { steer: input.steer, throttle: input.throttle, brake: input.brake, fire: input.fire === true, missile: input.missile === true, special: input.special === true };
    }
    const waiting = rules.botAttackers !== undefined && car.role !== "rammer" && !attackers.includes(car.playerId);
    return brains[index]!.think({ self: car, vehicles: cars, pickups, layout, tick, nav: place.nav, waiting });
  }

  /** A city car slides: steering turns the nose, the velocity lags it, and buildings are solid. */
  function driveCity(car: Car, command: BotCommand, ground: CityPlace): void {
    const spec = VEHICLE_SPECS[car.kind];
    const boosting = car.boost > 0;
    const maxSpeed = spec.maxSpeed * CITY_SPEED_SCALE * (boosting ? 1.6 : 1);
    const acceleration = spec.acceleration * CITY_ACCEL_SCALE * (boosting ? 2 : 1);
    const dt = TICK_SECONDS;
    const fx = sin(car.heading);
    const fz = cos(car.heading);
    let forward = car.vx * fx + car.vz * fz;
    let lateral = car.vx * fz - car.vz * fx;
    forward += command.throttle * acceleration * dt;
    if (command.brake) {
      const slowed = CITY_BRAKE_DECELERATION * dt;
      forward = Math.abs(forward) <= slowed ? 0 : forward - Math.sign(forward) * slowed;
    }
    // A car in the air has no road under it: no off-road drag, and it barely steers.
    const grounded = car.airborne === 0;
    const scrub = grounded && car.offRoad;
    forward -= forward * (CITY_DRAG + (scrub ? OFFROAD_DRAG : 0)) * dt;
    forward = Math.max(-maxSpeed * 0.4, Math.min(maxSpeed * (scrub ? OFFROAD_SPEED_KEPT : 1), forward));
    const authority = Math.max(-1, Math.min(1, forward / (maxSpeed * 0.25))) * (grounded ? 1 : AIR_STEER_KEPT);
    car.heading -= command.steer * spec.turnRate * authority * dt;
    lateral *= command.brake ? DRIFT_GRIP_KEPT : GRIP_KEPT;
    const nfx = sin(car.heading);
    const nfz = cos(car.heading);
    car.vx = nfx * forward + nfz * lateral;
    car.vz = nfz * forward - nfx * lateral;
    car.x += car.vx * dt;
    car.z += car.vz * dt;

    let hit = false;
    let impactSpeed = 0;
    for (let pass = 0; pass < 3; pass += 1) {
      let moved = false;
      for (const [cx, cz] of hitCircles(car.x, car.z, car.heading)) {
        for (const contact of ground.geometry.contacts(cx, cz, CAR_HIT_RADIUS)) {
          car.x += contact.nx * contact.depth;
          car.z += contact.nz * contact.depth;
          const vn = car.vx * contact.nx + car.vz * contact.nz;
          if (vn < 0) {
            car.vx -= (1 + RESTITUTION) * vn * contact.nx;
            car.vz -= (1 + RESTITUTION) * vn * contact.nz;
            impactSpeed = Math.max(impactSpeed, -vn);
          }
          car.vx *= CONTACT_FRICTION;
          car.vz *= CONTACT_FRICTION;
          moved = true;
          hit = true;
        }
      }
      if (!moved) break;
    }
    // The district edge is a wall too.
    const { bounds } = ground;
    const m = HIT_OFFSET + CAR_HIT_RADIUS;
    if (car.x < bounds.minX + m) { car.x = bounds.minX + m; car.vx = Math.max(0, car.vx); hit = true; }
    if (car.x > bounds.maxX - m) { car.x = bounds.maxX - m; car.vx = Math.min(0, car.vx); hit = true; }
    if (car.z < bounds.minZ + m) { car.z = bounds.minZ + m; car.vz = Math.max(0, car.vz); hit = true; }
    if (car.z > bounds.maxZ - m) { car.z = bounds.maxZ - m; car.vz = Math.min(0, car.vz); hit = true; }
    if (hit && !car.impacted && impactSpeed >= IMPACT_MIN_SPEED) {
      emit({ v: CONTRACT_VERSION, tick, kind: "impact", playerId: car.playerId, speed: impactSpeed });
    }
    car.impacted = hit;
    if (car.boost > 0) car.boost -= 1;
    // The heading has not changed since the car was steered.
    car.speed = car.vx * nfx + car.vz * nfz;
    car.offRoad = !ground.geometry.onRoad(car.x, car.z);
    if (car.airborne > 0) car.airborne -= 1;
    else if (car.speed >= RAMP_MIN_SPEED) {
      // A ramp is a sloped wedge along its street: either end launches a car that drives along it.
      for (const ramp of layout.ramps) {
        const heading = ramp.heading ?? 0;
        const dx = car.x - ramp.x;
        const dz = car.z - ramp.z;
        // Almost always the car is nowhere near the ramp, whichever way that points.
        if (Math.abs(dx) > ramp.halfX + ramp.halfZ || Math.abs(dz) > ramp.halfX + ramp.halfZ) continue;
        const along = dx * sin(heading) + dz * cos(heading);
        const across = dx * cos(heading) - dz * sin(heading);
        if (Math.abs(along) <= ramp.halfZ && Math.abs(across) <= ramp.halfX && Math.abs(cos(car.heading - heading)) >= RAMP_ALIGNED) {
          car.airborne = RAMP_AIR_TICKS;
          emit({ v: CONTRACT_VERSION, tick, kind: "launch", playerId: car.playerId });
          break;
        }
      }
    }
  }

  function drive(car: Car, command: BotCommand): void {
    if (place.city) return driveCity(car, command, place.city);
    const spec = VEHICLE_SPECS[car.kind];
    const boosting = car.boost > 0;
    const maxSpeed = spec.maxSpeed * (boosting ? 1.6 : 1) * (car.airborne > 0 ? 1.1 : 1);
    let speed = car.speed;
    speed += command.throttle * spec.acceleration * (boosting ? 2 : 1) * TICK_SECONDS;
    if (command.brake) {
      const slowed = BRAKE_DECELERATION * TICK_SECONDS;
      speed = Math.abs(speed) <= slowed ? 0 : speed - Math.sign(speed) * slowed;
    }
    speed -= speed * DRAG * TICK_SECONDS;
    speed = Math.max(-maxSpeed * 0.4, Math.min(maxSpeed, speed));
    // Airborne cars barely steer; a hard-won grip is part of the feel.
    const grip = Math.max(-1, Math.min(1, speed / (spec.maxSpeed * 0.3))) * (car.airborne > 0 ? 0.25 : 1);
    car.heading -= command.steer * spec.turnRate * grip * TICK_SECONDS;
    car.x += sin(car.heading) * speed * TICK_SECONDS;
    car.z += cos(car.heading) * speed * TICK_SECONDS;

    let hit = false;
    const limit = layout.halfExtent - VEHICLE_RADIUS;
    if (Math.abs(car.x) > limit) {
      car.x = Math.sign(car.x) * limit;
      hit = true;
    }
    if (Math.abs(car.z) > limit) {
      car.z = Math.sign(car.z) * limit;
      hit = true;
    }
    for (const box of layout.obstacles) hit = resolveBox(car, box, VEHICLE_RADIUS) || hit;
    if (hit) {
      if (!car.impacted && Math.abs(speed) >= IMPACT_MIN_SPEED) {
        emit({ v: CONTRACT_VERSION, tick, kind: "impact", playerId: car.playerId, speed: Math.abs(speed) });
      }
      speed *= WALL_SPEED_KEPT;
    }
    car.impacted = hit;

    if (car.airborne > 0) car.airborne -= 1;
    else if (speed >= RAMP_MIN_SPEED) {
      for (const ramp of layout.ramps) {
        if (Math.abs(car.x - ramp.x) <= ramp.halfX && Math.abs(car.z - ramp.z) <= ramp.halfZ) {
          car.airborne = RAMP_AIR_TICKS;
          speed = Math.min(spec.maxSpeed * 1.2, speed * 1.2);
          emit({ v: CONTRACT_VERSION, tick, kind: "launch", playerId: car.playerId });
          break;
        }
      }
    }
    if (car.boost > 0) car.boost -= 1;
    car.speed = speed;
  }

  function separate(): void {
    for (let i = 0; i < cars.length; i += 1) {
      for (let j = i + 1; j < cars.length; j += 1) {
        const a = cars[i];
        const b = cars[j];
        const dead = !a.alive || !b.alive;
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const distance = hypot(dx, dz);
        const minimum = VEHICLE_RADIUS * 2;
        // Cars are nearly always apart, and then there is nothing to forget either.
        if ((dead || distance >= minimum) && touching.size === 0) continue;
        const pair = `${a.playerId}|${b.playerId}`;
        if (dead || distance >= minimum) {
          touching.delete(pair);
          continue;
        }
        const nx = distance > 1e-6 ? dx / distance : 1;
        const nz = distance > 1e-6 ? dz / distance : 0;
        // A live Rammer that meets a car at speed rams it. The closing speed along the line between the centres is
        // the same whichever of the pair is the Rammer, and is read before the cars are pushed apart.
        const rammer = a.role === "rammer" ? a : b.role === "rammer" ? b : null;
        const struck = rammer === null ? null : rammer === a ? b : a;
        const along = (a.vx - b.vx) * nx + (a.vz - b.vz) * nz;
        const rams = rammer !== null && struck !== null && along >= RAM_MIN_SPEED && rammer.ramCooldown === 0 && tick >= rules.botGraceTicks;
        // A bump is the first tick a pair overlaps at speed. A pair that stays pressed together is not a new one.
        if (!touching.has(pair)) {
          touching.add(pair);
          if (along >= IMPACT_MIN_SPEED) {
            const mx = (a.x + b.x) / 2;
            const mz = (a.z + b.z) / 2;
            emit({ v: CONTRACT_VERSION, tick, kind: "impact", playerId: a.playerId, speed: along, otherId: b.playerId, x: mx, z: mz });
            emit({ v: CONTRACT_VERSION, tick, kind: "impact", playerId: b.playerId, speed: along, otherId: a.playerId, x: mx, z: mz });
          }
        }
        const push = (minimum - distance) / 2;
        a.x -= nx * push;
        a.z -= nz * push;
        b.x += nx * push;
        b.z += nz * push;
        for (const car of [a, b]) {
          if (rams && car === struck) continue;
          car.speed *= 0.9;
          car.vx *= 0.9;
          car.vz *= 0.9;
        }
        if (rams) {
          damage(struck, RAM_DAMAGE * rules.botDamageScale, rammer.playerId, "ram", struck.x, struck.z);
          struck.speed *= RAM_SLOW;
          struck.vx *= RAM_SLOW;
          struck.vz *= RAM_SLOW;
          rammer.ramCooldown = RAM_COOLDOWN_TICKS;
        }
      }
    }
  }

  function updateLock(car: Car): void {
    if (!car.alive) return;
    const fx = sin(car.heading);
    const fz = cos(car.heading);
    const angleTo = (other: Car): number => Math.abs(atan2(fx * (other.z - car.z) - fz * (other.x - car.x), fx * (other.x - car.x) + fz * (other.z - car.z)));
    // The direction is not normalised, so the ray's parameter is in car-to-car lengths: 1 is the other car, and
    // only a wall before it is in the way. What stands behind the other car does not matter.
    const visible = (other: Car): boolean => place.cover(car.x, car.z, other.x - car.x, other.z - car.z, 1) >= 1;
    const inRange = (other: Car): boolean => other.alive && other !== car && hypot(other.x - car.x, other.z - car.z) <= LOCK_RANGE;
    // The cheap questions first: how far, then the angle, and only then a ray through the city.
    const kept = carById(car.lockId);
    if (kept && inRange(kept) && angleTo(kept) <= LOCK_KEEP_CONE && visible(kept)) return;
    let best: Car | null = null;
    let bestDistance = Infinity;
    for (const other of cars) {
      if (!inRange(other) || angleTo(other) > LOCK_CONE || !visible(other)) continue;
      const d = hypot(other.x - car.x, other.z - car.z);
      if (d < bestDistance) {
        bestDistance = d;
        best = other;
      }
    }
    car.lockId = best ? best.playerId : null;
  }

  function fireGun(car: Car): void {
    const heading = car.heading + (rng() * 2 - 1) * (car.bot ? rules.botSpread : PLAYER_SPREAD);
    const dx = sin(heading);
    const dz = cos(heading);
    const ox = car.x + dx * 1.5;
    const oz = car.z + dz * 1.5;
    const cover = place.cover(ox, oz, dx, dz, GUN_RANGE);
    let reach = Math.min(GUN_RANGE, cover);
    let victim: Car | null = null;
    for (const other of cars) {
      if (!other.alive || other.playerId === car.playerId) continue;
      const rx = other.x - ox;
      const rz = other.z - oz;
      const along = rx * dx + rz * dz;
      if (along < 0 || along > reach) continue;
      if (Math.abs(rx * dz - rz * dx) > HIT_RADIUS) continue;
      reach = along;
      victim = other;
    }
    emit({ v: CONTRACT_VERSION, tick, kind: "shot", playerId: car.playerId, x: ox, z: oz, toX: ox + dx * reach, toZ: oz + dz * reach });
    if (victim) damage(victim, GUN_DAMAGE * (car.bot ? rules.botDamageScale : 1), car.playerId, "gun", ox + dx * reach, oz + dz * reach);
  }

  function launchMissile(car: Car): void {
    car.missiles -= 1;
    car.missileCooldown = MISSILE_COOLDOWN_TICKS;
    const targetId = car.lockId;
    missiles.push({ id: nextMissileId++, ownerId: car.playerId, x: car.x + sin(car.heading) * 1.8, z: car.z + cos(car.heading) * 1.8, heading: car.heading, targetId, age: 0 });
    emit({ v: CONTRACT_VERSION, tick, kind: "missile-launched", playerId: car.playerId, targetId });
  }

  function useSpecial(car: Car): void {
    car.specialCooldown = SPECIAL_COOLDOWN_TICKS;
    emit({ v: CONTRACT_VERSION, tick, kind: "special", playerId: car.playerId, special: car.special });
    if (car.special === "repair") {
      car.health = Math.min(car.maxHealth, car.health + REPAIR_AMOUNT);
    } else if (car.special === "afterburner") {
      car.boost = BOOST_TICKS;
    } else {
      for (const other of cars) {
        if (!other.alive || other.playerId === car.playerId) continue;
        const d = hypot(other.x - car.x, other.z - car.z);
        if (d > SHOCKWAVE_RADIUS) continue;
        // Shove the target away from the blast; cover and walls still hold it in.
        const nx = d > 1e-6 ? (other.x - car.x) / d : 1;
        const nz = d > 1e-6 ? (other.z - car.z) / d : 0;
        other.x += nx * 2.5;
        other.z += nz * 2.5;
        place.settle(other);
        damage(other, Math.round(SHOCKWAVE_DAMAGE * (car.bot ? rules.botDamageScale : 1)), car.playerId, "special", other.x, other.z);
      }
    }
  }

  /** Drop a mine MINE_DROP_BACK behind the car, or under it when that spot is cover or off the map. */
  function layMine(car: Car): void {
    if ((car.mineCooldown ?? 0) > 0 || mines.filter((m) => m.ownerId === car.playerId).length >= MINE_MAX_LIVE) return;
    const x = car.x - sin(car.heading) * MINE_DROP_BACK;
    const z = car.z - cos(car.heading) * MINE_DROP_BACK;
    const clear = !place.solid(x, z) && !place.afloat?.(x, z);
    const at = clear ? { x, z } : { x: car.x, z: car.z };
    mines.push({ id: nextMineId++, ownerId: car.playerId, x: at.x, z: at.z, armed: false, laidTick: tick });
    emit({ v: CONTRACT_VERSION, tick, kind: "mine-laid", playerId: car.playerId, x: at.x, z: at.z });
    car.mineCooldown = MINE_COOLDOWN_TICKS;
  }

  function stepMines(): void {
    const remaining: Mine[] = [];
    for (const mine of mines) {
      // Whole ticks since the one it was laid on: the laying tick itself is not one of them.
      const elapsed = tick - mine.laidTick;
      if (elapsed >= MINE_ARM_TICKS) mine.armed = true;
      const victim = mine.armed
        ? cars.find((c) => c.alive && c.airborne === 0 && c.playerId !== mine.ownerId && hypot(c.x - mine.x, c.z - mine.z) <= MINE_TRIGGER_RADIUS)
        : undefined;
      if (victim) {
        // A bot's mine is scaled by the level like its gun and missile; the player's keeps its full damage.
        const layer = carById(mine.ownerId);
        damage(victim, layer?.bot ? Math.round(MINE_DAMAGE * rules.botDamageScale) : MINE_DAMAGE, mine.ownerId, "mine", mine.x, mine.z);
        victim.speed *= MINE_SLOW;
        victim.vx *= MINE_SLOW;
        victim.vz *= MINE_SLOW;
      } else if (elapsed < MINE_LIFETIME_TICKS) remaining.push(mine);
    }
    mines = remaining;
  }

  function explode(missile: Rocket, direct: Car | null): void {
    for (const other of cars) {
      if (!other.alive || other.playerId === missile.ownerId) continue;
      const d = hypot(other.x - missile.x, other.z - missile.z);
      if (other !== direct && d > SPLASH_RADIUS) continue;
      const falloff = other === direct ? 1 : 1 - 0.6 * (d / SPLASH_RADIUS);
      const owner = carById(missile.ownerId);
      damage(other, Math.round(MISSILE_DAMAGE * falloff * (owner?.bot ? rules.botDamageScale : 1)), missile.ownerId, "missile", missile.x, missile.z);
    }
  }

  function stepMissiles(): void {
    const remaining: Rocket[] = [];
    for (const missile of missiles) {
      const target = carById(missile.targetId);
      if (target?.alive) {
        const desired = atan2(target.x - missile.x, target.z - missile.z);
        let error = desired - missile.heading;
        while (error > Math.PI) error -= Math.PI * 2;
        while (error < -Math.PI) error += Math.PI * 2;
        const maxTurn = MISSILE_TURN * TICK_SECONDS;
        missile.heading += Math.max(-maxTurn, Math.min(maxTurn, error));
      }
      missile.x += sin(missile.heading) * MISSILE_SPEED * TICK_SECONDS;
      missile.z += cos(missile.heading) * MISSILE_SPEED * TICK_SECONDS;
      missile.age += 1;

      let direct: Car | null = null;
      for (const other of cars) {
        if (other.alive && other.playerId !== missile.ownerId && hypot(other.x - missile.x, other.z - missile.z) < HIT_RADIUS + 0.4) {
          direct = other;
          break;
        }
      }
      const blocked = place.solid(missile.x, missile.z);
      if (direct || blocked || missile.age >= MISSILE_LIFE_TICKS) explode(missile, direct);
      else remaining.push(missile);
    }
    missiles = remaining;
  }

  function stepPickups(): void {
    for (const pad of pickups) {
      if (!pad.ready) {
        pad.respawnTicks -= 1;
        if (pad.respawnTicks <= 0) {
          pad.ready = true;
          pad.respawnTicks = 0;
          emit({ v: CONTRACT_VERSION, tick, kind: "pickup-ready", padId: pad.id });
        }
        continue;
      }
      for (const car of cars) {
        if (!car.alive || hypot(car.x - pad.x, car.z - pad.z) > place.padRadius) continue;
        if (pad.kind === "health" ? car.health >= car.maxHealth : car.missiles >= car.maxMissiles) continue;
        if (pad.kind === "health") car.health = Math.min(car.maxHealth, car.health + HEALTH_PICKUP);
        else car.missiles = Math.min(car.maxMissiles, car.missiles + AMMO_PICKUP);
        pad.ready = false;
        pad.respawnTicks = PICKUP_RESPAWN_TICKS;
        emit({ v: CONTRACT_VERSION, tick, kind: "pickup", playerId: car.playerId, padId: pad.id, pickup: pad.kind });
        break;
      }
    }
  }

  function finish(next: MatchStatus, why: MatchReason): void {
    status = next;
    reason = why;
    endedTick = tick;
    missiles = [];
    mines = [];
    emit({ v: CONTRACT_VERSION, tick, kind: "match-ended", status: next, reason: why });
  }

  function checkEnd(): void {
    const player = cars[0];
    const bots = cars.filter((c) => c.bot);
    if (!player.alive) return finish("lost", "wrecked");
    if (bots.every((b) => !b.alive)) return finish("won", "last-car-running");
    if (tick >= MATCH_TICKS) {
      // Time is up: the player wins only by being the healthiest car still running.
      const strongest = Math.max(...bots.filter((b) => b.alive).map((b) => b.health / b.maxHealth));
      return player.health / player.maxHealth > strongest ? finish("won", "time-limit") : finish("lost", "time-limit");
    }
  }

  function step(): void {
    tick += 1;
    if (status !== "running") return;
    takeTurns();
    const commands = cars.map((car, index) => (car.alive ? commandFor(car, index) : null));
    cars.forEach((car, index) => {
      const command = commands[index];
      if (command) drive(car, command);
    });
    separate();
    for (const car of cars) updateLock(car);
    cars.forEach((car, index) => {
      const command = commands[index];
      if (!car.alive || !command) return;
      if (car.gunCooldown > 0) car.gunCooldown -= 1;
      if (car.missileCooldown > 0) car.missileCooldown -= 1;
      if (car.specialCooldown > 0) car.specialCooldown -= 1;
      if (car.mineCooldown !== undefined && car.mineCooldown > 0) car.mineCooldown -= 1;
      if (car.ramCooldown > 0) car.ramCooldown -= 1;
      if (command.fire && car.gunCooldown === 0) {
        car.gunCooldown = GUN_COOLDOWN_TICKS;
        fireGun(car);
      }
      if (command.missile && !car.prevMissile && car.missiles > 0 && car.missileCooldown === 0) launchMissile(car);
      if (command.special && !car.prevSpecial && car.specialCooldown === 0) useSpecial(car);
      // A bot lays a mine only when its brain's command says so; the player's input decides for the player.
      if (car.bot ? command.mine === true : input.mine === true) layMine(car);
      car.prevMissile = command.missile;
      car.prevSpecial = command.special;
    });
    stepMissiles();
    stepMines();
    stepPickups();
    if (!freeDrive) checkEnd();
  }

  reset();

  return {
    layout,
    submitInput(raw): InputResult {
      const checked = validate(raw);
      if (!checked.ok) return { accepted: false, reason: checked.reason };
      input = checked.input;
      return { accepted: true };
    },
    advance(elapsedSeconds) {
      if (disposed || !Number.isFinite(elapsedSeconds) || elapsedSeconds <= 0) return 0;
      accumulator += elapsedSeconds;
      let steps = Math.floor(accumulator / TICK_SECONDS + 1e-9);
      if (steps > MAX_STEPS_PER_ADVANCE) {
        // A stall (hidden tab, long frame) must not replay as a burst: drop the backlog.
        steps = MAX_STEPS_PER_ADVANCE;
        accumulator = 0;
      } else {
        accumulator = Math.max(0, accumulator - steps * TICK_SECONDS);
      }
      for (let i = 0; i < steps; i += 1) step();
      return steps;
    },
    snapshot(): CombatSnapshot {
      return {
        v: CONTRACT_VERSION,
        tick,
        seed,
        vehicles: cars.map((car) => {
          const seen: CombatVehicleState = {
            playerId: car.playerId, x: car.x, z: car.z, heading: car.heading, speed: car.speed,
            kind: car.kind, bot: car.bot, health: car.health, maxHealth: car.maxHealth, alive: car.alive,
            missiles: car.missiles, maxMissiles: car.maxMissiles, special: car.special, specialCooldown: car.specialCooldown,
            lockId: car.lockId, lastHitTick: car.lastHitTick, wreckedTick: car.wreckedTick, airborne: car.airborne, boost: car.boost,
          };
          if (car.mineCooldown !== undefined) seen.mineCooldown = car.mineCooldown;
          if (car.role !== undefined) seen.role = car.role;
          return seen;
        }),
        missiles: missiles.map((m) => ({ id: m.id, ownerId: m.ownerId, x: m.x, z: m.z, heading: m.heading, targetId: m.targetId })),
        ...(mines.length === 0 ? {} : { mines: mines.map((m) => ({ id: m.id, ownerId: m.ownerId, x: m.x, z: m.z, armed: m.armed })) }),
        pickups: pickups.map(({ id, kind, x, z, ready, respawnTicks }) => ({ id, kind, x, z, ready, respawnTicks })),
        match: { status, reason, endedTick, timeLimitTicks: freeDrive ? 0 : MATCH_TICKS, difficulty, botsAlive: cars.filter((c) => c.bot && c.alive).length },
      };
    },
    playerMotion() {
      const { x, z, heading, vx, vz } = cars[0]!;
      return { x, z, heading, vx, vz };
    },
    drainEvents() {
      const drained = events;
      events = [];
      return drained;
    },
    restart() {
      if (!disposed) reset();
    },
    dispose() {
      disposed = true;
    },
  };
}
