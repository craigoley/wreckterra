/**
 * A fence, a bench or a bus stop that a car has just knocked over: what it sounds like and the dust and bits it throws.
 * Pure data and arithmetic. The simulation knows nothing of it, so none of this can change a match.
 */
import type { StreetThing } from "../maps/scenery";

export interface Crash {
  kind: StreetThing["kind"];
  x: number;
  z: number;
  /** Which way the piece runs, as in StreetThing, and how long and high it is. */
  turn: number;
  long: number;
  height: number;
  /** The way it falls. */
  fallX: number;
  fallZ: number;
  /** The car that did it: where its middle was, the way it went and how fast, in metres a second, and whose it was. */
  carX: number;
  carZ: number;
  goX: number;
  goZ: number;
  speed: number;
  playerId?: string | undefined;
}

export type CrashMaterial = "wood" | "metal" | "stone" | "hedge" | "glass";
export const CRASH_MATERIAL: Readonly<Record<StreetThing["kind"], CrashMaterial>> = { fence: "metal", stop: "metal", boards: "wood", bench: "wood", wall: "stone", hedge: "hedge", shelter: "glass" };

/** A car that only leans on a piece pushes it over without a noise. */
const QUIET_SPEED = 1.5;
/** From this speed on a crash is as loud as it gets. */
const LOUD_SPEED = 22;
/** Another car's crash is not worth a sound below this: it is a few streets away. */
const FAINT = 0.08;
/** At most this many sounds for what fell in one frame, each of another material. */
const CRASHES_AT_ONCE = 2;

/** The player's own crash is this loud at its hardest, and another car's right beside the player. At its softest the player's is still the louder. */
const OWN_VOLUME = 0.7;
const OTHER_VOLUME = 0.32;
const SOFTEST = 0.45;

export interface CrashCue { material: CrashMaterial; volume: number; own: boolean }

/** The sounds of what fell in one frame: the loudest of each material, the loudest first. The player's own always come before the others'. */
export function crashCues(crashes: readonly Crash[], me: { playerId: string; x: number; z: number }): CrashCue[] {
  const loudest = new Map<CrashMaterial, CrashCue>();
  for (const crash of crashes) {
    if (crash.speed < QUIET_SPEED) continue;
    const own = crash.playerId === me.playerId;
    const force = SOFTEST + (1 - SOFTEST) * Math.min(1, crash.speed / LOUD_SPEED);
    const volume = own ? OWN_VOLUME * force : (OTHER_VOLUME * force) / (1 + Math.hypot(crash.x - me.x, crash.z - me.z) / 25);
    if (volume < FAINT) continue;
    const material = CRASH_MATERIAL[crash.kind];
    if (volume > (loudest.get(material)?.volume ?? 0)) loudest.set(material, { material, volume, own });
  }
  return [...loudest.values()].sort((a, b) => b.volume - a.volume).slice(0, CRASHES_AT_ONCE);
}

/** What a piece of each material throws: clouds of dust, and bits that drop. Colours are linear, as light counts them, not as on a screen. */
export const CRASH_THROWS: Readonly<Record<CrashMaterial, { dust: number; dustColour: readonly [number, number, number]; bits: number; bitColour: readonly [number, number, number]; bitLong: number; sparks: number }>> = {
  wood: { dust: 5, dustColour: [0.32, 0.25, 0.17], bits: 8, bitColour: [0.24, 0.14, 0.07], bitLong: 2.6, sparks: 0 },
  metal: { dust: 4, dustColour: [0.3, 0.28, 0.25], bits: 0, bitColour: [0, 0, 0], bitLong: 1, sparks: 8 },
  stone: { dust: 9, dustColour: [0.24, 0.215, 0.18], bits: 6, bitColour: [0.3, 0.27, 0.23], bitLong: 0.8, sparks: 0 },
  hedge: { dust: 3, dustColour: [0.2, 0.2, 0.12], bits: 12, bitColour: [0.07, 0.17, 0.04], bitLong: 0.7, sparks: 0 },
  glass: { dust: 4, dustColour: [0.34, 0.35, 0.36], bits: 10, bitColour: [0.5, 0.62, 0.68], bitLong: 0.8, sparks: 4 },
};

/** Dust is spent from a purse, so a car that mows down a whole fence, or five that do, never costs a phone more than this. */
export const DUST_AT_ONCE = 90;
export const DUST_A_SECOND = 140;
/** The other cars leave this much in it, so that the player's own crash always shows. */
export const DUST_KEPT = 40;
/** Nobody sees the dust of a bench beyond this. */
export const DUST_SEEN_M = 130;

/**
 * What a crash may spend of the `left` in the purse. The player's own takes a third of it at most, so on a long wall
 * each piece throws a little less and none throws nothing. Another car's gets all it needs or nothing.
 */
export function crashSpend(cost: number, left: number, own: boolean): number {
  if (own) return left > 0 ? Math.min(cost, Math.ceil(left / 3)) : 0;
  return cost <= left - DUST_KEPT ? cost : 0;
}

/** How many particles a crash throws; none when the car only leaned on the piece. */
export function crashCost(crash: Pick<Crash, "kind" | "speed">): number {
  if (crash.speed < QUIET_SPEED) return 0;
  const { dust, bits, sparks } = CRASH_THROWS[CRASH_MATERIAL[crash.kind]];
  return dust + bits + sparks;
}
