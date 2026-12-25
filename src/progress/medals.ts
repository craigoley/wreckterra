/**
 * The medals a player has earned on this device. They are new entries under their own key, keyed by the id of the
 * match that earned them, so the saved profile keeps its entries and its format.
 */
import type { Medal } from "../game/fight";

export const MEDALS_KEY = "wreckterra.medals.v1";
const MEDALS_VERSION = 1;

/** Every medal once, the easiest first: the order the results offer them in. */
export const MEDAL_ORDER: readonly Medal[] = ["double", "long", "trap", "untouched", "close", "triple"];

export interface MedalBook { byMatch: Readonly<Record<string, readonly Medal[]>> }

const EMPTY_BOOK: MedalBook = { byMatch: {} };

function browserStorage(): Storage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; }
  catch (error) {
    // Blocked site data: there is no book to read or write.
    return null;
  }
}

const isMedal = (value: unknown): value is Medal => typeof value === "string" && (MEDAL_ORDER as readonly string[]).includes(value);

/** The distinct known medals of a list, in the order of MEDAL_ORDER. */
function distinct(medals: readonly unknown[]): Medal[] {
  return MEDAL_ORDER.filter((medal) => medals.includes(medal));
}

/** A book from parsed JSON: anything that is not a book reads as empty. Unknown medal names are dropped, and so are matches left with none. */
export function parseMedalBook(value: unknown): MedalBook {
  const byMatch = (value as { byMatch?: unknown } | null)?.byMatch;
  if (typeof byMatch !== "object" || byMatch === null || Array.isArray(byMatch)) return EMPTY_BOOK;
  const kept: Record<string, readonly Medal[]> = {};
  for (const [id, medals] of Object.entries(byMatch)) {
    if (!Array.isArray(medals)) continue;
    const known = distinct(medals.filter(isMedal));
    if (known.length > 0) kept[id] = known;
  }
  return { byMatch: kept };
}

/** The saved book, or an empty one when it is missing, garbled or unreadable. Unknown medal names are dropped. */
export function readMedalBook(storage: Storage | null = browserStorage()): MedalBook {
  let parsed: unknown;
  try {
    const text = storage?.getItem(MEDALS_KEY);
    if (!text) return EMPTY_BOOK;
    parsed = JSON.parse(text);
  } catch (error) {
    // Unreadable storage or garbled JSON reads as an empty book.
    return EMPTY_BOOK;
  }
  return parseMedalBook(parsed);
}

/** A new book with the distinct medals of one match under its id. A match with no medal adds no entry. */
export function recordMedals(book: MedalBook, matchId: string, medals: readonly Medal[]): MedalBook {
  const known = distinct(medals);
  if (known.length === 0) return book;
  return { byMatch: { ...book.byMatch, [matchId]: known } };
}

/** Write the book under its own key. A storage that refuses leaves the book unsaved. */
export function saveMedalBook(book: MedalBook, storage: Storage | null = browserStorage()): void {
  try { storage?.setItem(MEDALS_KEY, JSON.stringify({ version: MEDALS_VERSION, byMatch: book.byMatch })); }
  catch (error) {
    // The results still show this match's medals; the book is only missing this one.
  }
}

export function earnedMedals(book: MedalBook): ReadonlySet<Medal> {
  return new Set(Object.values(book.byMatch).flat());
}
