/**
 * Versioned simulation contracts. Nothing here imports React, the DOM or a renderer, so the same
 * input, event and snapshot shapes can later cross a network boundary unchanged.
 */
import type { Difficulty } from "./difficulty";

export const CONTRACT_VERSION = 1 as const;
export const TICK_RATE = 60;
export const TICK_SECONDS = 1 / TICK_RATE;
/** Upper bound on fixed steps taken for one `advance` call, so a stall never causes a catch-up burst. */
export const MAX_STEPS_PER_ADVANCE = 5;

export interface InputCommand {
  v: typeof CONTRACT_VERSION;
  /** Tick the client believed it was on when sampling; recorded for later reconciliation. */
  tick: number;
  playerId: string;
  /** -1 (full left) .. 1 (full right) */
  steer: number;
  /** -1 (reverse) .. 1 (full throttle) */
  throttle: number;
  brake: boolean;
  /** Optional combat controls; absent means not pressed, so version-1 drive-only inputs stay valid. */
  fire?: boolean;
  missile?: boolean;
  special?: boolean;
  /** Lay a mine behind the car. */
  mine?: boolean;
}

export type InputRejection = "bad-shape" | "bad-version" | "out-of-range" | "unknown-player";

export type InputResult = { accepted: true } | { accepted: false; reason: InputRejection };

export interface VehicleState {
  playerId: string;
  x: number;
  z: number;
  /** Radians. Forward is (sin heading, cos heading). */
  heading: number;
  speed: number;
}

export interface Obstacle {
  x: number;
  z: number;
  halfX: number;
  halfZ: number;
}

export interface ArenaLayout {
  halfExtent: number;
  obstacles: readonly Obstacle[];
}

export type VehicleKind = "switchback" | "rivet" | "voltage";
export type WeaponKind = "gun" | "missile" | "special" | "mine" | "ram";
export type SpecialKind = "repair" | "shockwave" | "afterburner";
export type PickupKind = "health" | "ammo";
export type MatchStatus = "running" | "won" | "lost";
export type MatchReason = "last-car-running" | "wrecked" | "time-limit";

type Stamp = { v: typeof CONTRACT_VERSION; tick: number };

export type SimEvent =
  | (Stamp & { kind: "spawned"; playerId: string })
  /** `otherId`, `x` and `z` are set only when the impact is with another car (the contact point is the midpoint of the two centres). */
  | (Stamp & { kind: "impact"; playerId: string; speed: number; otherId?: string; x?: number; z?: number })
  /** A gun shot from the shooter to where it ended (a target, cover or maximum range). */
  | (Stamp & { kind: "shot"; playerId: string; x: number; z: number; toX: number; toZ: number })
  | (Stamp & { kind: "missile-launched"; playerId: string; targetId: string | null })
  | (Stamp & { kind: "hit"; playerId: string; targetId: string; weapon: WeaponKind; damage: number; x: number; z: number })
  | (Stamp & { kind: "wrecked"; playerId: string; byId: string | null; x: number; z: number })
  | (Stamp & { kind: "pickup"; playerId: string; padId: string; pickup: PickupKind })
  | (Stamp & { kind: "pickup-ready"; padId: string })
  | (Stamp & { kind: "special"; playerId: string; special: SpecialKind })
  | (Stamp & { kind: "launch"; playerId: string })
  | (Stamp & { kind: "mine-laid"; playerId: string; x: number; z: number })
  | (Stamp & { kind: "match-ended"; status: MatchStatus; reason: MatchReason });

/** A ramp: driving onto it at speed launches the vehicle. */
export interface Ramp {
  x: number;
  z: number;
  halfX: number;
  halfZ: number;
  /**
   * The direction along the ramp, in the sim's convention (x grows with sin, z with cos). With a heading, `halfX` is
   * the half width across the ramp and `halfZ` the half length along it, in the ramp's own frame. Without one the
   * ramp is axis-aligned, as the arena's are.
   */
  heading?: number;
}

export interface PickupPad {
  id: string;
  kind: PickupKind;
  x: number;
  z: number;
}

export interface CombatArenaLayout extends ArenaLayout {
  ramps: readonly Ramp[];
  pads: readonly PickupPad[];
}

export interface CombatVehicleState extends VehicleState {
  kind: VehicleKind;
  bot: boolean;
  health: number;
  maxHealth: number;
  alive: boolean;
  missiles: number;
  maxMissiles: number;
  special: SpecialKind;
  /** Ticks until the special is ready again; 0 means ready. */
  specialCooldown: number;
  /** The enemy the missile would home on right now, or null when nothing is locked. */
  lockId: string | null;
  lastHitTick: number;
  wreckedTick: number | null;
  /** Ticks of airtime left after a ramp launch. */
  airborne: number;
  /** Ticks of afterburner left. */
  boost: number;
  /** Ticks until the car can lay another mine; 0 means ready. Omitted until the car lays its first mine. */
  mineCooldown?: number;
  /** Set only on a city match's Rammer (a gunless bot that charges and rams) and Minelayer (a gunless bot that drops mines). Gunners and the player have no `role` key. */
  role?: "rammer" | "minelayer";
}

export interface MissileState {
  id: number;
  ownerId: string;
  x: number;
  z: number;
  heading: number;
  targetId: string | null;
}

/** A mine on the street. It is harmless to its owner and, until it arms, to everyone else. */
export interface MineState {
  id: number;
  ownerId: string;
  x: number;
  z: number;
  armed: boolean;
}

export interface PickupState extends PickupPad {
  ready: boolean;
  /** Ticks until the pad is ready again. */
  respawnTicks: number;
}

export interface MatchState {
  status: MatchStatus;
  reason: MatchReason | null;
  /** Tick the match ended on, or null while it is running. */
  endedTick: number | null;
  timeLimitTicks: number;
  /** The difficulty the bots ran under, so a snapshot names its rules. Additive: the contract version is unchanged. */
  difficulty: Difficulty;
  botsAlive: number;
}

export interface Snapshot {
  v: typeof CONTRACT_VERSION;
  tick: number;
  seed: number;
  vehicles: readonly VehicleState[];
}

/**
 * The authority boundary. Today a local in-process world implements it; a remote server could
 * implement the same surface later without the renderer or UI changing.
 */
export interface LocalAuthority {
  readonly layout: ArenaLayout;
  submitInput(input: unknown): InputResult;
  /** Accumulate real elapsed seconds and run whole fixed ticks. Returns the ticks taken. */
  advance(elapsedSeconds: number): number;
  snapshot(): Snapshot;
  drainEvents(): SimEvent[];
  dispose(): void;
}

export interface CombatSnapshot extends Snapshot {
  vehicles: readonly CombatVehicleState[];
  missiles: readonly MissileState[];
  /** The mines on the street; omitted (no key) while there are none, so a match that lays none serializes as before. */
  mines?: readonly MineState[];
  pickups: readonly PickupState[];
  match: MatchState;
}

/** A local authority that runs one combat match. */
export interface CombatAuthority extends LocalAuthority {
  readonly layout: CombatArenaLayout;
  snapshot(): CombatSnapshot;
  /** Begin a fresh match from the same seed and options. */
  restart(): void;
}
