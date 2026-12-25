/**
 * The one next thing to try after a match: the next World Tour city still to win, or the player's own best time here.
 * It reads the saved matches and writes nothing, so every saved entry keeps its format.
 */
import type { Medal } from "../game/fight";
import { MEDAL_ORDER } from "./medals";
import type { MatchRecord, Profile } from "./profile";
import { tourProgress } from "./rewards";

export type NextGoal =
  | { kind: "city"; place: string }
  | { kind: "medal"; medal: Medal }
  | { kind: "best"; ticks: number; newBest: boolean };

/**
 * `record` is the match just finished (already saved or not); `tour` is the curated places' names in order;
 * `earned` is every medal earned on this device, including this match (none by default).
 * `placeWins` is given only at a place with no tour name: the ticks of the player's earlier wins there with this car
 * and level. Without it such a place offers nothing; with it, the medal rule and the own-best rule apply.
 */
export function nextGoal(
  profile: Profile,
  record: MatchRecord,
  tour: readonly string[],
  earned: ReadonlySet<Medal> = new Set(),
  placeWins?: readonly number[],
): NextGoal | null {
  if (record.difficulty === null) return null;
  if (record.passport === null && placeWins === undefined) return null;
  if (record.passport !== null && record.outcome === "won") {
    const city = tourProgress(profile, tour).toWin[0];
    if (city !== undefined) return { kind: "city", place: city };
  }
  if (earned.size >= 1) {
    const medal = MEDAL_ORDER.find((candidate) => !earned.has(candidate));
    if (medal !== undefined) return { kind: "medal", medal };
  }
  const earlier = record.passport === null
    ? (placeWins ?? [])
    : profile.matches
      .filter((other) =>
        other.id !== record.id && other.outcome === "won" && other.passport === record.passport
        && other.vehicle === record.vehicle && other.difficulty === record.difficulty)
      .map((other) => other.ticks);
  if (earlier.length > 0) {
    const best = Math.min(...earlier);
    return record.outcome === "won" && record.ticks < best
      ? { kind: "best", ticks: record.ticks, newBest: true }
      : { kind: "best", ticks: best, newBest: false };
  }
  return record.outcome === "won" ? { kind: "best", ticks: record.ticks, newBest: true } : null;
}
