/**
 * What a live place has besides streets and buildings: water, bridges, fountains and statues. Only the shapes and what
 * they mean for a car; scenery-builder.ts works them out from the map.
 */
import type { Vec2 } from "./city-compiler.ts";

export const BRIDGE_STRUCTURES = ["suspension", "cable-stayed", "arch", "truss"] as const;
export type BridgeStructure = (typeof BRIDGE_STRUCTURES)[number];
export const STATUE_KINDS = ["statue", "bust", "sculpture", "obelisk"] as const;
export type StatueKind = (typeof STATUE_KINDS)[number];
/** What open ground is made of. Where two lie on each other, the later one is on top. */
export const GROUND_KINDS = ["grass", "sand", "paving", "parking", "turf", "court"] as const;
export type GroundKind = (typeof GROUND_KINDS)[number];

/**
 * The steel or stone that stands above a bridge's deck, from one end of the water to the other. Where the map has the
 * bridge's own two towers as buildings, `towers` says how far along they stand, in metres, and `top` how high.
 */
export interface Span { a: Vec2; b: Vec2; width: number; structure: BridgeStructure; colour?: string; towers?: [number, number]; top?: number }
/** Water lies left of the line from a to b. `pool` marks the edge of a small basin, which has a lower wall. */
export interface Bank { a: Vec2; b: Vec2; pool?: true }
export interface Fountain { x: number; z: number; jet: number }
/** Streams and ditches are too narrow to hold a car up: it splashes through. `rims` are the soft banks around them. */
export interface Streams { water: Vec2[][][]; rims: Vec2[][][] }
/** Lights at a junction or a crossing, on a pole at the kerb. `turn` is the way the street runs, in radians. */
export interface TrafficLight { x: number; z: number; turn: number }
export interface Statue { x: number; z: number; type: StatueKind; height: number; turn: number }

/** A bus shelter is this long and deep, in metres. */
export const SHELTER_LONG_M = 3.4;
export const SHELTER_DEEP_M = 1.3;
/** What a stretch of fence is: bars, boards, stone or leaves. */
export type Barrier = "fence" | "boards" | "wall" | "hedge";
/**
 * A small thing that a car knocks over: one piece of a fence, a bench, a bus stop's pole or its shelter. Its long side
 * runs along x before it is turned by `turn` radians, and its front looks along +z.
 */
export type StreetThing =
  | { kind: Barrier; x: number; z: number; turn: number; long: number; height: number; colour?: string }
  | { kind: "bench" | "stop" | "shelter"; x: number; z: number; turn: number };

export const BENCH_LONG_M = 1.7;
/** How deep each of them is, from its front to its back. */
export const DEEP_M: Record<StreetThing["kind"], number> = { fence: 0.08, boards: 0.08, wall: 0.42, hedge: 0.76, bench: 0.56, stop: 0.12, shelter: SHELTER_DEEP_M };

export interface Scenery {
  /** Open water as polygons, outer ring first and islands after it, without the strips where a way crosses. */
  water: Vec2[][][];
  /** Those strips: the bridge decks. */
  decks: Vec2[][][];
  /** The edges of the water, which get a low wall. The edge of the map is not one. */
  banks: Bank[];
  spans: Span[];
  fountains: Fountain[];
  statues: Statue[];
  /**
   * Where the sea or a lake runs up a beach there is no wall: wet sand a car can drive on, then foam, where it stops.
   * The wet sand reaches a little under the dry sand and under the water.
   */
  shore?: { wet: Vec2[][][]; foam: Vec2[][][] };
  /** Drawn and splashed through, but they stop no car. */
  streams?: Streams;
  /** Squares, car parks, lawns, beaches and sports pitches: polygons with their holes, clear of each other and of water. */
  ground?: { kind: GroundKind; polygons: Vec2[][][] }[];
  lights?: TrafficLight[];
  /** Only drawn: they stop no car and no shot. */
  things?: StreetThing[];
  /** The small things were read too, not only what the map tiles hold. */
  full?: true;
}

/** Half the side of a statue's base, which is what a car hits. */
export function statueHalf(statue: Statue): number {
  return Math.min(2.4, Math.max(0.7, statue.height * 0.16));
}

/** Everything of the scenery that stops a car and lets a shot pass, as polygons with their holes. */
export function lowWalls(scenery: Scenery | undefined): Vec2[][][] {
  if (!scenery) return [];
  return [
    ...scenery.water,
    ...scenery.statues.map((s) => { const h = statueHalf(s); return [[[s.x - h, s.z - h], [s.x + h, s.z - h], [s.x + h, s.z + h], [s.x - h, s.z + h]] as Vec2[]]; }),
  ];
}
