import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it } from "vitest";
import { Garage } from "../../src/game/Garage";
import { backupWithBooks, restoreBooks } from "../../src/progress/backup";
import { earnedMedals, MEDALS_KEY, readMedalBook, saveMedalBook, type MedalBook } from "../../src/progress/medals";
import {
  MAX_PLACE_WINS, PLACE_BESTS_KEY, readPlaceBook, recordPlaceWin, savePlaceBook, type PlaceBook, type PlaceWin,
} from "../../src/progress/place-bests";
import { createProgressStore, decodeProfile, encodeProfile, PROFILE_KEY, type MatchRecord, type ProfileStorage } from "../../src/progress/profile";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

/** An in-memory device for the profile store; the books use the real jsdom localStorage. */
function device(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const storage: ProfileStorage = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
  };
  return { data, open: () => storage };
}

const record = (id: string, over: Partial<MatchRecord> = {}): MatchRecord => (
  { id, vehicle: "switchback", outcome: "won", reason: "last-car-running", ticks: 900, difficulty: "easy", passport: null, testDrive: false, verified: false, ...over }
);
const win = (over: Partial<PlaceWin> = {}): PlaceWin => ({ place: "paris", vehicle: "rivet", difficulty: "normal", ticks: 6000, ...over });

const MEDALS: MedalBook = { byMatch: { m1: ["double", "long"], m2: ["double", "trap"] } };
const PLACES: PlaceBook = { byMatch: { m1: win({ ticks: 5000 }), m2: win({ place: "tokyo", ticks: 7000 }) } };

function seedBooks(): void {
  saveMedalBook(MEDALS);
  savePlaceBook(PLACES);
}

function clearBooks(): void {
  localStorage.removeItem(MEDALS_KEY);
  localStorage.removeItem(PLACE_BESTS_KEY);
}

it("WRECK-T69: a backup carries the medals and best times and restoring it brings them back", () => {
  const disk = device();
  const store = createProgressStore(disk.open);
  store.add(record("m1"));
  store.add(record("m2"));
  seedBooks();

  const text = backupWithBooks(store.exportBackup());
  const decoded = decodeProfile(text);
  const plainText = decodeProfile(store.exportBackup());
  expect(decoded.ok && plainText.ok && decoded.profile.matches).toEqual(plainText.ok && plainText.profile.matches);
  const fields = JSON.parse(text) as { medals: MedalBook; placeWins: PlaceBook };
  expect(fields.medals.byMatch).toEqual(MEDALS.byMatch);
  expect(fields.placeWins.byMatch).toEqual(PLACES.byMatch);

  clearBooks();
  expect(restoreBooks(text)).toEqual({ medals: 3, bestTimes: 2 });
  expect(readMedalBook()).toEqual(MEDALS);
  expect(readPlaceBook()).toEqual(PLACES);

  // The same text again adds nothing.
  expect(restoreBooks(text)).toEqual({ medals: 0, bestTimes: 0 });
  expect(readMedalBook()).toEqual(MEDALS);
  expect(readPlaceBook()).toEqual(PLACES);

  // A device entry for the same match id is kept as it was.
  clearBooks();
  saveMedalBook({ byMatch: { m1: ["triple"] } });
  savePlaceBook({ byMatch: { m1: win({ ticks: 9999 }) } });
  expect(restoreBooks(text)).toEqual({ medals: 2, bestTimes: 1 });
  expect(readMedalBook().byMatch.m1).toEqual(["triple"]);
  expect(readMedalBook().byMatch.m2).toEqual(["double", "trap"]);
  expect(readPlaceBook().byMatch.m1!.ticks).toBe(9999);

  // More than MAX_PLACE_WINS wins leave at most MAX_PLACE_WINS, with the fastest of each group kept.
  clearBooks();
  const many: Record<string, PlaceWin> = {};
  for (let index = 0; index < MAX_PLACE_WINS + 20; index += 1) many[`w${index}`] = win({ ticks: 10000 + index });
  many.fastest = win({ ticks: 100 });
  const big = JSON.stringify({ ...JSON.parse(text) as object, placeWins: { byMatch: many } });
  const gained = restoreBooks(big);
  const kept = readPlaceBook().byMatch;
  expect(Object.keys(kept).length).toBeLessThanOrEqual(MAX_PLACE_WINS);
  expect(kept.fastest!.ticks).toBe(100);
  expect(gained.bestTimes).toBe(Object.keys(kept).length);
  expect(recordPlaceWin({ byMatch: kept }, "fastest", win())).toEqual({ byMatch: kept });

  // A full device book that shares its oldest win with a two-win backup: the shared win stays, a device-only win
  // makes room, and restoring the same text again drops and adds nothing.
  clearBooks();
  const full: Record<string, PlaceWin> = {};
  for (let index = 0; index < MAX_PLACE_WINS; index += 1) full[`d${index}`] = win({ ticks: 10000 + index });
  savePlaceBook({ byMatch: full });
  const overlap = JSON.stringify({ placeWins: { byMatch: { d0: win({ ticks: 10000 }), extra: win({ ticks: 9000 }) } } });
  expect(restoreBooks(overlap)).toEqual({ medals: 0, bestTimes: 1 });
  const afterFirst = readPlaceBook().byMatch;
  expect(Object.keys(afterFirst).length).toBe(MAX_PLACE_WINS);
  expect(afterFirst.d0).toBeDefined();
  expect(afterFirst.extra).toBeDefined();
  expect(restoreBooks(overlap)).toEqual({ medals: 0, bestTimes: 0 });
  expect(readPlaceBook().byMatch).toEqual(afterFirst);
});

it("WRECK-T69: old and new backups and old and new copies of the game still read each other", () => {
  const records = [record("m1"), record("m2", { outcome: "lost" })];
  const store = createProgressStore(device().open);
  for (const each of records) store.add(each);
  seedBooks();
  const text = backupWithBooks(store.exportBackup());

  // An older copy reads only format, version and matches, and gets the same results.
  const newer = decodeProfile(text);
  const plain = decodeProfile(encodeProfile({ matches: records }));
  expect(newer.ok && plain.ok && newer.profile).toEqual(plain.ok && plain.profile);

  // A results-only backup restores its results and leaves both books alone.
  const resultsOnly = encodeProfile({ matches: records });
  expect(restoreBooks(resultsOnly)).toEqual({ medals: 0, bestTimes: 0 });
  expect(readMedalBook()).toEqual(MEDALS);
  expect(readPlaceBook()).toEqual(PLACES);
  const fresh = createProgressStore(device().open);
  expect(fresh.importBackup(resultsOnly)).toMatchObject({ ok: true, added: 2 });

  // Garbled books, or unknown medals, vehicles and levels, keep the results and only the readable entries.
  clearBooks();
  const garbled = JSON.stringify({ ...JSON.parse(resultsOnly) as object, medals: "nope", placeWins: [1, 2] });
  const garbledStore = createProgressStore(device().open);
  expect(garbledStore.importBackup(garbled)).toMatchObject({ ok: true, added: 2 });
  expect(restoreBooks(garbled)).toEqual({ medals: 0, bestTimes: 0 });
  const partial = JSON.stringify({
    ...JSON.parse(resultsOnly) as object,
    medals: { byMatch: { a: ["double", "flying"], b: ["flying"], c: "double" } },
    placeWins: { byMatch: {
      a: win(), b: win({ vehicle: "hovercraft" as never }), c: win({ difficulty: "impossible" as never }), d: { place: "x" },
    } },
  });
  expect(createProgressStore(device().open).importBackup(partial)).toMatchObject({ ok: true, added: 2 });
  expect(restoreBooks(partial)).toEqual({ medals: 1, bestTimes: 1 });
  expect(readMedalBook().byMatch).toEqual({ a: ["double"] });
  expect(Object.keys(readPlaceBook().byMatch)).toEqual(["a"]);

  // The saved profile never holds the books.
  const disk = device();
  const holder = createProgressStore(disk.open);
  holder.importBackup(text);
  restoreBooks(text);
  const saved = disk.data.get(PROFILE_KEY)!;
  expect(saved).not.toContain("medals");
  expect(saved).not.toContain("placeWins");
  expect(JSON.parse(saved)).not.toHaveProperty("medals");
});

it("WRECK-T69: the progress panel backs up and restores medals and best times", () => {
  const source = createProgressStore(device().open);
  source.add(record("m1"));
  source.add(record("m2"));
  seedBooks();
  const disk = device();
  const store = createProgressStore(disk.open);
  render(createElement(Garage, { store }));
  const panel = screen.getByRole("region", { name: "Progress" });
  expect(panel.textContent).toContain("A backup holds your match results, medals and best times at places you picked.");

  // Show backup on a device that holds the results shows the books too.
  act(() => { store.importBackup(source.exportBackup()); });
  fireEvent.click(screen.getByRole("button", { name: "Show backup" }));
  const shown = (screen.getByLabelText("Your backup") as HTMLTextAreaElement).value;
  const fields = JSON.parse(shown) as { medals: MedalBook; placeWins: PlaceBook };
  expect(fields.medals.byMatch).toEqual(MEDALS.byMatch);
  expect(fields.placeWins.byMatch).toEqual(PLACES.byMatch);

  // A new phone: no results and no books.
  cleanup();
  clearBooks();
  expect(earnedMedals(readMedalBook()).size).toBe(0);
  render(createElement(Garage, { store: createProgressStore(device().open) }));
  const fresh = screen.getByRole("region", { name: "Progress" });
  fireEvent.change(screen.getByLabelText("Paste a backup"), { target: { value: shown } });
  fireEvent.click(screen.getByRole("button", { name: "Restore backup" }));
  expect(fresh.textContent).toContain("Restored 2 results, 3 medals and 2 best times.");
  expect([...earnedMedals(readMedalBook())].sort()).toEqual(["double", "long", "trap"]);
  expect(readPlaceBook()).toEqual(PLACES);

  // A backup from a newer version is refused whole: the books stay as they are.
  clearBooks();
  const newer = JSON.stringify({ ...JSON.parse(shown) as object, version: 3 });
  fireEvent.change(screen.getByLabelText("Paste a backup"), { target: { value: newer } });
  fireEvent.click(screen.getByRole("button", { name: "Restore backup" }));
  expect(fresh.textContent).toContain("from a newer version");
  expect(readMedalBook().byMatch).toEqual({});
  expect(readPlaceBook().byMatch).toEqual({});
});
