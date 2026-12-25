/** What may stand between the camera and the player's car: the driver must always see their own car. Pure arithmetic. */
interface Spot { x: number; z: number }

/** Something this near the line from the camera to the player's car is in the way, in metres, and so is a car this near the camera. */
const IN_THE_WAY_M = 2.6;
/** Level with the player's car, from this far before its middle, another car only covers it when they overlap: when it is off the line by less than a car's width. */
const LEVEL_M = 1.5;
const OVERLAP_M = 1.9;
/** A wreck lies on the player's car up to this far past its middle: nose to nose, the two still run into each other. Its fire stands as a wall in front of the driver there. */
const PAST_M = 3;
/** What the player's own car gives off stays whole up to this far before its middle, and gives way once the car has driven ahead of it. */
const OWN_M = 1.5;
/** A cloud gives way over this width at the side, so it does not blink as the camera turns, and over this depth behind the car. */
const EDGE_M = 1.2;
const EDGE_DEEP_M = 0.4;

/** How far along the line a spot is, how far off it, and how long the line is; null when the camera is on the car. */
function onLine(camera: Spot, me: Spot, at: Spot): { along: number; aside: number; length: number } | null {
  const dx = me.x - camera.x;
  const dz = me.z - camera.z;
  const length = Math.hypot(dx, dz);
  if (length < 1e-6) return null;
  return {
    along: ((at.x - camera.x) * dx + (at.z - camera.z) * dz) / length,
    aside: Math.abs((at.x - camera.x) * dz - (at.z - camera.z) * dx) / length,
    length,
  };
}

/**
 * Whether a car stands between the camera and the player's car, or reaches over it from the camera's side, and so
 * hides it. A rival past the middle of the player's car stays whole, so that it can be fought; a wreck that lies there does not.
 */
export function hidesPlayer(camera: Spot, me: Spot, car: Spot, wreck = false): boolean {
  const line = onLine(camera, me, car);
  if (!line || line.along <= -IN_THE_WAY_M || line.along >= line.length + (wreck ? PAST_M : 0)) return false;
  return line.aside < (line.along < line.length - LEVEL_M ? IN_THE_WAY_M : OVERLAP_M);
}

/** How much a cloud of fire or smoke, or a piece of torn metal, hides the player's car: 0 not at all, 1 it is right in front or on it. `own`: it came from that car. */
export function cloudInTheWay(camera: Spot, me: Spot, cloud: Spot & { size: number }, own = false): number {
  const line = onLine(camera, me, cloud);
  if (!line || line.along < -cloud.size) return 0;
  const inside = Math.min((IN_THE_WAY_M + cloud.size * 0.4 - line.aside) / EDGE_M, (line.length + (own ? -OWN_M : PAST_M) - line.along) / EDGE_DEEP_M);
  return Math.max(0, Math.min(1, inside));
}

/** The most of the view's width that a rival's health bar may take. */
const BAR_SHARE = 0.2;
/** The most a hard hit may push the camera forward after the bars have been sized for the frame. */
const JOLT_M = 0.5;

/**
 * Shrinks a health bar that is `width` metres wide so that it never takes more of the view than that. `depth` is
 * how far it is in front of the camera along the line of sight, which is what decides its size on the screen: the
 * distance over the ground is longer for a car at the side. A bar at or behind the camera shrinks to nothing.
 */
export function barScale(width: number, depth: number, fov: number, aspect: number): number {
  const view = 2 * (depth - JOLT_M) * Math.tan((fov * Math.PI) / 360) * aspect;
  return Math.max(0, Math.min(1, (view * BAR_SHARE) / width));
}
