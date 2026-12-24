import { useFrame, useThree } from "@react-three/fiber";
import { useRef, type RefObject } from "react";
import { PerspectiveCamera, Vector3 } from "three";
import { CAMERA } from "../input/tuning";

export interface ChaseTarget { x: number; z: number; heading: number; speed: number }
export interface ChaseShot { position: [number, number, number]; look: [number, number, number]; fov: number }
export interface FrameShift { x: number; z: number }
export interface CameraRebase { shift: FrameShift | null; cut: boolean }

/** Shortest signed turn from one angle to another, in radians. */
export function angleDelta(from: number, to: number): number {
  return Math.atan2(Math.sin(to - from), Math.cos(to - from));
}

const fraction = (car: ChaseTarget, maxSpeed: number): number => Math.max(0, Math.min(1, Math.abs(car.speed) / maxSpeed));
const mix = (near: number, far: number, t: number): number => near + (far - near) * t;
/** The share of a per-second smoothing rate that applies over `dt` seconds, so the feel does not depend on frame rate. */
const ease = (rate: number, dt: number): number => 1 - Math.exp(-rate * dt);

/** How much further back a tall, narrow screen stands, so the car does not fill it from side to side. */
export const cameraReach = (aspect: number): number => (aspect > 0 && aspect < 1 ? 1 + (1 - aspect) * CAMERA.uprightReach : 1);

/** Where the camera wants to be: behind and above the car, further back and wider when fast. */
export function chaseShot(car: ChaseTarget, smoothedHeading: number, maxSpeed: number, reach = 1): ChaseShot {
  const fast = fraction(car, maxSpeed);
  const back = mix(CAMERA.backNear, CAMERA.backFar, fast) * reach;
  const up = mix(CAMERA.upNear, CAMERA.upFar, fast) * reach;
  const fx = Math.sin(smoothedHeading);
  const fz = Math.cos(smoothedHeading);
  return {
    position: [car.x - fx * back, up, car.z - fz * back],
    look: [car.x + fx * CAMERA.lookAhead, CAMERA.lookHeight, car.z + fz * CAMERA.lookAhead],
    fov: mix(CAMERA.fovNear, CAMERA.fovFar, fast),
  };
}

/**
 * How far the camera leans into a slide, in radians: the car's speed across the camera's line of
 * sight (it is zero while the car is straight ahead of the camera) turned into a small roll.
 */
export function chaseRoll(car: ChaseTarget, smoothedHeading: number): number {
  const lateral = car.speed * Math.sin(angleDelta(smoothedHeading, car.heading));
  return Math.max(-CAMERA.maxRoll, Math.min(CAMERA.maxRoll, lateral * CAMERA.rollPerLateralSpeed));
}

/**
 * Follows the car from behind and above. The heading the camera trails is smoothed, so a slide or
 * a sharp turn swings the view round instead of snapping it. It reads the car's pose from a ref
 * the driver updates every frame, and runs after the driver so the shot is never a frame late.
 */
export function ChaseCamera({ car, maxSpeed, rebase }: {
  car: RefObject<ChaseTarget>;
  maxSpeed: number;
  rebase?: RefObject<CameraRebase | null>;
}) {
  const camera = useThree((s) => s.camera);
  const perspective = camera as PerspectiveCamera;
  const initialFov = useRef(perspective.fov);
  const heading = useRef<number | null>(null);
  const placed = useRef(false);
  const look = useRef(new Vector3());
  const roll = useRef(0);
  useFrame((_, delta) => {
    const pose = car.current;
    if (!pose) return;
    if (rebase?.current) {
      const { shift, cut } = rebase.current;
      if (cut) {
        placed.current = false;
        heading.current = null;
        roll.current = 0;
        if (perspective.isPerspectiveCamera) {
          perspective.fov = initialFov.current;
          perspective.updateProjectionMatrix();
        }
      } else if (shift && placed.current) {
        camera.position.x += shift.x;
        camera.position.z += shift.z;
        look.current.x += shift.x;
        look.current.z += shift.z;
      }
      rebase.current = null;
    }
    const dt = Math.min(delta, CAMERA.maxFrameSeconds);
    heading.current = heading.current === null ? pose.heading : heading.current + angleDelta(heading.current, pose.heading) * ease(CAMERA.headingFollow, dt);
    const shot = chaseShot(pose, heading.current, maxSpeed, cameraReach(perspective.aspect));
    const want = new Vector3(...shot.position);
    const aim = new Vector3(...shot.look);
    if (!placed.current) { camera.position.copy(want); look.current.copy(aim); placed.current = true; }
    else {
      camera.position.lerp(want, ease(CAMERA.positionFollow, dt));
      look.current.lerp(aim, ease(CAMERA.lookFollow, dt));
    }
    camera.lookAt(look.current);
    // Lean into the slide: the roll is smoothed too, so a flick of the wheel tilts the view gently.
    roll.current += (chaseRoll(pose, heading.current) - roll.current) * ease(CAMERA.rollFollow, dt);
    camera.rotateZ(roll.current);
    if (perspective.isPerspectiveCamera && Math.abs(perspective.fov - shot.fov) > 0.05) {
      perspective.fov += (shot.fov - perspective.fov) * ease(CAMERA.fovFollow, dt);
      perspective.updateProjectionMatrix();
    }
  }, -1);
  return null;
}
