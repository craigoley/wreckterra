/**
 * The one next thing to try after a match: the next World Tour city still to win, or the player's own best time here.
 * It reads the saved matches and writes nothing, so every saved entry keeps its format.
 */
import type { MatchRecord, Profile } from "./profile";
import { tourProgress } from "./rewards";

export type NextGoal =
  | { kind: "city"; place: string }
  | { kind: "best"; ticks: number; newBest: boolean };

/** `record` is the match just finished (already saved or not); `tour` is the curated places' names in order. */
export function nextGoal(profile: Profile, record: MatchRecord, tour: readonly string[]): NextGoal | null {
  if (record.passport === null || record.difficulty === null) return null;
  if (record.outcome === "won") {
    const city = tourProgress(profile, tour).toWin[0];
    if (city !== undefined) return { kind: "city", place: city };
  }
  const earlier = profile.matches.filter((other) =>
    other.id !== record.id && other.outcome === "won" && other.passport === record.passport
    && other.vehicle === record.vehicle && other.difficulty === record.difficulty);
  if (earlier.length > 0) {
    const best = Math.min(...earlier.map((other) => other.ticks));
    return record.outcome === "won" && record.ticks < best
      ? { kind: "best", ticks: record.ticks, newBest: true }
      : { kind: "best", ticks: best, newBest: false };
  }
  return record.outcome === "won" ? { kind: "best", ticks: record.ticks, newBest: true } : null;
}
