import type { CombatSnapshot } from "../sim/contracts";
import { carName } from "./fight";

export interface IncomingMissile {
  id: CombatSnapshot["missiles"][number]["id"];
  ownerId: string;
  /** Whole degrees clockwise from straight ahead of the player's car. */
  angle: number;
  /** Straight-line distance from the car. */
  metres: number;
}

/** Every missile flying at the player's car that someone else fired, nearest first. Empty with no living car. Reads only. */
export function incomingMissiles(snapshot: CombatSnapshot, playerId: string): IncomingMissile[] {
  const me = snapshot.vehicles.find((car) => car.playerId === playerId);
  if (!me?.alive) return [];
  return snapshot.missiles
    .filter((missile) => missile.targetId === playerId && missile.ownerId !== playerId)
    .map((missile) => {
      const dx = missile.x - me.x;
      const dz = missile.z - me.z;
      // The same projection hurtMarks uses: ahead along the heading, right across it.
      const ahead = dx * Math.sin(me.heading) + dz * Math.cos(me.heading);
      const right = dz * Math.sin(me.heading) - dx * Math.cos(me.heading);
      const degrees = Math.round((Math.atan2(right, ahead) * 180) / Math.PI);
      // Straight behind is 180 whichever side a signed zero falls on; "+ 0" turns -0 into 0.
      return { id: missile.id, ownerId: missile.ownerId, angle: degrees === -180 ? 180 : degrees + 0, metres: Math.hypot(dx, dz) };
    })
    .sort((a, b) => a.metres - b.metres);
}

export interface LockedOn {
  id: string;
  /** What the screen calls the car, the same words the wreck line uses. */
  name: string;
  /** Whole degrees clockwise from straight ahead of the player's car. */
  angle: number;
  metres: number;
}

/** Every bot that can fire (a gunner with a missile left) and holds a lock on the player's car, nearest first. Empty with no living car. Reads only. */
export function lockedOnPlayer(snapshot: CombatSnapshot, playerId: string): LockedOn[] {
  const me = snapshot.vehicles.find((car) => car.playerId === playerId);
  if (!me?.alive) return [];
  return snapshot.vehicles
    .filter((car) => car.alive && car.playerId !== playerId && car.lockId === playerId && car.role === undefined && car.missiles > 0)
    .map((car) => {
      const dx = car.x - me.x;
      const dz = car.z - me.z;
      const ahead = dx * Math.sin(me.heading) + dz * Math.cos(me.heading);
      const right = dz * Math.sin(me.heading) - dx * Math.cos(me.heading);
      const degrees = Math.round((Math.atan2(right, ahead) * 180) / Math.PI);
      return { id: car.playerId, name: carName(car, snapshot.vehicles), angle: degrees === -180 ? 180 : degrees + 0, metres: Math.hypot(dx, dz) };
    })
    .sort((a, b) => a.metres - b.metres);
}
