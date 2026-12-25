/**
 * What a backup carries beside the match results: the medals a player has earned and their own best times at places
 * they picked. They ride as two extra top-level fields of the backup text, so the profile's format and version stay
 * as they are and an older copy of the game, which reads only `format`, `version` and `matches`, still reads the results.
 *
 * INVARIANT save-format: nothing here writes `wreckterra.profile`; the books are saved under their own keys only.
 */
import { earnedMedals, parseMedalBook, readMedalBook, recordMedals, saveMedalBook, type MedalBook } from "./medals";
import { parsePlaceBook, readPlaceBook, recordPlaceWin, savePlaceBook, type PlaceBook } from "./place-bests";

function browserStorage(): Storage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; }
  catch (error) {
    // Blocked site data: there are no books to read or write.
    return null;
  }
}

/** The backup text of the profile store, with the medal book and the place book added as two more fields. */
export function backupWithBooks(profileText: string, storage: Storage | null = browserStorage()): string {
  const parsed: unknown = JSON.parse(profileText);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return profileText;
  return JSON.stringify({
    ...parsed,
    medals: { byMatch: readMedalBook(storage).byMatch },
    placeWins: { byMatch: readPlaceBook(storage).byMatch },
  });
}

/** The two books a backup holds. A missing or garbled field reads as an empty book. */
function booksOf(text: string): { medals: MedalBook; places: PlaceBook } {
  let data: unknown;
  try { data = JSON.parse(text); }
  catch (error) {
    // Not JSON: the profile store has already refused it, and there are no books in it.
    return { medals: parseMedalBook(null), places: parsePlaceBook(null) };
  }
  const fields = (typeof data === "object" && data !== null ? data : {}) as { medals?: unknown; placeWins?: unknown };
  return { medals: parseMedalBook(fields.medals), places: parsePlaceBook(fields.placeWins) };
}

/**
 * Merge the books of a backup into the device books by match id: an entry already on the device is kept as it is.
 * Returns what was gained, counted after the books are read back, so a storage that refuses the write claims nothing.
 */
export function restoreBooks(text: string, storage: Storage | null = browserStorage()): { medals: number; bestTimes: number } {
  const { medals: backedMedals, places: backedPlaces } = booksOf(text);

  const medalsBefore = readMedalBook(storage);
  let medalBook = medalsBefore;
  for (const [id, medals] of Object.entries(backedMedals.byMatch)) {
    if (!Object.hasOwn(medalBook.byMatch, id)) medalBook = recordMedals(medalBook, id, medals);
  }
  if (medalBook !== medalsBefore) saveMedalBook(medalBook, storage);

  const placesBefore = readPlaceBook(storage);
  let placeBook = placesBefore;
  for (const [id, win] of Object.entries(backedPlaces.byMatch)) placeBook = recordPlaceWin(placeBook, id, win);
  if (placeBook !== placesBefore) savePlaceBook(placeBook, storage);

  const earnedBefore = earnedMedals(medalsBefore);
  const medals = [...earnedMedals(readMedalBook(storage))].filter((medal) => !earnedBefore.has(medal)).length;
  const placesAfter = readPlaceBook(storage);
  const bestTimes = Object.keys(placesAfter.byMatch).filter((id) => !Object.hasOwn(placesBefore.byMatch, id)).length;
  return { medals, bestTimes };
}
