import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import cityFile from "../../public/maps/midtown/city.json";
import App from "../../src/App";
import { parseCity } from "../../src/maps/midtown";
import type { LiveCityOutcome } from "../../src/maps/tile-city";
import { decodeProfile, PROFILE_KEY } from "../../src/progress/profile";
import { createCityMatch, MATCH_TICKS } from "../../src/sim/combat";
import type { CombatAuthority } from "../../src/sim/contracts";
import { challengeUrl, compareTimes, formatRaceTime, readChallenge, shareChallenge } from "../../src/ui/challenge";
import { DIFFICULTY_KEY, type MapFactory } from "../../src/ui/StartScreen";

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

const SHIBUYA = { name: "Shibuya, Tokyo", lat: 35.6595, lon: 139.7005 };
const GOOD_SEARCH = `?${new URLSearchParams({ challenge: "1", place: SHIBUYA.name, lat: String(SHIBUYA.lat), lon: String(SHIBUYA.lon), car: "rivet", level: "hard", t: "6150" })}`;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  createMatch.mockClear();
  window.history.replaceState({}, "", "/");
  Reflect.deleteProperty(navigator, "share");
  Reflect.deleteProperty(navigator, "clipboard");
});

function openApp(search = "") {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  vi.stubGlobal("WebGL2RenderingContext", class {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ getExtension: () => null } as never);
  window.history.replaceState({}, "", `/${search}`);
  const loadCity = vi.fn(async (_point: { lat: number; lon: number }): Promise<LiveCityOutcome> => ({ ok: true, city, from: "cache", stats: null, notes: [] }));
  render(<App loadCity={loadCity} createMap={map} />);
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

function setNavigator(members: Record<string, unknown>) {
  for (const [name, value] of Object.entries(members)) Object.defineProperty(navigator, name, { configurable: true, value });
}

it("WRECK-T39: a won match offers a challenge link that holds the match and its time", async () => {
  openApp();
  fireEvent.click(screen.getByRole("radio", { name: /Hard/ }));
  fireEvent.click(screen.getByRole("button", { name: /Rivet/ }));
  fireEvent.click(screen.getByRole("button", { name: SHIBUYA.name }));
  await pressPlay();

  const shares: { title?: string; text?: string; url?: string }[] = [];
  setNavigator({ share: vi.fn(async (data: { url?: string }) => { shares.push(data); }) });
  let won = finish("won", 6150);
  expect(won.getByText("Your time 1:42.5")).toBeTruthy();
  expect(won.getByText(`The link shows ${SHIBUYA.name} on the map.`)).toBeTruthy();
  await act(async () => { fireEvent.click(won.getByRole("button", { name: "Challenge a friend" })); });
  expect(shares).toHaveLength(1);
  expect(readChallenge(new URL(shares[0]!.url!).search)).toEqual({ place: SHIBUYA, vehicle: "rivet", difficulty: "hard", ticks: 6150 });

  // No share sheet, but a clipboard: the link is copied.
  const writeText = vi.fn(async (_text: string) => undefined);
  Reflect.deleteProperty(navigator, "share");
  setNavigator({ clipboard: { writeText } });
  fireEvent.click(results().getByRole("button", { name: "Restart" }));
  won = finish("won", 6000);
  await act(async () => { fireEvent.click(won.getByRole("button", { name: "Challenge a friend" })); });
  expect(won.getByText("Link copied")).toBeTruthy();
  expect(readChallenge(new URL(writeText.mock.calls[0]![0]).search)).toMatchObject({ vehicle: "rivet", difficulty: "hard", ticks: 6000 });

  // Neither: the link is shown to copy by hand.
  Reflect.deleteProperty(navigator, "clipboard");
  fireEvent.click(results().getByRole("button", { name: "Restart" }));
  won = finish("won", 5000);
  await act(async () => { fireEvent.click(won.getByRole("button", { name: "Challenge a friend" })); });
  const box = won.getByRole<HTMLInputElement>("textbox", { name: "Challenge link" });
  expect(box.readOnly).toBe(true);
  expect(readChallenge(new URL(box.value).search)).toMatchObject({ ticks: 5000 });

  // A loss has no time, so it offers no challenge.
  fireEvent.click(results().getByRole("button", { name: "Restart" }));
  expect(finish("lost", 3000).queryByRole("button", { name: "Challenge a friend" })).toBeNull();

  // A training run earns nothing and offers none.
  fireEvent.click(results().getByRole("button", { name: "Change place" }));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Training" })); });
  expect(createMatch.mock.calls.at(-1)![1]).toMatchObject({ training: true });
  const trained = finish("won", 3000);
  expect(trained.queryByRole("button", { name: "Challenge a friend" })).toBeNull();
  expect(trained.queryByText(/^Your time/)).toBeNull();
});

it("WRECK-T39: a challenge link shows the time to beat and starts only from Accept", async () => {
  const loadCity = openApp(GOOD_SEARCH);
  const card = within(screen.getByRole("region", { name: "Challenge" }));
  expect(card.getByText("Challenge: beat 1:42.5 at Shibuya, Tokyo in Rivet on Hard")).toBeTruthy();
  expect(loadCity).not.toHaveBeenCalled();
  expect(createMatch).not.toHaveBeenCalled();
  expect(localStorage.getItem(DIFFICULTY_KEY)).toBeNull();

  fireEvent.click(card.getByRole("button", { name: "Not now" }));
  expect(screen.queryByRole("region", { name: "Challenge" })).toBeNull();
  expect(loadCity).not.toHaveBeenCalled();
  expect(createMatch).not.toHaveBeenCalled();
  expect(localStorage.getItem(DIFFICULTY_KEY)).toBeNull();

  cleanup();
  const accepting = openApp(GOOD_SEARCH);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Accept" })); });
  expect(accepting).toHaveBeenCalledTimes(1);
  expect(accepting.mock.calls[0]![0]).toEqual({ lat: SHIBUYA.lat, lon: SHIBUYA.lon });
  expect(createMatch).toHaveBeenCalledTimes(1);
  expect(createMatch.mock.calls[0]![1]).toMatchObject({ playerVehicle: "rivet", difficulty: "hard" });
  expect(currentMatch().snapshot().match).toMatchObject({ status: "running", difficulty: "hard" });
  expect(localStorage.getItem(DIFFICULTY_KEY)).toBe("hard");
});

it("WRECK-T39: a broken or tampered challenge link is refused and the start screen works as before", async () => {
  const good = new URLSearchParams(GOOD_SEARCH);
  const edited = (name: string, value: string) => {
    const next = new URLSearchParams(good);
    next.set(name, value);
    return `?${next}`;
  };
  const tampered = [
    edited("lat", "abc"), edited("lat", ""), edited("lat", "91"), edited("lon", "200"), edited("car", "tank"), edited("car", "constructor"),
    edited("level", "insane"), edited("t", "0"), edited("t", String(MATCH_TICKS + 1)), edited("t", "1.5"), edited("t", "-3"),
  ];
  for (const search of tampered) expect(readChallenge(search), search).toBe("invalid");
  expect(readChallenge("")).toBeNull();
  expect(readChallenge("?place=Shibuya")).toBeNull();
  expect(readChallenge(edited("t", String(MATCH_TICKS)))).toMatchObject({ ticks: MATCH_TICKS });
  // A missing, empty or over-long name becomes the point's own description.
  expect(readChallenge(edited("place", ""))).toMatchObject({ place: { name: "Dropped pin (35.6595, 139.7005)" } });
  expect(readChallenge(edited("place", "x".repeat(81)))).toMatchObject({ place: { name: "Dropped pin (35.6595, 139.7005)" } });

  const loadCity = openApp(edited("car", "tank"));
  expect(screen.getByText("This challenge link could not be read.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
  expect(loadCity).not.toHaveBeenCalled();
  await pressPlay();
  expect(loadCity).toHaveBeenCalledTimes(1);
  expect(createMatch).toHaveBeenCalledTimes(1);

  cleanup();
  openApp(edited("place", "<img src=x onerror=alert(1)>"));
  const card = screen.getByRole("region", { name: "Challenge" });
  expect(card.textContent).toContain("at <img src=x onerror=alert(1)> in Rivet");
  expect(card.querySelector("img")).toBeNull();
});

it("WRECK-T39: the results screen compares the player's time with the challenge", async () => {
  openApp(GOOD_SEARCH);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Accept" })); });

  let dialog = finish("won", 6000);
  expect(dialog.getByText("Challenge time 1:42.5")).toBeTruthy();
  expect(dialog.getByText("Your time 1:40.0 · Beaten")).toBeTruthy();
  // The same result drawn again is not rewarded again.
  advanceFrames();
  advanceFrames();
  expect(savedMatches()).toHaveLength(1);

  fireEvent.click(dialog.getByRole("button", { name: "Restart" }));
  dialog = finish("won", 7000);
  expect(dialog.getByText("Challenge time 1:42.5")).toBeTruthy();
  expect(dialog.getByText("Your time 1:56.6 · Not beaten")).toBeTruthy();

  fireEvent.click(dialog.getByRole("button", { name: "Restart" }));
  expect(finish("won", 6150).getByText("Your time 1:42.5 · Tied")).toBeTruthy();

  fireEvent.click(results().getByRole("button", { name: "Restart" }));
  dialog = finish("lost", 3000);
  expect(dialog.getByText("Challenge time 1:42.5")).toBeTruthy();
  expect(dialog.queryByText(/^Your time/)).toBeNull();
  expect(savedMatches()).toHaveLength(4);

  // Another place is another match: nothing to compare.
  fireEvent.click(dialog.getByRole("button", { name: "Change place" }));
  fireEvent.click(screen.getByRole("button", { name: "Downtown San Francisco" }));
  await pressPlay();
  dialog = finish("won", 5000);
  expect(dialog.queryByText(/^Challenge time/)).toBeNull();
  expect(dialog.getByText("Your time 1:23.3")).toBeTruthy();
});

it("WRECK-T39: the link helpers write exact ticks and share, copy or hand over the link", async () => {
  const url = challengeUrl("https://example.test/play/?old=1#top", { place: SHIBUYA, vehicle: "voltage", difficulty: "easy", ticks: 4321 });
  expect(url.startsWith("https://example.test/play/?challenge=1&")).toBe(true);
  expect(url).not.toContain("old=1");
  expect(readChallenge(new URL(url).search)).toEqual({ place: SHIBUYA, vehicle: "voltage", difficulty: "easy", ticks: 4321 });
  expect(formatRaceTime(6150)).toBe("1:42.5");
  expect(formatRaceTime(59)).toBe("0:00.9");
  expect(compareTimes(1, 2)).toBe("beaten");
  expect(compareTimes(3, 2)).toBe("not-beaten");
  expect(compareTimes(2, 2)).toBe("tied");

  const writeText = vi.fn(async (_text: string) => undefined);
  const abort = Object.assign(new Error("cancelled"), { name: "AbortError" });
  expect(await shareChallenge(url, "hi", { share: async () => { throw abort; } })).toBe("shared");
  expect(await shareChallenge(url, "hi", { share: async () => { throw new Error("no"); }, clipboard: { writeText } })).toBe("copied");
  expect(await shareChallenge(url, "hi", { clipboard: { writeText: async () => { throw new Error("denied"); } } })).toBe("manual");
  expect(await shareChallenge(url, "hi", {})).toBe("manual");
});
