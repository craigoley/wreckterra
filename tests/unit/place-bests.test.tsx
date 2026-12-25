import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import cityFile from "../../public/maps/midtown/city.json";
import App from "../../src/App";
import { cityCacheKey } from "../../src/maps/city-cache";
import { parseCity } from "../../src/maps/midtown";
import type { LiveCityOutcome } from "../../src/maps/tile-city";
import { MEDALS_KEY, recordMedals, saveMedalBook } from "../../src/progress/medals";
import { nextGoal } from "../../src/progress/next-goal";
import {
  MAX_PLACE_WINS, PLACE_BESTS_KEY, placeWins, readPlaceBook, recordPlaceWin, savePlaceBook, type PlaceBook, type PlaceWin,
} from "../../src/progress/place-bests";
import { PROFILE_FORMAT, PROFILE_KEY, type MatchRecord, type Profile } from "../../src/progress/profile";
import { createCityMatch } from "../../src/sim/combat";
import type { CombatAuthority } from "../../src/sim/contracts";
import { formatRaceTime } from "../../src/ui/challenge";
import { NOMINATIM_ATTRIBUTION, type PlaceSearch } from "../../src/ui/place-search";
import { SUGGESTED_PLACES, type MapFactory } from "../../src/ui/StartScreen";

const outcomes = new WeakMap<CombatAuthority, { status: "won" | "lost"; ticks: number }>();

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
        restart() {
          outcomes.delete(match);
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
const PARIS = { name: "Paris, France", lat: 48.8566, lon: 2.3522 };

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
  return { id, vehicle: "rivet", outcome: "won", reason: "last-car-running", ticks: 6000, difficulty: "normal", passport: null, testDrive: false, verified: false, ...over };
}

const profileOf = (...matches: MatchRecord[]): Profile => ({ matches });
const win = (over: Partial<PlaceWin> = {}): PlaceWin => ({ place: cityCacheKey(PARIS), vehicle: "rivet", difficulty: "normal", ticks: 6000, ...over });

function openApp(search = "") {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  vi.stubGlobal("WebGL2RenderingContext", class {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ getExtension: () => null } as never);
  window.history.replaceState({}, "", `/${search}`);
  const loadCity = vi.fn(async (_point: { lat: number; lon: number }): Promise<LiveCityOutcome> => ({ ok: true, city, from: "cache", stats: null, notes: [] }));
  const placeSearch: PlaceSearch = { attribution: NOMINATIM_ATTRIBUTION, search: vi.fn(async () => ({ ok: true as const, places: [PARIS] })) };
  render(<App loadCity={loadCity} search={placeSearch} createMap={map} />);
  return loadCity;
}

async function pickParis() {
  fireEvent.change(screen.getByLabelText("Search for a place"), { target: { value: "Paris" } });
  fireEvent.submit(screen.getByRole("search"));
  fireEvent.click(await screen.findByRole("button", { name: PARIS.name }));
  fireEvent.click(screen.getByRole("radio", { name: /Normal/ }));
  fireEvent.click(screen.getByRole("button", { name: /Rivet/ }));
}

async function pressPlay() {
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Play" })); });
}

function finish(status: "won" | "lost", ticks: number) {
  outcomes.set(currentMatch(), { status, ticks });
  act(() => { vi.advanceTimersByTime(160); });
  return results();
}

const actions = () => [...document.querySelectorAll(".results-actions button")].map((button) => button.textContent);
const savedBook = () => readPlaceBook();

it("WRECK-T60: the place book keeps each win once under its rounded place and reads back after a reload", () => {
  const empty: PlaceBook = { byMatch: {} };
  const one = recordPlaceWin(empty, "a", win());
  expect(Object.keys(one.byMatch)).toEqual(["a"]);
  // The same match again gives the same book, and the input is not changed.
  expect(recordPlaceWin(one, "a", win({ ticks: 1 }))).toBe(one);
  expect(empty.byMatch).toEqual({});

  // Two picks within the same rounded point share one place, whatever their names.
  expect(cityCacheKey({ lat: 48.85661, lon: 2.35224 })).toBe(cityCacheKey(PARIS));
  const key = cityCacheKey(PARIS);
  let book = recordPlaceWin(one, "b", win({ place: cityCacheKey({ lat: 48.8574, lon: 2.3517 }), ticks: 5000 }));
  book = recordPlaceWin(book, "c", win({ vehicle: "voltage", ticks: 100 }));
  book = recordPlaceWin(book, "d", win({ difficulty: "hard", ticks: 100 }));
  book = recordPlaceWin(book, "e", win({ place: cityCacheKey({ lat: 10, lon: 10 }), ticks: 100 }));
  expect(placeWins(book, key, "rivet", "normal", "zzz").sort()).toEqual([5000, 6000]);
  expect(placeWins(book, key, "rivet", "normal", "b")).toEqual([6000]);
  expect(placeWins(book, key, "rivet", "easy", "zzz")).toEqual([]);

  // Past the cap the fastest win of each place, car and level stays.
  let full: PlaceBook = recordPlaceWin(empty, "fastest", win({ ticks: 1000 }));
  for (let index = 0; index < MAX_PLACE_WINS + 5; index += 1) full = recordPlaceWin(full, `m${index}`, win({ ticks: 9000 + index }));
  expect(Object.keys(full.byMatch)).toHaveLength(MAX_PLACE_WINS);
  expect(full.byMatch["fastest"]).toBeDefined();
  expect(full.byMatch["m0"]).toBeUndefined();
  expect(full.byMatch[`m${MAX_PLACE_WINS + 4}`]).toBeDefined();

  // The saved book reads back equal.
  savePlaceBook(book);
  expect(JSON.parse(localStorage.getItem(PLACE_BESTS_KEY)!)).toMatchObject({ version: 1 });
  expect(readPlaceBook()).toEqual(book);
});

it("WRECK-T60: a garbled or missing place book reads as empty and leaves the profile and medal book alone", () => {
  expect(readPlaceBook().byMatch).toEqual({});
  localStorage.setItem(PLACE_BESTS_KEY, "{not json");
  expect(readPlaceBook().byMatch).toEqual({});
  localStorage.setItem(PLACE_BESTS_KEY, JSON.stringify({ version: 1, byMatch: [1] }));
  expect(readPlaceBook().byMatch).toEqual({});
  const good = win();
  localStorage.setItem(PLACE_BESTS_KEY, JSON.stringify({
    version: 1,
    byMatch: {
      ok: good,
      car: { ...good, vehicle: "tractor" },
      level: { ...good, difficulty: "insane" },
      zero: { ...good, ticks: 0 },
      half: { ...good, ticks: 10.5 },
      text: { ...good, ticks: "9" },
      nothing: null,
    },
  }));
  expect(readPlaceBook().byMatch).toEqual({ ok: good });
  const throwing = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } } as unknown as Storage;
  expect(readPlaceBook(throwing).byMatch).toEqual({});
  expect(() => savePlaceBook({ byMatch: { x: good } }, throwing)).not.toThrow();

  // Recording and saving a win touches no other key.
  localStorage.clear();
  localStorage.setItem(PROFILE_KEY, JSON.stringify({ format: PROFILE_FORMAT, version: 2, matches: [rec("p")] }));
  saveMedalBook(recordMedals({ byMatch: {} }, "p", ["double"]));
  const profileText = localStorage.getItem(PROFILE_KEY);
  const medalText = localStorage.getItem(MEDALS_KEY);
  savePlaceBook(recordPlaceWin(readPlaceBook(), "q", good));
  expect(localStorage.getItem(PROFILE_KEY)).toBe(profileText);
  expect(localStorage.getItem(MEDALS_KEY)).toBe(medalText);
});

it("WRECK-T60: nextGoal offers a medal or the player's own best time at a place with no tour name", () => {
  const now = rec("now", { ticks: 6000 });
  const profile = profileOf(now);
  // A first win is a new best, and a win never offers a tour city here.
  expect(nextGoal(profile, now, TOUR, new Set(), [])).toEqual({ kind: "best", ticks: 6000, newBest: true });
  const faster = rec("now", { ticks: 4000 });
  expect(nextGoal(profileOf(faster), faster, TOUR, new Set(), [5000, 7000])).toEqual({ kind: "best", ticks: 4000, newBest: true });
  const slower = rec("now", { ticks: 5500 });
  expect(nextGoal(profileOf(slower), slower, TOUR, new Set(), [5000, 7000])).toEqual({ kind: "best", ticks: 5000, newBest: false });
  const loss = rec("now", { outcome: "lost", reason: "wrecked", ticks: 900 });
  expect(nextGoal(profileOf(loss), loss, TOUR, new Set(), [5000])).toEqual({ kind: "best", ticks: 5000, newBest: false });
  expect(nextGoal(profileOf(loss), loss, TOUR, new Set(), [])).toBeNull();

  // With one medal earned, the next medal is offered.
  expect(nextGoal(profile, now, TOUR, new Set(["double"]), [])).toEqual({ kind: "medal", medal: "long" });
  // A record with no level gives nothing even with wins given.
  const noLevel = rec("now", { difficulty: null });
  expect(nextGoal(profileOf(noLevel), noLevel, TOUR, new Set(), [5000])).toBeNull();
  // Without placeWins the result equals today's: nothing at a place with no tour name.
  expect(nextGoal(profile, now, TOUR)).toBeNull();
  expect(nextGoal(profile, now, TOUR, new Set(["double"]))).toBeNull();
});

it("WRECK-T60: a win at a picked place shows the best time here and Beat <time> restarts it", async () => {
  openApp();
  await pickParis();
  await pressPlay();
  const first = finish("won", 6000);
  expect(first.getByText(`New best here: ${formatRaceTime(6000)}`)).toBeTruthy();
  expect(actions()[0]).toBe(`Beat ${formatRaceTime(6000)}`);
  expect(Object.keys(savedBook().byMatch)).toHaveLength(1);
  // Redrawing the results does not record it again.
  act(() => { vi.advanceTimersByTime(160); });
  expect(Object.keys(savedBook().byMatch)).toHaveLength(1);

  // After a reload a slower win shows the first time to beat.
  cleanup();
  createMatch.mockClear();
  openApp();
  await pickParis();
  await pressPlay();
  const original = currentMatch();
  const slow = finish("won", 7200);
  expect(slow.getByText(`Your best here: ${formatRaceTime(6000)}`)).toBeTruthy();
  expect(slow.queryByText(/^New best here/)).toBeNull();
  expect(actions()[0]).toBe(`Beat ${formatRaceTime(6000)}`);
  expect(Object.keys(savedBook().byMatch)).toHaveLength(2);
  const started = createMatch.mock.calls.length;
  fireEvent.click(slow.getByRole("button", { name: `Beat ${formatRaceTime(6000)}` }));
  expect(createMatch).toHaveBeenCalledTimes(started);
  expect(currentMatch()).toBe(original);
  expect(currentMatch().snapshot()).toMatchObject({ tick: 0, match: { status: "running" } });
  expect(screen.queryByRole("dialog", { name: "Match results" })).toBeNull();
  expect(screen.getByRole("banner").textContent).toContain(PARIS.name);

  // A loss at a place already won shows the best to beat, and records nothing.
  const lost = finish("lost", 800);
  expect(lost.getByText(`Your best here: ${formatRaceTime(6000)}`)).toBeTruthy();
  expect(Object.keys(savedBook().byMatch)).toHaveLength(2);
});

it("WRECK-T60: training and an accepted challenge still offer no next goal, at any place", async () => {
  const offersNothing = () => {
    expect(document.querySelector(".results-best")).toBeNull();
    expect(actions().filter((label) => /^(Play |Go for |Beat )/.test(label!))).toEqual([]);
  };
  // A medal earned makes a goal available everywhere else, so a leak would show.
  saveMedalBook(recordMedals({ byMatch: {} }, "earlier", ["double"]));

  // Training at the start screen's own place records nothing.
  openApp();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Training" })); });
  finish("won", 3000);
  offersNothing();
  expect(Object.keys(savedBook().byMatch)).toHaveLength(0);
  cleanup();
  createMatch.mockClear();

  // An accepted challenge at a tour city, then at a picked place.
  const challengeAt = (place: { name: string; lat: number; lon: number }) =>
    `?${new URLSearchParams({ challenge: "1", place: place.name, lat: String(place.lat), lon: String(place.lon), car: "rivet", level: "normal", t: "6150" })}`;
  for (const place of [SUGGESTED_PLACES[3]!, PARIS]) {
    openApp(challengeAt(place));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Accept" })); });
    const challenged = finish("won", 6000);
    expect(challenged.getByText("Challenge time 1:42.5")).toBeTruthy();
    offersNothing();
    cleanup();
    createMatch.mockClear();
  }
});
