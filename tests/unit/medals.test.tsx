import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import cityFile from "../../public/maps/midtown/city.json";
import App from "../../src/App";
import { MEDALS, type Medal } from "../../src/game/fight";
import { parseCity } from "../../src/maps/midtown";
import type { LiveCityOutcome } from "../../src/maps/tile-city";
import { earnedMedals, MEDAL_ORDER, MEDALS_KEY, readMedalBook, recordMedals, saveMedalBook } from "../../src/progress/medals";
import { nextGoal } from "../../src/progress/next-goal";
import { PROFILE_FORMAT, PROFILE_KEY, type MatchRecord, type Profile } from "../../src/progress/profile";
import { createCityMatch } from "../../src/sim/combat";
import { CONTRACT_VERSION, type CombatAuthority, type SimEvent } from "../../src/sim/contracts";
import { SUGGESTED_PLACES, type MapFactory } from "../../src/ui/StartScreen";

const outcomes = new WeakMap<CombatAuthority, { status: "won" | "lost"; ticks: number }>();
const pending = new WeakMap<CombatAuthority, SimEvent[]>();

vi.mock("../../src/game/CityScene", () => ({ CityScene: () => <canvas /> }));
vi.mock("../../src/sim/combat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/sim/combat")>();
  return {
    ...actual,
    createCityMatch: vi.fn((...args: Parameters<typeof actual.createCityMatch>) => {
      const real = actual.createCityMatch(...args);
      const match: CombatAuthority = {
        ...real,
        snapshot() {
          const snapshot = real.snapshot();
          const outcome = outcomes.get(match);
          if (!outcome) return snapshot;
          const reason = outcome.status === "won" ? "last-car-running" : "wrecked";
          return { ...snapshot, match: { ...snapshot.match, status: outcome.status, reason, endedTick: outcome.ticks } };
        },
        // The events the running match would have emitted: handed over once, as the real one does.
        drainEvents() {
          const events = pending.get(match) ?? [];
          pending.delete(match);
          return [...real.drainEvents(), ...events];
        },
        restart() {
          outcomes.delete(match);
          pending.delete(match);
          real.restart();
        },
      };
      return match;
    }),
  };
});

const city = parseCity(cityFile);
const map: MapFactory = async () => ({ show: () => undefined, destroy: () => undefined });
const createMatch = vi.mocked(createCityMatch);
const currentMatch = () => createMatch.mock.results.at(-1)!.value as CombatAuthority;
const results = () => within(screen.getByRole("dialog", { name: "Match results" }));
const TOUR = SUGGESTED_PLACES.map((place) => place.name);
const [MIDTOWN] = TOUR as [string, string, string, string];

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  createMatch.mockClear();
  window.history.replaceState({}, "", "/");
});

function rec(id: string, over: Partial<MatchRecord> = {}): MatchRecord {
  return { id, vehicle: "rivet", outcome: "won", reason: "last-car-running", ticks: 6000, difficulty: "normal", passport: MIDTOWN, testDrive: false, verified: false, ...over };
}

const profileOf = (...matches: MatchRecord[]): Profile => ({ matches });
const wonEverywhere = (ticks: number) => TOUR.map((name, index) => rec(`won-${index}`, { passport: name, ticks }));

function seed(...matches: MatchRecord[]) {
  localStorage.setItem(PROFILE_KEY, JSON.stringify({ format: PROFILE_FORMAT, version: 2, matches }));
}

function openApp() {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  vi.stubGlobal("WebGL2RenderingContext", class {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ getExtension: () => null } as never);
  const loadCity = vi.fn(async (): Promise<LiveCityOutcome> => ({ ok: true, city, from: "cache", stats: null, notes: [] }));
  render(<App loadCity={loadCity} createMap={map} />);
}

async function startMatch() {
  openApp();
  fireEvent.click(screen.getByRole("radio", { name: /Normal/ }));
  fireEvent.click(screen.getByRole("button", { name: /Rivet/ }));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Play" })); });
}

/** End the running match as a win with most of the health left, which earns "Hardly a scratch". */
function winUntouched(ticks = 6000) {
  const match = currentMatch();
  outcomes.set(match, { status: "won", ticks });
  pending.set(match, [{ v: CONTRACT_VERSION, tick: ticks, kind: "match-ended", status: "won", reason: "last-car-running" }]);
  act(() => { vi.advanceTimersByTime(160); });
  return results();
}

const actions = () => [...document.querySelectorAll(".results-actions button")].map((button) => button.textContent);
const savedBook = () => JSON.parse(localStorage.getItem(MEDALS_KEY) ?? "null") as { version: number; byMatch: Record<string, Medal[]> } | null;

it("WRECK-T58: the medal book keeps each match's medals once and reads back after a reload", () => {
  expect(MEDAL_ORDER).toHaveLength(Object.keys(MEDALS).length);
  expect([...MEDAL_ORDER].sort()).toEqual(Object.keys(MEDALS).sort());

  const empty = readMedalBook();
  const once = recordMedals(empty, "m1", ["double", "double", "long"]);
  expect(once.byMatch).toEqual({ m1: ["double", "long"] });
  // Recording the same match again gives the same book, and the input is not changed.
  expect(recordMedals(once, "m1", ["double", "double", "long"])).toEqual(once);
  expect(empty.byMatch).toEqual({});
  // Two matches with the same medal count it as earned once; a match with no medal adds no entry.
  const two = recordMedals(once, "m2", ["double"]);
  expect(Object.keys(two.byMatch)).toEqual(["m1", "m2"]);
  expect([...earnedMedals(two)].sort()).toEqual(["double", "long"]);
  expect(recordMedals(two, "m3", [])).toEqual(two);

  saveMedalBook(two);
  expect(savedBook()).toEqual({ version: 1, byMatch: { m1: ["double", "long"], m2: ["double"] } });
  // A reload reads the same book from the device.
  expect(readMedalBook()).toEqual(two);
});

it("WRECK-T58: a garbled or missing medal book reads as empty and leaves the saved profile alone", () => {
  const empty = { byMatch: {} };
  expect(readMedalBook()).toEqual(empty);
  for (const text of ["{not json", "null", "[]", "{\"byMatch\":[]}", "{\"byMatch\":{\"m\":\"double\"}}", "42"]) {
    localStorage.setItem(MEDALS_KEY, text);
    expect(readMedalBook()).toEqual(empty);
  }
  localStorage.setItem(MEDALS_KEY, JSON.stringify({ version: 1, byMatch: { m1: ["double", "flying", 7], m2: ["flying"] } }));
  expect(readMedalBook()).toEqual({ byMatch: { m1: ["double"] } });

  const throwing = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("full"); } } as unknown as Storage;
  expect(readMedalBook(throwing)).toEqual(empty);
  expect(() => saveMedalBook(recordMedals(empty, "m", ["long"]), throwing)).not.toThrow();
  expect(readMedalBook(null)).toEqual(empty);

  // Recording a medal never touches the saved profile.
  seed(rec("a"), rec("b", { outcome: "lost", reason: "wrecked" }));
  const profileText = localStorage.getItem(PROFILE_KEY);
  saveMedalBook(recordMedals(readMedalBook(), "c", ["trap", "close"]));
  expect(localStorage.getItem(PROFILE_KEY)).toBe(profileText);
  expect(localStorage.getItem(MEDALS_KEY)).not.toBeNull();
});

it("WRECK-T58: nextGoal offers the next medal not yet earned once the player has earned one", async () => {
  const won = rec("now");
  const all = wonEverywhere(6000);
  const full = profileOf(...all.slice(1), won);
  const none = new Set<Medal>();

  // No medal earned: the same as the three-argument call.
  expect(nextGoal(full, won, TOUR, none)).toEqual(nextGoal(full, won, TOUR));
  expect(nextGoal(full, won, TOUR)).toEqual({ kind: "best", ticks: 6000, newBest: true });
  // One medal earned: the first medal of the order that is not earned.
  expect(nextGoal(full, won, TOUR, new Set<Medal>(["double"]))).toEqual({ kind: "medal", medal: "long" });
  expect(nextGoal(full, won, TOUR, new Set<Medal>(["long"]))).toEqual({ kind: "medal", medal: "double" });
  // Every medal earned: back to the best time.
  expect(nextGoal(full, won, TOUR, new Set<Medal>(MEDAL_ORDER))).toEqual({ kind: "best", ticks: 6000, newBest: true });
  // A tour win with cities still to win offers the city first.
  const early = profileOf(won);
  expect(nextGoal(early, won, TOUR, new Set<Medal>(["double"]))).toEqual({ kind: "city", place: TOUR[1] });
  // A place with no tour name and a record with no level still give nothing.
  const custom = rec("now", { passport: null });
  expect(nextGoal(profileOf(custom), custom, TOUR, new Set<Medal>(["double"]))).toBeNull();

  // On the results the offer follows the device's book: a medal another tab earns is no longer offered.
  await anotherTabEarnsTheOfferedMedal();
});

it("WRECK-T58: the results name a medal earned for the first time and not one earned before", async () => {
  await startMatch();
  const first = winUntouched();
  expect(first.getByText("New medal: Hardly a scratch")).toBeTruthy();
  expect(Object.keys(savedBook()!.byMatch)).toHaveLength(1);
  expect(Object.values(savedBook()!.byMatch)).toEqual([["untouched"]]);
  // Redrawing the results records nothing more.
  act(() => { vi.advanceTimersByTime(160); });
  expect(Object.keys(savedBook()!.byMatch)).toHaveLength(1);

  // A second such match is not a new medal, and has its own entry.
  fireEvent.click(first.getByRole("button", { name: "Restart" }));
  expect(screen.queryByRole("dialog", { name: "Match results" })).toBeNull();
  const second = winUntouched(6100);
  expect(second.queryByText(/^New medal/)).toBeNull();
  expect(Object.keys(savedBook()!.byMatch)).toHaveLength(2);
  expect(earnedMedals(readMedalBook())).toEqual(new Set(["untouched"]));
});

async function anotherTabEarnsTheOfferedMedal() {
  seed(...wonEverywhere(6000));
  await startMatch();
  const won = winUntouched();
  expect(won.getByText("New medal: Hardly a scratch")).toBeTruthy();
  expect(won.getByText("Next medal: Double wreck — two wrecks in a row")).toBeTruthy();
  expect(actions()[0]).toBe("Go for Double wreck");

  // A second tab wins Double wreck: the first tab's results stop offering it.
  const book = readMedalBook();
  saveMedalBook(recordMedals(book, "other-tab", ["double"]));
  act(() => { window.dispatchEvent(new StorageEvent("storage", { key: "unrelated" })); });
  expect(actions()[0]).toBe("Go for Double wreck");
  act(() => { window.dispatchEvent(new StorageEvent("storage", { key: MEDALS_KEY })); });
  expect(results().queryByText(/^Next medal: Double wreck/)).toBeNull();
  expect(results().getByText(new RegExp(`^Next medal: ${MEDALS.long.name} — `))).toBeTruthy();
  expect(actions()[0]).toBe(`Go for ${MEDALS.long.name}`);
  // This match's own first-time notice stays, and it is still one entry for the match.
  expect(results().getByText("New medal: Hardly a scratch")).toBeTruthy();
  expect(Object.keys(savedBook()!.byMatch)).toHaveLength(2);
}

it("WRECK-T58: Go for <medal> on the results restarts the same match", async () => {
  seed(...wonEverywhere(6000));
  saveMedalBook(recordMedals(readMedalBook(), "old", ["untouched"]));
  await startMatch();
  const original = currentMatch();

  const won = winUntouched();
  expect(won.getByText("Next medal: Double wreck — two wrecks in a row")).toBeTruthy();
  expect(won.queryByText(/^New medal/)).toBeNull();
  expect(actions()[0]).toBe("Go for Double wreck");
  // Nothing starts until the press.
  expect(createMatch).toHaveBeenCalledTimes(1);

  fireEvent.click(won.getByRole("button", { name: "Go for Double wreck" }));
  expect(currentMatch()).toBe(original);
  expect(createMatch).toHaveBeenCalledTimes(1);
  expect(currentMatch().snapshot()).toMatchObject({ tick: 0, match: { status: "running" } });
  expect(screen.queryByRole("dialog", { name: "Match results" })).toBeNull();
});
