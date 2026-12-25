/**
 * The wins a player has had at places they picked themselves (a search result or a dropped pin), so the results can
 * offer their own best time there. They are new entries under their own key, keyed by the id of the match, so the
 * saved profile and the medal book keep their entries and their format.
 */
import { VEHICLE_KINDS } from "../sim/arena";
import type { VehicleKind } from "../sim/contracts";
import { isDifficulty, type Difficulty } from "../sim/difficulty";

export const PLACE_BESTS_KEY = "wreckterra.place-bests.v1";
export const MAX_PLACE_WINS = 500;
const PLACE_BESTS_VERSION = 1;

/** One won match: `place` is `cityCacheKey(` of the picked point, so nearby picks share one place. */
export interface PlaceWin { place: string; vehicle: VehicleKind; difficulty: Difficulty; ticks: number }

export interface PlaceBook { byMatch: Readonly<Record<string, PlaceWin>> }

const EMPTY_BOOK: PlaceBook = { byMatch: {} };

function browserStorage(): Storage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; }
  catch (error) {
    // Blocked site data: there is no book to read or write.
    return null;
  }
}

function asWin(value: unknown): PlaceWin | null {
  if (typeof value !== "object" || value === null) return null;
  const { place, vehicle, difficulty, ticks } = value as Partial<Record<keyof PlaceWin, unknown>>;
  if (typeof place !== "string" || place === "") return null;
  if (!VEHICLE_KINDS.includes(vehicle as VehicleKind) || !isDifficulty(difficulty)) return null;
  if (typeof ticks !== "number" || !Number.isInteger(ticks) || ticks < 1) return null;
  return { place, vehicle: vehicle as VehicleKind, difficulty, ticks };
}

/** A book from parsed JSON: anything that is not a book reads as empty, and entries that do not parse are dropped. */
export function parsePlaceBook(value: unknown): PlaceBook {
  const byMatch = (value as { byMatch?: unknown } | null)?.byMatch;
  if (typeof byMatch !== "object" || byMatch === null || Array.isArray(byMatch)) return EMPTY_BOOK;
  const kept: Record<string, PlaceWin> = {};
  for (const [id, entry] of Object.entries(byMatch)) {
    const win = asWin(entry);
    if (win) kept[id] = win;
  }
  return { byMatch: kept };
}

/** The saved book, or an empty one when it is missing, garbled or unreadable. Entries that do not parse are dropped. */
export function readPlaceBook(storage: Storage | null = browserStorage()): PlaceBook {
  let parsed: unknown;
  try {
    const text = storage?.getItem(PLACE_BESTS_KEY);
    if (!text) return EMPTY_BOOK;
    parsed = JSON.parse(text);
  } catch (error) {
    // Unreadable storage or garbled JSON reads as an empty book.
    return EMPTY_BOOK;
  }
  return parsePlaceBook(parsed);
}

const sameGroup = (a: PlaceWin, b: PlaceWin) => a.place === b.place && a.vehicle === b.vehicle && a.difficulty === b.difficulty;

/** Drop the oldest entries that are not the fastest of their place, car and level until the book fits. */
function trimmed(byMatch: Record<string, PlaceWin>): Record<string, PlaceWin> {
  const ids = Object.keys(byMatch);
  let excess = ids.length - MAX_PLACE_WINS;
  if (excess <= 0) return byMatch;
  const fastest = new Map<string, string>();
  for (const id of ids) {
    const win = byMatch[id]!;
    const group = `${win.place}|${win.vehicle}|${win.difficulty}`;
    const held = fastest.get(group);
    if (held === undefined || win.ticks < byMatch[held]!.ticks) fastest.set(group, id);
  }
  const keepers = new Set(fastest.values());
  const dropped = new Set<string>();
  for (const id of ids) {
    if (excess <= 0) break;
    if (keepers.has(id)) continue;
    dropped.add(id);
    excess -= 1;
  }
  // Every entry is the fastest of its own group: the cap still holds, oldest first.
  for (const id of ids) {
    if (excess <= 0) break;
    if (dropped.has(id)) continue;
    dropped.add(id);
    excess -= 1;
  }
  return Object.fromEntries(ids.filter((id) => !dropped.has(id)).map((id) => [id, byMatch[id]!]));
}

/** A new book with one win under its match id. A match already in the book gives the same book back. */
export function recordPlaceWin(book: PlaceBook, matchId: string, win: PlaceWin): PlaceBook {
  if (Object.hasOwn(book.byMatch, matchId)) return book;
  return { byMatch: trimmed({ ...book.byMatch, [matchId]: { ...win } }) };
}

/** Write the book under its own key. A storage that refuses leaves the book unsaved. */
export function savePlaceBook(book: PlaceBook, storage: Storage | null = browserStorage()): void {
  try { storage?.setItem(PLACE_BESTS_KEY, JSON.stringify({ version: PLACE_BESTS_VERSION, byMatch: book.byMatch })); }
  catch (error) {
    // The results still show this match's time; the book is only missing this one.
  }
}

/** The ticks of every win at this place with this car and level, except the match `excludeId`. */
export function placeWins(book: PlaceBook, place: string, vehicle: VehicleKind, difficulty: Difficulty, excludeId: string): number[] {
  const want = { place, vehicle, difficulty, ticks: 0 };
  return Object.entries(book.byMatch)
    .filter(([id, win]) => id !== excludeId && sameGroup(win, want))
    .map(([, win]) => win.ticks);
}
