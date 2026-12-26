/**
 * Fences, walls, hedges, benches and bus stops, and how they fall when a car drives into them. All of a place's pieces
 * are one mesh, so they cost one draw call. A falling piece rewrites its own few corners in it and nothing else.
 *
 * INVARIANT only-looks: this reads where the cars are and changes nothing about them.
 */
import { Color, type BufferAttribute, type BufferGeometry } from "three";
import type { CombatVehicleState } from "../sim/contracts";
import { BENCH_LONG_M, DEEP_M, SHELTER_LONG_M, type StreetThing } from "../maps/scenery";
import { soften } from "./buildingStyle";
import { carReach } from "./carModel";
import type { Crash } from "./crashes";
import { MeshBuilder, type V3 } from "./meshBuilder";

const FALL_SECONDS = 0.4;
/** A piece is thrown this far for each metre a second, and at most so far. */
const THROW_SECONDS = 0.07;
const MAX_THROW_M = 2.2;
/** How high a fallen piece lies: above the pavement, low enough for a car to drive over. */
const LYING_M = 0.22;
const CELL_M = 8;
/** The longest piece and the longest car together reach less than this from their middles. */
const REACH_M = 6;

const USUAL: Record<StreetThing["kind"], string> = { fence: "#3b4146", boards: "#8d6b48", wall: "#a59d8f", hedge: "#3f6b34", bench: "#7a5a3c", stop: "#5d666e", shelter: "#59636b" };
const SIGN = "#2468b0";
const GLASS = "#a9c0c8";
/** How high the ones stand that the map gives no height. */
const HIGH_M = { bench: 0.86, stop: 2.7, shelter: 2.4 } as const;
const longOf = (thing: StreetThing): number => ("long" in thing ? thing.long : thing.kind === "shelter" ? SHELTER_LONG_M : thing.kind === "bench" ? BENCH_LONG_M : 0.4);

/** Draw one piece. `u` runs along it, `v` is out of its front, both from its middle. */
function addThing(thing: StreetThing, index: number, out: MeshBuilder): void {
  const [cos, sin] = [Math.cos(thing.turn), Math.sin(thing.turn)];
  const at = (u: number, y: number, v: number): V3 => [thing.x + cos * u + sin * v, y, thing.z - sin * u + cos * v];
  const way = (u: number, y: number, v: number): V3 => [cos * u + sin * v, y, -sin * u + cos * v];
  const box = (u0: number, u1: number, y0: number, y1: number, v0: number, v1: number): void => {
    out.face([at(u0, y0, v1), at(u1, y0, v1), at(u1, y1, v1), at(u0, y1, v1)], way(0, 0, 1));
    out.face([at(u0, y0, v0), at(u1, y0, v0), at(u1, y1, v0), at(u0, y1, v0)], way(0, 0, -1));
    out.face([at(u1, y0, v0), at(u1, y0, v1), at(u1, y1, v1), at(u1, y1, v0)], way(1, 0, 0));
    out.face([at(u0, y0, v0), at(u0, y0, v1), at(u0, y1, v1), at(u0, y1, v0)], way(-1, 0, 0));
    out.face([at(u0, y1, v0), at(u1, y1, v0), at(u1, y1, v1), at(u0, y1, v1)], [0, 1, 0]);
  };
  /** One flat face that is seen from both sides. */
  const strip = (u0: number, u1: number, y0: number, y1: number, v = 0): void => out.face([at(u0, y0, v), at(u1, y0, v), at(u1, y1, v), at(u0, y1, v)], way(0, 0, 1));
  const base = soften(("colour" in thing && thing.colour) || USUAL[thing.kind]);
  const shade = (by: number): void => out.paint(base.clone().multiplyScalar(by));
  shade(1);
  if ("long" in thing) {
    const { kind, long, height } = thing;
    const half = long / 2;
    // Each piece of a hedge or a wall differs a little, so a long one does not look like one slab.
    const vary = ((index * 37) % 11) / 11;
    if (kind === "wall") {
      shade(0.92 + vary * 0.12);
      box(-half, half, 0, height - 0.09, -0.16, 0.16);
      shade(1.12);
      box(-half, half, height - 0.09, height, -0.21, 0.21);
    } else if (kind === "hedge") {
      shade(0.85 + vary * 0.3);
      box(-half, half, 0, height * (0.93 + vary * 0.1), -0.38, 0.38);
    } else {
      box(-half - 0.04, -half + 0.04, 0, height + 0.05, -0.04, 0.04);
      const bars = Math.max(1, Math.round(long / (kind === "fence" ? 0.3 : 0.42)));
      const step = long / bars;
      const wide = kind === "fence" ? 0.04 : step * 0.9;
      for (let i = 0; i < bars; i += 1) {
        if (kind === "boards") shade(0.88 + (((index + i) * 53) % 7) / 28);
        const u = -half + step * (i + 0.5);
        strip(u - wide / 2, u + wide / 2, 0.06, height - (kind === "fence" ? 0.03 : 0));
      }
      if (kind === "fence") for (const y of [0.14, height - 0.12]) strip(-half, half, y - 0.03, y + 0.03);
    }
  } else if (thing.kind === "bench") {
    box(-0.8, 0.8, 0.4, 0.48, -0.22, 0.24);
    box(-0.8, 0.8, 0.56, 0.86, -0.28, -0.22);
    out.paint(soften("#4a4f54"));
    for (const u of [-0.6, 0.6]) box(u - 0.04, u + 0.04, 0, 0.8, -0.24, 0.18);
  } else if (thing.kind === "stop") {
    box(-0.04, 0.04, 0, 2.6, -0.04, 0.04);
    out.paint(soften(SIGN));
    box(-0.3, 0.3, 2.05, 2.7, -0.05, 0.05);
    out.paint(new Color("#eef1f2"));
    for (const v of [-0.06, 0.06]) strip(-0.2, 0.2, 2.42, 2.54, v);
  } else {
    const [u, v] = [SHELTER_LONG_M / 2, DEEP_M.shelter / 2];
    box(-u, u, 2.3, 2.4, -v, v);
    for (const side of [-u + 0.05, u - 0.05]) for (const end of [-v + 0.05, v - 0.05]) box(side - 0.05, side + 0.05, 0, 2.3, end - 0.05, end + 0.05);
    box(-u + 0.4, u - 0.4, 0.42, 0.5, -v + 0.12, -v + 0.5);
    out.paint(soften(GLASS));
    strip(-u + 0.1, u - 0.1, 0.25, 2.1, -v + 0.05);
  }
}

type Car = Pick<CombatVehicleState, "kind" | "role" | "x" | "z" | "heading" | "speed" | "airborne"> & Partial<Pick<CombatVehicleState, "playerId">>;
/** A piece on its way down, or lying there. `x` and `z` say which way it fell, `far` how far it was thrown. */
interface Fall { x: number; z: number; far: number; seconds: number }

export interface StreetThings {
  /** Null for a place without any. */
  geometry: BufferGeometry | null;
  /** Let what the cars touch fall, and move what is falling. Returns how many pieces were hit, and adds each to `crashes`. */
  update(cars: readonly Car[], seconds: number, calm?: boolean, crashes?: Crash[]): number;
  /** Everything stands again, for a new match. */
  stand(): void;
  /** What lies on the ground here also lies there: `there` is the next square of a drive, `shift` away. */
  carryTo(there: StreetThings, shift: { x: number; z: number }): void;
  /** Lay down the piece that stands at a point, if there is one. */
  lay(kind: StreetThing["kind"], x: number, z: number, fall: Fall): void;
  dispose(): void;
}

export function createStreetThings(things: readonly StreetThing[]): StreetThings {
  const builder = new MeshBuilder();
  const starts = things.map((thing, i) => { const start = builder.size; addThing(thing, i, builder); return start; });
  const geometry = builder.empty ? null : builder.toGeometry();
  const position = geometry?.getAttribute("position") as BufferAttribute | undefined;
  const normal = geometry?.getAttribute("normal") as BufferAttribute | undefined;
  const still = position && normal ? { position: position.array.slice(), normal: normal.array.slice() } : null;
  const falls = new Map<number, Fall>();
  const falling = new Set<number>();

  const cells = new Map<number, number[]>();
  const keyOf = (i: number, k: number): number => i * 65536 + k;
  things.forEach((thing, i) => { const key = keyOf(Math.floor(thing.x / CELL_M), Math.floor(thing.z / CELL_M)); const cell = cells.get(key); if (cell) cell.push(i); else cells.set(key, [i]); });
  const nearby = function* (x: number, z: number, reach: number): Generator<number> {
    for (let i = Math.floor((x - reach) / CELL_M); i <= Math.floor((x + reach) / CELL_M); i += 1) {
      for (let k = Math.floor((z - reach) / CELL_M); k <= Math.floor((z + reach) / CELL_M); k += 1) yield* cells.get(keyOf(i, k)) ?? [];
    }
  };

  /** Write a piece's corners as far down as it is. */
  const pose = (i: number): void => {
    if (!position || !normal || !still) return;
    const [from, to] = [starts[i]! * 3, (starts[i + 1] ?? position.count) * 3];
    const { x, z } = things[i]!;
    const fall = falls.get(i);
    const done = fall ? Math.min(1, fall.seconds / FALL_SECONDS) : 0;
    // It tips slowly and then faster, as things fall.
    const angle = (done * done * Math.PI) / 2;
    const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
    const slide = fall ? fall.far * done * (2 - done) : 0;
    let behind = 0;
    if (fall) for (let n = from; n < to; n += 3) behind = Math.max(behind, -((still.position[n]! - x) * fall.x + (still.position[n + 2]! - z) * fall.z));
    const lift = (LYING_M - behind) * sin;
    for (const [target, source, ox, oz, moved] of [[position, still.position, x, z, 1], [normal, still.normal, 0, 0, 0]] as const) {
      for (let n = from; n < to; n += 3) {
        const [dx, y, dz] = [source[n]! - ox, source[n + 1]!, source[n + 2]! - oz];
        const along = fall ? dx * fall.x + dz * fall.z : 0;
        // Turned about a level line across the way it falls.
        const further = fall ? along * cos + y * sin - along + slide * moved : 0;
        target.array[n] = ox + dx + further * (fall?.x ?? 0);
        target.array[n + 1] = fall ? y * cos - along * sin + lift * moved : y;
        target.array[n + 2] = oz + dz + further * (fall?.z ?? 0);
      }
      target.addUpdateRange(from, to - from);
      target.needsUpdate = true;
    }
  };

  /** Whether a car touches a piece: its bumper, not only its middle. */
  const hit = (thing: StreetThing, car: Car): boolean => {
    const [sin, cos] = [Math.sin(car.heading), Math.cos(car.heading)];
    const half = longOf(thing) / 2;
    const [ux, uz] = [Math.cos(thing.turn) * half, -Math.sin(thing.turn) * half];
    const [dx, dz] = [thing.x - car.x, thing.z - car.z];
    const { ahead, behind, side } = carReach(car.kind, car.role === "rammer");
    const thick = DEEP_M[thing.kind] / 2;
    // Clip the piece's middle line against the car's sides, in the car's own frame.
    let [near, far] = [-1, 1];
    for (const [middle, reach, least, most] of [[dx * sin + dz * cos, ux * sin + uz * cos, -behind - thick, ahead + thick], [dx * cos - dz * sin, ux * cos - uz * sin, -side - thick, side + thick]] as const) {
      if (Math.abs(reach) < 1e-9) { if (middle < least || middle > most) return false; continue; }
      const [p, q] = [(least - middle) / reach, (most - middle) / reach];
      near = Math.max(near, Math.min(p, q));
      far = Math.min(far, Math.max(p, q));
    }
    return near <= far;
  };

  return {
    geometry,
    update(cars, seconds, calm = false, crashes) {
      let hits = 0;
      for (const car of cars) {
        if (car.airborne > 0) continue;
        for (const i of nearby(car.x, car.z, REACH_M)) {
          const thing = things[i]!;
          if (falls.has(i) || !hit(thing, car)) continue;
          // The way the car goes; a long piece can only fall over its front or its back.
          const back = car.speed < 0 ? -1 : 1;
          let [x, z] = [Math.sin(car.heading) * back, Math.cos(car.heading) * back];
          if (thing.kind !== "stop") {
            const [fx, fz] = [Math.sin(thing.turn), Math.cos(thing.turn)];
            const side = x * fx + z * fz >= 0 ? 1 : -1;
            [x, z] = [fx * side, fz * side];
          }
          falls.set(i, { x, z, far: Math.min(MAX_THROW_M, Math.abs(car.speed) * THROW_SECONDS), seconds: calm ? FALL_SECONDS : 0 });
          falling.add(i);
          hits += 1;
          crashes?.push({ kind: thing.kind, x: thing.x, z: thing.z, turn: thing.turn, long: longOf(thing), height: "height" in thing ? thing.height : HIGH_M[thing.kind], fallX: x, fallZ: z, carX: car.x, carZ: car.z, goX: Math.sin(car.heading) * back, goZ: Math.cos(car.heading) * back, speed: Math.abs(car.speed), playerId: car.playerId });
        }
      }
      for (const i of falling) {
        const fall = falls.get(i)!;
        fall.seconds += seconds;
        pose(i);
        if (fall.seconds >= FALL_SECONDS) falling.delete(i);
      }
      return hits;
    },
    stand() {
      const down = [...falls.keys()];
      falls.clear();
      falling.clear();
      down.forEach(pose);
    },
    carryTo(there, shift) {
      for (const [i, fall] of falls) there.lay(things[i]!.kind, things[i]!.x + shift.x, things[i]!.z + shift.z, fall);
    },
    lay(kind, x, z, fall) {
      for (const i of nearby(x, z, 0.5)) {
        const thing = things[i]!;
        if (thing.kind !== kind || falls.has(i) || Math.hypot(thing.x - x, thing.z - z) > 0.3) continue;
        falls.set(i, { ...fall });
        if (fall.seconds < FALL_SECONDS) falling.add(i);
        pose(i);
      }
    },
    dispose() { geometry?.dispose(); },
  };
}
