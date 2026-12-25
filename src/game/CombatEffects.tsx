import { useFrame, useThree } from "@react-three/fiber";
import { useEffect, useMemo, type MutableRefObject } from "react";
import { BoxGeometry, DynamicDrawUsage, InstancedMesh, MeshLambertMaterial, Object3D } from "three";
import { PLAYER_ID } from "../sim/combat";
import { TICK_RATE, type CombatSnapshot, type CombatVehicleState, type SimEvent } from "../sim/contracts";
import type { EventBus } from "../sim/world";
import { hasLanded, hasRelaunched, landingDust, landingShake } from "./landing";
import { createParticles, type ParticleLayer } from "./particles";
import { cloudInTheWay } from "./sightline";
import { createStreetMarks, type StreetMarks } from "./streetMarks";

/** A visual the renderer should show for one simulation event. Pure data, so it can be tested without WebGL. */
export interface Effect {
  kind: "muzzle" | "tracer" | "sparks" | "explosion";
  tick: number;
  x: number;
  z: number;
  toX?: number;
  toZ?: number;
  /** A wreck going up rather than a missile burst. */
  big?: boolean;
  /** A blast that struck the player's own car. */
  own?: boolean;
}

/** A car-to-car impact at least this hard throws sparks where the cars met. */
export const BUMP_SPARK_SPEED = 8;

/** Turn simulation events into effects: muzzle flash and tracer per shot, sparks per gun hit, a fireball per missile hit and wreck. */
export function effectsFromEvents(events: readonly SimEvent[]): Effect[] {
  const out: Effect[] = [];
  for (const e of events) {
    if (e.kind === "shot") {
      out.push({ kind: "muzzle", tick: e.tick, x: e.x, z: e.z });
      out.push({ kind: "tracer", tick: e.tick, x: e.x, z: e.z, toX: e.toX, toZ: e.toZ });
    } else if (e.kind === "hit") {
      if (e.weapon === "missile" || e.weapon === "mine") out.push({ kind: "explosion", tick: e.tick, x: e.x, z: e.z, ...(e.targetId === PLAYER_ID ? { own: true } : {}) });
      else out.push({ kind: "sparks", tick: e.tick, x: e.x, z: e.z });
    } else if (e.kind === "wrecked") {
      out.push({ kind: "explosion", tick: e.tick, x: e.x, z: e.z, big: true });
    } else if (e.kind === "impact" && e.otherId !== undefined && e.x !== undefined && e.z !== undefined && e.speed >= BUMP_SPARK_SPEED && e.playerId < e.otherId) {
      // One burst per bump: the pair is two events, and only the first of the two draws.
      out.push({ kind: "sparks", tick: e.tick, x: e.x, z: e.z });
    }
  }
  return out;
}

/** How hard the camera should jolt for the events that happened to the player: hits, impacts and the wreck. */
export function shakeFromEvents(events: readonly SimEvent[], playerId: string = PLAYER_ID): number {
  let shake = 0;
  for (const e of events) {
    if (e.kind === "hit" && e.targetId === playerId) shake = Math.max(shake, e.weapon === "gun" ? 0.12 : 0.5);
    else if (e.kind === "impact" && e.playerId === playerId) shake = Math.max(shake, Math.min(0.5, e.speed / 40));
    else if (e.kind === "wrecked" && e.playerId === playerId) shake = Math.max(shake, 0.9);
  }
  return shake;
}

/* ---------------------------------------------------------------- the effects */

/** The player asked the device for less motion: no flashes of light and no camera jolt. */
export const wantsCalm = (): boolean =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const WRECK_BURN_SECONDS = 40;
const DEBRIS_COUNT = 60;
/** The player's car jumping this far between frames is a new match or a new square, never driving. */
const JUMP_M = 40;
/** Moving this far off the way the car points, in radians, leaves rubber on the road. */
const SKID_ANGLE = 0.16;
const SKID_SPEED = 7;
const SKID_LENGTH_M = 1;
/** How much a piece of torn metal shrinks when it is right in front of the player's car. */
const DEBRIS_THIN = 0.85;
/** How far ahead of a car its missile is after its first step. */
const POINT_BLANK_M = 2.6;

/** Visual-only randomness: a small LCG, never the simulation's generator, so effects cannot change a match. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

interface Chunk { life: number; x: number; y: number; z: number; vx: number; vy: number; vz: number; turn: number; spin: number; size: number }
interface Spot { x: number; z: number; heading: number }
/** Where a car was at the last tick that was drawn, and where its newest length of rubber begins. */
interface Trail extends Spot { rubber: Spot | null; tick: number; airborne: number }

interface Fx {
  smoke: ParticleLayer;
  fire: ParticleLayer;
  marks: StreetMarks;
  /** Torn metal, drawn as one instanced mesh. */
  debris: InstancedMesh;
  chunks: Chunk[];
  nextChunk: number;
  rand: () => number;
  calm: boolean;
  shake: number;
  beat: number;
  missiles: Map<number, { x: number; z: number }>;
  trails: Map<string, Trail>;
  lastTick: number;
  dispose(): void;
}

function createFx(): Fx {
  const smoke = createParticles(300, "smoke");
  const fire = createParticles(420, "fire");
  const marks = createStreetMarks(360);
  const metal = new MeshLambertMaterial({ color: "#2b2d30" });
  const debris = new InstancedMesh(new BoxGeometry(1, 0.35, 1.5), metal, DEBRIS_COUNT);
  debris.instanceMatrix.setUsage(DynamicDrawUsage);
  debris.frustumCulled = false;
  debris.count = 0;
  return {
    smoke, fire, marks, debris,
    chunks: Array.from({ length: DEBRIS_COUNT }, () => ({ life: 0, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, turn: 0, spin: 0, size: 0 })),
    nextChunk: 0,
    rand: lcg(20261124),
    calm: wantsCalm(),
    shake: 0,
    beat: 0,
    missiles: new Map(),
    trails: new Map(),
    lastTick: 0,
    dispose() { smoke.dispose(); fire.dispose(); marks.dispose(); debris.geometry.dispose(); metal.dispose(); debris.dispose(); },
  };
}

function wipe(fx: Fx): void {
  fx.smoke.clear();
  fx.fire.clear();
  fx.marks.clear();
  for (const chunk of fx.chunks) chunk.life = 0;
  fx.missiles.clear();
  fx.trails.clear();
  fx.shake = 0;
}

const between = (fx: Fx, low: number, high: number): number => low + fx.rand() * (high - low);

/** Hot metal thrown off a hit, drawn as streaks along its flight. */
function sparks(fx: Fx, x: number, y: number, z: number, count: number, speed: number): void {
  for (let i = 0; i < count; i += 1) {
    const a = fx.rand() * Math.PI * 2;
    const s = speed * between(fx, 0.4, 1.2);
    fx.fire.spawn({ life: between(fx, 0.2, 0.5), x, y, z, vx: Math.cos(a) * s, vy: between(fx, 1.5, speed * 0.7), vz: Math.sin(a) * s, size: between(fx, 0.05, 0.1), stretch: 0.045, gravity: 20, r: 3, g: 1.9, b: 0.7 });
  }
}

/**
 * A blast: a flash, a ball of fire that rolls up into black smoke, sparks, torn metal and a scorched street. When it
 * struck the player's own car (`own`) the flash and its glow stay whole in front of the car: they are over in half a second.
 */
function explode(fx: Fx, x: number, z: number, big: boolean, own = false): void {
  const scale = big ? 1.5 : 1;
  if (!fx.calm) fx.fire.spawn({ life: 0.13, x, y: 1.4, z, size: 6.5 * scale, r: 3.2, g: 2.3, b: 1.3, soft: true, own });
  fx.fire.spawn({ life: 0.45, x, y: 1.2, z, size: 5 * scale, grow: 5, r: 1.1, g: 0.42, b: 0.1, a: 0.6, soft: true, own });
  for (let i = 0; i < 16 * scale; i += 1) {
    const a = fx.rand() * Math.PI * 2;
    const s = between(fx, 1, 6) * scale;
    fx.fire.spawn({ life: between(fx, 0.35, 0.85), x: x + Math.cos(a) * 0.5, y: between(fx, 0.6, 1.8), z: z + Math.sin(a) * 0.5, vx: Math.cos(a) * s, vy: between(fx, 1, 5.5) * scale, vz: Math.sin(a) * s, drag: 2.6, size: between(fx, 1, 1.9) * scale, grow: 1.1, r: 2.1, g: between(fx, 0.75, 1.15), b: 0.22, cool: true });
  }
  for (let i = 0; i < 13 * scale; i += 1) {
    const a = fx.rand() * Math.PI * 2;
    const s = between(fx, 0.8, 4.5);
    const grey = between(fx, 0.05, 0.13);
    fx.smoke.spawn({ life: between(fx, 1.3, 2.9), delay: 0.12, x, y: between(fx, 1, 2.4), z, vx: Math.cos(a) * s, vy: between(fx, 2, 5), vz: Math.sin(a) * s, drag: 1.3, size: between(fx, 1.1, 2) * scale, grow: 1.5 * scale, r: grey, g: grey, b: grey * 1.06, a: 0.78 });
  }
  sparks(fx, x, 1.2, z, big ? 26 : 14, big ? 15 : 11);
  for (let i = 0; i < (big ? 16 : 5); i += 1) {
    const chunk = fx.chunks[fx.nextChunk++ % fx.chunks.length]!;
    const a = fx.rand() * Math.PI * 2;
    const s = between(fx, 2, 9);
    Object.assign(chunk, { life: between(fx, 2, 4), x, y: 1.2, z, vx: Math.cos(a) * s, vy: between(fx, 4, 10), vz: Math.sin(a) * s, turn: a, spin: between(fx, -12, 12), size: between(fx, 0.12, big ? 0.5 : 0.28) });
  }
  fx.marks.scorch(x, z, (big ? 5.2 : 3.6) * between(fx, 0.85, 1.1), between(fx, 0, Math.PI * 2));
}

function emit(fx: Fx, effect: Effect): void {
  if (effect.kind === "muzzle") {
    if (!fx.calm) fx.fire.spawn({ life: 0.05, x: effect.x, y: 1.95, z: effect.z, size: between(fx, 0.55, 0.95), r: 3, g: 2.1, b: 0.9, soft: true });
  } else if (effect.kind === "tracer") {
    const toX = effect.toX ?? effect.x;
    const toZ = effect.toZ ?? effect.z;
    fx.fire.streak({ life: 0.07, x: effect.x, y: 1.95, z: effect.z, toX, toY: 1.2, toZ, size: 0.075, r: 2.6, g: 2, b: 0.9 });
    // Where the shot lands: dust off a wall, or metal off a car (the hit adds its own sparks).
    fx.smoke.spawn({ life: 0.45, x: toX, y: 1.2, z: toZ, vy: 1.2, size: 0.25, grow: 1.4, r: 0.26, g: 0.23, b: 0.2, a: 0.32 });
  } else if (effect.kind === "sparks") sparks(fx, effect.x, 1.2, effect.z, 9, 9);
  else explode(fx, effect.x, effect.z, effect.big === true, effect.own === true);
}

const rearWheel = (car: Spot, side: number): [number, number] => {
  const s = Math.sin(car.heading);
  const c = Math.cos(car.heading);
  return [car.x - s * 1.45 + c * side, car.z - c * 1.45 - s * side];
};

/** What a car gives off as it goes: smoke when it is hurt, fire when it is wrecked, a boost flame, tyre smoke and rubber in a slide. */
function carEffects(fx: Fx, car: CombatVehicleState, tick: number, onBeat: boolean): void {
  const fx0 = Math.sin(car.heading);
  const fz0 = Math.cos(car.heading);
  const own = car.playerId === PLAYER_ID;
  const was = fx.trails.get(car.playerId);
  // A fast screen draws the same tick more than once. A car that has had no time to move has not stopped sliding.
  const dt = was ? (tick - was.tick) / TICK_RATE : 0;
  if (car.alive) {
    const health = car.health / car.maxHealth;
    if (health < 0.45 && onBeat) {
      const grey = health < 0.25 ? 0.05 : 0.13;
      fx.smoke.spawn({ life: between(fx, 0.8, 1.3), x: car.x + fx0 * 1.4, y: 1.3, z: car.z + fz0 * 1.4, vx: between(fx, -0.4, 0.4), vy: 2.4, vz: between(fx, -0.4, 0.4), size: 0.35 + (0.45 - health) * 1.2, grow: 1.1, r: grey, g: grey, b: grey, a: 0.6, own });
      if (health < 0.25) fx.fire.spawn({ life: 0.35, x: car.x + fx0 * 1.3, y: 1.15, z: car.z + fz0 * 1.3, vy: 1.9, size: 0.55, grow: -0.5, r: 1.9, g: 0.8, b: 0.2, cool: true, own });
    }
    if (car.boost > 0 && (!was || dt > 0)) {
      for (const side of [-0.5, 0.5]) fx.fire.spawn({ life: 0.16, x: car.x - fx0 * 2.4 + fz0 * side, y: 0.6, z: car.z - fz0 * 2.4 - fx0 * side, vx: -fx0 * 9, vz: -fz0 * 9, size: 0.3, grow: -1, stretch: 0.13, r: 0.7, g: 1.4, b: 2.6 });
    }
    if (was && dt <= 0) return;
    // The frame a jump's airtime runs out: dust kicks up round the wheels, and the player's camera jolts (dust shows with less motion too).
    // (A touchdown and the next launch inside one frame count too: airtime went up while the car was in the air.)
    if (hasLanded(was?.airborne, car) || hasRelaunched(was?.airborne, car)) {
      for (const puff of landingDust(car)) {
        fx.smoke.spawn({ life: between(fx, 0.6, 0.9), x: puff.x, y: 0.3, z: puff.z, vx: puff.vx, vy: between(fx, 0.5, 1), vz: puff.vz, drag: 2, size: between(fx, 0.5, 0.8), grow: 1.8, r: 0.3, g: 0.29, b: 0.28, a: 0.5, own });
      }
      fx.shake = Math.max(fx.shake, landingShake(car, PLAYER_ID, fx.calm));
    }
    let rubber = was?.rubber ?? null;
    if (was) {
      const here: Spot = { x: car.x, z: car.z, heading: car.heading };
      const dx = car.x - was.x;
      const dz = car.z - was.z;
      const moved = Math.hypot(dx, dz);
      const slip = moved > 1e-6 ? Math.acos(Math.min(1, Math.abs(dx * fx0 + dz * fz0) / moved)) : 0;
      if (car.airborne > 0 || moved / dt < SKID_SPEED || slip < SKID_ANGLE) rubber = null;
      else {
        rubber ??= here;
        if (Math.hypot(car.x - rubber.x, car.z - rubber.z) > SKID_LENGTH_M) {
          for (const side of [-1, 1]) {
            const [x0, z0] = rearWheel(rubber, side);
            const [x1, z1] = rearWheel(here, side);
            fx.marks.skid(x0, z0, x1, z1);
            fx.smoke.spawn({ life: 0.8, x: x1, y: 0.35, z: z1, vx: between(fx, -0.8, 0.8), vy: 0.9, vz: between(fx, -0.8, 0.8), size: 0.45, grow: 1.5, r: 0.3, g: 0.29, b: 0.28, a: 0.2, own });
          }
          rubber = here;
        }
      }
    }
    fx.trails.set(car.playerId, { x: car.x, z: car.z, heading: car.heading, rubber, tick, airborne: car.airborne });
    return;
  }
  if (car.wreckedTick === null || !onBeat) return;
  const age = (tick - car.wreckedTick) / TICK_RATE;
  if (age < WRECK_BURN_SECONDS) {
    for (let i = 0; i < 2; i += 1) fx.fire.spawn({ life: between(fx, 0.35, 0.65), x: car.x + between(fx, -0.8, 0.8), y: 0.8, z: car.z + between(fx, -1.2, 1.2), vy: between(fx, 2, 3.6), size: between(fx, 0.7, 1.15), grow: -0.6, r: 1.9, g: between(fx, 0.7, 1), b: 0.18, cool: true });
    fx.smoke.spawn({ life: 2.3, x: car.x, y: 2, z: car.z, vx: between(fx, 0.1, 0.8), vy: 2.8, vz: between(fx, -0.4, 0.4), size: 0.9, grow: 1.3, r: 0.07, g: 0.07, b: 0.075, a: 0.6 });
  } else if (fx.rand() < 0.3) {
    fx.smoke.spawn({ life: 1.6, x: car.x, y: 1.2, z: car.z, vy: 1.6, size: 0.6, grow: 1, r: 0.25, g: 0.25, b: 0.27, a: 0.4 });
  }
}

/**
 * Muzzle flashes, tracers, sparks, explosions, smoke, burning wrecks, torn metal, skid marks and scorched
 * streets. All of it is four draw calls, so a firefight stays cheap on a phone. The camera jolts when the player is hit. It must not
 * use a positive useFrame priority: that would take over rendering from R3F. It reads the newest snapshot each
 * frame and drains `bus` for events.
 */
export function CombatEffects({ live, bus }: { live: MutableRefObject<CombatSnapshot>; bus: MutableRefObject<EventBus> }) {
  const camera = useThree((s) => s.camera);
  const fx = useMemo(createFx, []);
  const dummy = useMemo(() => new Object3D(), []);
  useEffect(() => () => fx.dispose(), [fx]);

  useFrame((_, delta) => {
    const dt = Math.min(delta, 0.1);
    const snapshot = live.current;
    const me = snapshot.vehicles[0];
    const before = me && fx.trails.get(me.playerId);
    // A restart rewinds the clock and a World Drive moves the world: drop what was burning.
    if (snapshot.tick < fx.lastTick || (me && before && Math.hypot(me.x - before.x, me.z - before.z) > JUMP_M)) wipe(fx);
    const ticked = snapshot.tick > fx.lastTick;
    fx.lastTick = snapshot.tick;

    const events = bus.current.events.splice(0);
    const placed: { x: number; z: number }[] = [];
    for (const effect of effectsFromEvents(events)) {
      emit(fx, effect);
      if (effect.kind === "explosion") placed.push(effect);
    }
    if (!fx.calm) fx.shake = Math.max(fx.shake, shakeFromEvents(events));

    // A missile fired into a wall right in front of the car is gone before it can be drawn: burst at the car's nose.
    for (const event of events) {
      if (event.kind !== "missile-launched" || snapshot.missiles.some((m) => m.ownerId === event.playerId && !fx.missiles.has(m.id))) continue;
      const shooter = snapshot.vehicles.find((car) => car.playerId === event.playerId);
      if (!shooter) continue;
      const x = shooter.x + Math.sin(shooter.heading) * POINT_BLANK_M;
      const z = shooter.z + Math.cos(shooter.heading) * POINT_BLANK_M;
      if (!placed.some((p) => Math.hypot(p.x - x, p.z - z) < 7)) explode(fx, x, z, false);
    }

    // Missile trails, and a burst where a missile ended that no hit already announced.
    const flying = new Set<number>();
    for (const m of snapshot.missiles) {
      flying.add(m.id);
      fx.missiles.set(m.id, { x: m.x, z: m.z });
      if (!ticked) continue;
      const bx = m.x - Math.sin(m.heading) * 0.9;
      const bz = m.z - Math.cos(m.heading) * 0.9;
      fx.smoke.spawn({ life: 0.9, x: bx, y: 1.3, z: bz, vy: 0.4, size: 0.32, grow: 1.4, r: 0.38, g: 0.37, b: 0.36, a: 0.45 });
      fx.fire.spawn({ life: 0.1, x: bx, y: 1.3, z: bz, size: 0.6, grow: -2, r: 2.8, g: 1.5, b: 0.5, soft: true });
    }
    for (const [id, at] of fx.missiles) {
      if (flying.has(id)) continue;
      fx.missiles.delete(id);
      if (snapshot.match.status === "running" && !placed.some((p) => Math.hypot(p.x - at.x, p.z - at.z) < 7)) explode(fx, at.x, at.z, false);
    }
    fx.beat += dt;
    const onBeat = fx.beat >= 0.05;
    if (onBeat) fx.beat %= 0.05;
    for (const car of snapshot.vehicles) carEffects(fx, car, snapshot.tick, onBeat);

    // What stands in front of the player's car gives way. Once that car is a wreck there is nothing left to drive.
    const seen = me?.alive ? me : undefined;
    fx.smoke.update(dt, camera.position, seen);
    fx.fire.update(dt, camera.position, seen);
    fx.marks.update();

    let count = 0;
    for (const chunk of fx.chunks) {
      if (chunk.life <= 0) continue;
      chunk.life -= dt;
      chunk.vy -= 22 * dt;
      chunk.x += chunk.vx * dt; chunk.y += chunk.vy * dt; chunk.z += chunk.vz * dt;
      if (chunk.y < 0.12) { chunk.y = 0.12; chunk.vy = Math.abs(chunk.vy) > 2 ? -chunk.vy * 0.35 : 0; chunk.vx *= 0.6; chunk.vz *= 0.6; chunk.spin *= 0.5; }
      chunk.turn += chunk.spin * dt;
      dummy.position.set(chunk.x, chunk.y, chunk.z);
      dummy.rotation.set(chunk.turn, chunk.turn * 0.7, 0);
      const hides = seen ? cloudInTheWay(camera.position, seen, chunk) : 0;
      dummy.scale.setScalar(chunk.size * Math.min(1, Math.max(0, chunk.life) * 2) * (1 - DEBRIS_THIN * hides));
      dummy.updateMatrix();
      fx.debris.setMatrixAt(count++, dummy.matrix);
    }
    fx.debris.count = count;
    if (count > 0) fx.debris.instanceMatrix.needsUpdate = true;

    // Camera jolt: a decaying random offset applied after the chase camera has placed the view.
    if (fx.shake > 0.005) {
      camera.position.x += (fx.rand() - 0.5) * fx.shake;
      camera.position.y += (fx.rand() - 0.5) * fx.shake * 0.7;
      camera.position.z += (fx.rand() - 0.5) * fx.shake;
      fx.shake *= Math.exp(-9 * dt);
    } else fx.shake = 0;
  });

  return (
    <>
      <primitive object={fx.marks.mesh} dispose={null} />
      <primitive object={fx.debris} dispose={null} />
      <primitive object={fx.smoke.mesh} dispose={null} />
      <primitive object={fx.fire.mesh} dispose={null} />
    </>
  );
}
