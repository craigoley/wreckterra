import type { CombatVehicleState } from "../sim/contracts";

/** How hard the camera jolts when the player's car comes down from a jump (a bump is up to 0.5, a wreck 0.9). */
export const LANDING_SHAKE = 0.3;
/** How many puffs of dust a landing kicks up round the car. */
export const LANDING_PUFFS = 10;
/** How far from the car's centre a puff starts, in metres. */
const DUST_RING_M = 1.3;

/**
 * A car has landed on the one frame its airtime runs out: it was in the air on the frame before, it is alive, and it
 * is on the ground now. A car not seen before (`undefined`) never lands. Read from snapshots alone, so the sound and
 * the picture agree and the simulation needs no event for it.
 */
export function hasLanded(wasAirborne: number | undefined, car: Pick<CombatVehicleState, "alive" | "airborne">): boolean {
  return wasAirborne !== undefined && wasAirborne > 0 && car.alive && car.airborne === 0;
}

/**
 * A car that touched down and took off again between two frames. A slow frame runs several ticks (up to
 * MAX_STEPS_PER_ADVANCE), so a touchdown on a ramp's last tick and the relaunch on the next can fall inside one frame and
 * the snapshots never show airtime 0. Airtime only counts down except at a launch, so airtime that went UP while the car
 * was in the air means it landed in between.
 */
export function hasRelaunched(wasAirborne: number | undefined, car: Pick<CombatVehicleState, "alive" | "airborne">): boolean {
  return wasAirborne !== undefined && wasAirborne > 0 && car.alive && car.airborne > wasAirborne;
}

/** The camera jolt for a landing: the player's own car only, and none when the player asked for less motion. */
export function landingShake(car: Pick<CombatVehicleState, "playerId">, playerId: string, calm: boolean): number {
  return car.playerId === playerId && !calm ? LANDING_SHAKE : 0;
}

/** Where the dust of a landing starts and how it moves: a ring round the car, every puff moving outward at 3 to 4 m/s. Pure, no random draw. */
export function landingDust(car: Pick<CombatVehicleState, "x" | "z" | "heading">): { x: number; z: number; vx: number; vz: number }[] {
  return Array.from({ length: LANDING_PUFFS }, (_, i) => {
    const angle = car.heading + (i / LANDING_PUFFS) * Math.PI * 2;
    const dx = Math.sin(angle);
    const dz = Math.cos(angle);
    const speed = 3 + (i % 2) * 1;
    return { x: car.x + dx * DUST_RING_M, z: car.z + dz * DUST_RING_M, vx: dx * speed, vz: dz * speed };
  });
}
