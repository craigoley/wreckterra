/**
 * The training checklist: the moves a new player learns against four target cars that never shoot back.
 * No React and no simulation state: it only folds the events a match emits, and a snapshot, into a set of
 * finished steps, so a test, the HUD and the running app read the same rule.
 */
import type { CombatSnapshot, SimEvent } from "../sim/contracts";

export type TrainingStepId = "drive" | "gun" | "missile" | "special" | "mine" | "pickup" | "wreck";

export interface TrainingStep {
  id: TrainingStepId;
  label: string;
}

/** Player speed (metres a second) that counts as driving. */
export const TRAINING_DRIVE_SPEED = 8;

/** The moves to learn, in the order a player meets them. */
export const TRAINING_STEPS: readonly TrainingStep[] = [
  { id: "drive", label: "Drive" },
  { id: "gun", label: "Land a gun hit" },
  { id: "missile", label: "Lock on and fire a missile" },
  { id: "special", label: "Use your special" },
  { id: "mine", label: "Hit a target with a mine" },
  { id: "pickup", label: "Grab a pickup" },
  { id: "wreck", label: "Wreck a target" },
];

export type TrainingDone = ReadonlySet<TrainingStepId>;

export const NO_TRAINING_DONE: TrainingDone = new Set<TrainingStepId>();

/** The step one event completes, or null. Only the player's own events count; a bot's never does. */
function stepFor(event: SimEvent, playerId: string): TrainingStepId | null {
  switch (event.kind) {
    // A hit event's playerId is the attacker (combat.ts damage()), so a mine's hit carries whoever laid it.
    case "hit":
      if (event.playerId !== playerId) return null;
      return event.weapon === "gun" ? "gun" : event.weapon === "mine" ? "mine" : null;
    case "missile-launched": return event.playerId === playerId && event.targetId !== null ? "missile" : null;
    case "special": return event.playerId === playerId ? "special" : null;
    case "pickup": return event.playerId === playerId ? "pickup" : null;
    case "wrecked": return event.byId === playerId && event.playerId !== playerId ? "wreck" : null;
    default: return null;
  }
}

/**
 * The next done-set after a frame. A step once done stays done. A `spawned` event for the player is a fresh
 * match (a restart), so the list starts again from empty. When nothing changed the same set comes back.
 */
export function trainingSteps(previous: TrainingDone, events: readonly SimEvent[], snapshot: CombatSnapshot, playerId: string): TrainingDone {
  let next = new Set(previous);
  for (const event of events) {
    if (event.kind === "spawned" && event.playerId === playerId) { next = new Set(); continue; }
    const step = stepFor(event, playerId);
    if (step) next.add(step);
  }
  const player = snapshot.vehicles.find((car) => car.playerId === playerId);
  if (player?.alive && player.speed >= TRAINING_DRIVE_SPEED) next.add("drive");
  if (next.size === previous.size && [...next].every((id) => previous.has(id))) return previous;
  return next;
}

export function trainingComplete(done: TrainingDone): boolean {
  return TRAINING_STEPS.every((step) => done.has(step.id));
}
