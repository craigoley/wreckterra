import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import cityFile from "../../public/maps/midtown/city.json";
import App from "../../src/App";
import { parseCity } from "../../src/maps/midtown";
import type { LiveCityOutcome } from "../../src/maps/tile-city";
import { nextGoal } from "../../src/progress/next-goal";
import { decodeProfile, PROFILE_FORMAT, PROFILE_KEY, type MatchRecord, type Profile } from "../../src/progress/profile";
import { createCityMatch } from "../../src/sim/combat";
import type { CombatAuthority } from "../../src/sim/contracts";
import { NOMINATIM_ATTRIBUTION, type PlaceSearch } from "../../src/ui/place-search";
import { formatRaceTime } from "../../src/ui/challenge";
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
const [MIDTOWN, CHICAGO, SAN_FRANCISCO, TOKYO] = TOUR as [string, string, string, string];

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

function seed(...matches: MatchRecord[]) {
  localStorage.setItem(PROFILE_KEY, JSON.stringify({ format: PROFILE_FORMAT, version: 2, matches }));
}

const wonEverywhere = (ticks: number, prefix = "won") => TOUR.map((name, index) => rec(`${prefix}-${index}`, { passport: name, ticks }));

function openApp(search = "", placeSearch?: PlaceSearch) {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  vi.stubGlobal("WebGL2RenderingContext", class {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ getExtension: () => null } as never);
  window.history.replaceState({}, "", `/${search}`);
  const loadCity = vi.fn(async (_point: { lat: number; lon: number }): Promise<LiveCityOutcome> => ({ ok: true, city, from: "cache", stats: null, notes: [] }));
  render(<App loadCity={loadCity} search={placeSearch} createMap={map} />);
  return loadCity;
}

async function pressPlay() {
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Play" })); });
}

function advanceFrames() {
  act(() => { vi.advanceTimersByTime(160); });
}

function finish(status: "won" | "lost", ticks: number) {
  outcomes.set(currentMatch(), { status, ticks });
  advanceFrames();
  return results();
}

function savedMatches() {
  const decoded = decodeProfile(localStorage.getItem(PROFILE_KEY) ?? "");
  if (!decoded.ok) throw new Error(decoded.detail);
  return decoded.profile.matches;
}

/** The buttons of the results, in order. */
const actions = () => [...document.querySelectorAll(".results-actions button")].map((button) => button.textContent);

it("WRECK-T55: nextGoal offers the next unwon tour city after a tour win and the player's best time otherwise", async () => {
  // A tour win with cities still to win names the first of them (the profile already holds the win).
  const win = rec("now", { passport: TOKYO });
  expect(nextGoal(profileOf(win), win, TOUR)).toEqual({ kind: "city", place: MIDTOWN });
  const second = rec("now", { passport: CHICAGO });
  expect(nextGoal(profileOf(rec("m", { passport: MIDTOWN }), second), second, TOUR)).toEqual({ kind: "city", place: SAN_FRANCISCO });

  // Every city won: a win is a best, and a new one only when faster than every earlier win with this car and level.
  const all = wonEverywhere(6000);
  const first = rec("now", { ticks: 6000, passport: MIDTOWN });
  expect(nextGoal(profileOf(...all.slice(1), first), first, TOUR)).toEqual({ kind: "best", ticks: 6000, newBest: true });
  const earlier = rec("earlier", { ticks: 5000 });
  const slower = rec("now", { ticks: 5500 });
  expect(nextGoal(profileOf(...all.slice(1), earlier, slower), slower, TOUR)).toEqual({ kind: "best", ticks: 5000, newBest: false });
  const tied = rec("now", { ticks: 5000 });
  expect(nextGoal(profileOf(...all.slice(1), earlier, tied), tied, TOUR)).toEqual({ kind: "best", ticks: 5000, newBest: false });
  const faster = rec("now", { ticks: 4000 });
  const full = profileOf(...all.slice(1), earlier, rec("other", { ticks: 5200 }), faster);
  expect(nextGoal(full, faster, TOUR)).toEqual({ kind: "best", ticks: 4000, newBest: true });

  // Earlier wins in another car, on another level, at another city, with no level, or with this very id are ignored.
  const ignored = [
    rec("car", { vehicle: "voltage", ticks: 100 }),
    rec("level", { difficulty: "hard", ticks: 100 }),
    rec("city", { passport: TOKYO, ticks: 100 }),
    rec("legacy", { difficulty: null, ticks: 100 }),
    rec("lost", { outcome: "lost", reason: "wrecked", ticks: 100 }),
    rec("now", { ticks: 100 }),
  ];
  const mine = rec("now", { ticks: 4000 });
  const base = profileOf(...all.slice(1), ...ignored.slice(0, 5), mine);
  expect(nextGoal(base, mine, TOUR)).toEqual({ kind: "best", ticks: 4000, newBest: true });
  expect(nextGoal(profileOf(...all.slice(1), ...ignored.slice(0, 5), earlier, mine), mine, TOUR)).toEqual({ kind: "best", ticks: 4000, newBest: true });
  const sameId = rec("now", { ticks: 4000 });
  expect(nextGoal(profileOf(...all.slice(1), ignored[5]!), sameId, TOUR)).toEqual({ kind: "best", ticks: 4000, newBest: true });

  // A loss with an earlier win gives that win's time; a loss with none gives nothing.
  const loss = rec("now", { outcome: "lost", reason: "wrecked", ticks: 900 });
  expect(nextGoal(profileOf(...all.slice(1), earlier, rec("slow", { ticks: 7000 }), loss), loss, TOUR)).toEqual({ kind: "best", ticks: 5000, newBest: false });
  expect(nextGoal(profileOf(...all.slice(1), loss), loss, TOUR)).toBeNull();
  // A loss never names a city, even with cities still to win.
  expect(nextGoal(profileOf(loss), loss, TOUR)).toBeNull();

  // A place with no tour name and a record with no level give nothing.
  const custom = rec("now", { passport: null });
  expect(nextGoal(profileOf(custom), custom, TOUR)).toBeNull();
  const noLevel = rec("now", { difficulty: null });
  expect(nextGoal(profileOf(noLevel), noLevel, TOUR)).toBeNull();

  // The profile passed in is not changed.
  const profile = profileOf(...all.slice(1), earlier, mine);
  const before = JSON.stringify(profile);
  nextGoal(profile, mine, TOUR);
  expect(JSON.stringify(profile)).toBe(before);

  // The offer follows the saved profile on screen: a win saved from another tab moves it with the reward line.
  const otherTab = async (extra: MatchRecord) => {
    seed(...savedMatches(), extra);
    await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key: PROFILE_KEY })); });
  };
  openApp();
  fireEvent.click(screen.getByRole("radio", { name: /Normal/ }));
  fireEvent.click(screen.getByRole("button", { name: /Rivet/ }));
  await pressPlay();
  const won = finish("won", 6000);
  expect(actions()[0]).toBe(`Play ${CHICAGO}`);
  expect(won.getByText(`Next on the World Tour: ${CHICAGO}`)).toBeTruthy();
  await otherTab(rec("other-tab", { passport: CHICAGO, ticks: 6100 }));
  expect(won.getByText(`Next on the World Tour: ${SAN_FRANCISCO}`)).toBeTruthy();
  expect(actions()[0]).toBe(`Play ${SAN_FRANCISCO}`);
  expect(won.queryByRole("button", { name: `Play ${CHICAGO}` })).toBeNull();
  cleanup();
  createMatch.mockClear();
  localStorage.clear();

  // The same for a best time: another tab saves a faster win here, and the time to beat follows it.
  seed(...wonEverywhere(6000));
  openApp();
  fireEvent.click(screen.getByRole("radio", { name: /Normal/ }));
  fireEvent.click(screen.getByRole("button", { name: /Rivet/ }));
  await pressPlay();
  const slow = finish("won", 7200);
  expect(slow.getByText(`Your best here: ${formatRaceTime(6000)}`)).toBeTruthy();
  expect(actions()[0]).toBe(`Beat ${formatRaceTime(6000)}`);
  await otherTab(rec("faster-tab", { ticks: 5000 }));
  expect(slow.getByText(`Your best here: ${formatRaceTime(5000)}`)).toBeTruthy();
  expect(actions()[0]).toBe(`Beat ${formatRaceTime(5000)}`);
});

it("WRECK-T55: Play <city> on the results starts that tour city with the same car and level", async () => {
  const loadCity = openApp();
  fireEvent.click(screen.getByRole("radio", { name: /Normal/ }));
  fireEvent.click(screen.getByRole("button", { name: /Rivet/ }));
  await pressPlay();
  expect(createMatch).toHaveBeenCalledTimes(1);

  const won = finish("won", 6000);
  expect(actions()[0]).toBe(`Play ${CHICAGO}`);
  expect(won.queryByText(/^Your best here|^New best here/)).toBeNull();
  expect(won.getByText(`Next on the World Tour: ${CHICAGO}`)).toBeTruthy();
  // Nothing starts until the press.
  expect(createMatch).toHaveBeenCalledTimes(1);
  expect(loadCity).toHaveBeenCalledTimes(1);

  await act(async () => { fireEvent.click(won.getByRole("button", { name: `Play ${CHICAGO}` })); });
  expect(loadCity).toHaveBeenCalledTimes(2);
  expect(loadCity.mock.calls[1]![0]).toEqual({ lat: SUGGESTED_PLACES[1]!.lat, lon: SUGGESTED_PLACES[1]!.lon });
  expect(createMatch).toHaveBeenCalledTimes(2);
  expect(createMatch.mock.calls[1]![1]).toMatchObject({ playerVehicle: "rivet", difficulty: "normal" });
  expect(currentMatch().snapshot()).toMatchObject({ tick: 0, match: { status: "running", difficulty: "normal" } });
  expect(screen.getByRole("banner").textContent).toContain(CHICAGO);
  expect(screen.queryByRole("dialog", { name: "Match results" })).toBeNull();
  // The first match's result was saved once, and starting the next one added nothing.
  expect(savedMatches()).toHaveLength(1);
});

it("WRECK-T55: Beat <time> restarts the same match and names a new best", async () => {
  seed(...wonEverywhere(6000));
  openApp();
  fireEvent.click(screen.getByRole("radio", { name: /Normal/ }));
  fireEvent.click(screen.getByRole("button", { name: /Rivet/ }));
  await pressPlay();
  const original = currentMatch();

  // A slower win than the saved 1:40.0 shows that time as the one to beat.
  const slow = finish("won", 7200);
  expect(slow.getByText("Your best here: 1:40.0")).toBeTruthy();
  expect(slow.queryByText(/^New best here/)).toBeNull();
  expect(actions()[0]).toBe("Beat 1:40.0");
  expect(slow.queryByRole("button", { name: /^Play / })).toBeNull();
  fireEvent.click(slow.getByRole("button", { name: "Beat 1:40.0" }));
  expect(currentMatch()).toBe(original);
  expect(createMatch).toHaveBeenCalledTimes(1);
  expect(currentMatch().snapshot()).toMatchObject({ tick: 0, match: { status: "running" } });
  expect(screen.queryByRole("dialog", { name: "Match results" })).toBeNull();

  // A win faster than every earlier one is a new best.
  const fast = finish("won", 5400);
  expect(fast.getByText("New best here: 1:30.0")).toBeTruthy();
  expect(actions()[0]).toBe("Beat 1:30.0");
  expect(savedMatches()).toHaveLength(6);
});

it("WRECK-T55: training, an accepted challenge and a place with no tour name offer no next goal", async () => {
  const offersNothing = () => {
    expect(document.querySelector(".results-best")).toBeNull();
    expect(actions().filter((label) => label!.startsWith("Play ") || label!.startsWith("Beat "))).toEqual([]);
  };
  seed(...wonEverywhere(6000).slice(1));

  // Training records nothing and offers nothing.
  openApp();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Training" })); });
  expect(createMatch.mock.calls.at(-1)![1]).toMatchObject({ training: true });
  finish("won", 3000);
  offersNothing();
  expect(savedMatches()).toHaveLength(3);
  cleanup();
  createMatch.mockClear();

  // An accepted challenge keeps its own comparison and nothing else.
  const shibuya = SUGGESTED_PLACES[3]!;
  const link = `?${new URLSearchParams({ challenge: "1", place: shibuya.name, lat: String(shibuya.lat), lon: String(shibuya.lon), car: "rivet", level: "normal", t: "6150" })}`;
  openApp(link);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Accept" })); });
  const challenged = finish("won", 6000);
  expect(challenged.getByText("Challenge time 1:42.5")).toBeTruthy();
  offersNothing();
  expect(savedMatches()).toHaveLength(4);
  cleanup();
  createMatch.mockClear();

  // A place with no tour name: a searched place offers nothing, even after a win.
  const paris = { name: "Paris, France", lat: 48.8566, lon: 2.3522 };
  const placeSearch: PlaceSearch = { attribution: NOMINATIM_ATTRIBUTION, search: vi.fn(async () => ({ ok: true as const, places: [paris] })) };
  openApp("", placeSearch);
  fireEvent.change(screen.getByLabelText("Search for a place"), { target: { value: "Paris" } });
  fireEvent.submit(screen.getByRole("search"));
  fireEvent.click(await screen.findByRole("button", { name: paris.name }));
  await pressPlay();
  finish("won", 6000);
  offersNothing();
  expect(savedMatches()).toHaveLength(5);
  expect(savedMatches().at(-1)).toMatchObject({ passport: null, outcome: "won" });
  expect(TOUR).toHaveLength(4);
});

