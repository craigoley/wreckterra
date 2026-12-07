import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import cityFile from "../../public/maps/midtown/city.json";
import App from "../../src/App";
import { parseCity } from "../../src/maps/midtown";
import type { LiveCityOutcome } from "../../src/maps/tile-city";
import { decodeProfile, PROFILE_KEY } from "../../src/progress/profile";
import { createCityMatch } from "../../src/sim/combat";
import type { CombatAuthority } from "../../src/sim/contracts";
import { stepDifficulty } from "../../src/sim/difficulty";
import { DIFFICULTY_KEY, type MapFactory } from "../../src/ui/StartScreen";

const outcomes = new WeakMap<CombatAuthority, "won" | "lost">();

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
          const status = outcomes.get(match);
          if (!status) return snapshot;
          const reason = status === "won" ? "last-car-running" : "wrecked";
          return { ...snapshot, match: { ...snapshot.match, status, reason, endedTick: snapshot.tick } };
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

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  createMatch.mockClear();
});

async function playOnNormal() {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  vi.stubGlobal("WebGL2RenderingContext", class {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ getExtension: () => null } as never);
  const loadCity = vi.fn(async (): Promise<LiveCityOutcome> => ({ ok: true, city, from: "cache", stats: null, notes: [] }));
  render(<App loadCity={loadCity} createMap={map} />);
  fireEvent.click(screen.getByRole("radio", { name: /Normal/ }));
  fireEvent.click(screen.getByRole("button", { name: /Rivet/ }));
  await pressPlay();
  expect(currentMatch().snapshot().match).toMatchObject({ status: "running", difficulty: "normal" });
  return loadCity;
}

async function pressPlay() {
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Play" })); });
}

function advanceFrames() {
  act(() => { vi.advanceTimersByTime(160); });
}

function finish(status: "won" | "lost") {
  outcomes.set(currentMatch(), status);
  advanceFrames();
  return results();
}

function savedMatches() {
  const decoded = decodeProfile(localStorage.getItem(PROFILE_KEY) ?? "");
  if (!decoded.ok) throw new Error(decoded.detail);
  return decoded.profile.matches;
}

it("WRECK-T21: the level never changes without a press", async () => {
  await playOnNormal();
  for (let loss = 0; loss < 3; loss += 1) {
    finish("lost");
    advanceFrames();
    expect(results().getByText("Difficulty: Normal")).toBeTruthy();
    expect(localStorage.getItem(DIFFICULTY_KEY)).toBe("normal");
    expect(createMatch).toHaveBeenCalledTimes(1);
    if (loss < 2) fireEvent.click(results().getByRole("button", { name: "Restart" }));
  }

  fireEvent.click(results().getByRole("button", { name: "Retry on Easy" }));
  expect(currentMatch().snapshot().match.difficulty).toBe("easy");
});

it("WRECK-T21: stepDifficulty moves one level and stops at either end", () => {
  expect(stepDifficulty("easy", "harder")).toBe("normal");
  expect(stepDifficulty("normal", "harder")).toBe("hard");
  expect(stepDifficulty("hard", "harder")).toBeNull();
  expect(stepDifficulty("hard", "easier")).toBe("normal");
  expect(stepDifficulty("normal", "easier")).toBe("easy");
  expect(stepDifficulty("easy", "easier")).toBeNull();
});

it("WRECK-T21: retry on an easier level starts a fresh match on it", async () => {
  const loadCity = await playOnNormal();
  const original = currentMatch();
  fireEvent.click(finish("lost").getByRole("button", { name: "Retry on Easy" }));

  expect(currentMatch()).not.toBe(original);
  expect(currentMatch().snapshot()).toMatchObject({ tick: 0, match: { status: "running", difficulty: "easy" } });
  expect(screen.queryByRole("dialog", { name: "Match results" })).toBeNull();
  expect(createMatch.mock.calls[1]![0]).toBe(city);
  expect(createMatch.mock.calls[1]![1].playerVehicle).toBe("rivet");
  expect(loadCity).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem(DIFFICULTY_KEY)).toBe("easy");
  expect(finish("lost").queryByRole("button", { name: /^Retry on / })).toBeNull();
  fireEvent.click(results().getByRole("button", { name: "Change place" }));
  expect(screen.getByRole<HTMLInputElement>("radio", { name: /Easy/ }).checked).toBe(true);

  fireEvent.click(screen.getByRole("radio", { name: /Hard/ }));
  await pressPlay();
  expect(finish("won").queryByRole("button", { name: /^Try / })).toBeNull();
});

it("WRECK-T21: a retried match is a new result", async () => {
  await playOnNormal();
  finish("won");
  advanceFrames();
  const first = savedMatches();
  expect(first).toHaveLength(1);
  expect(first[0]!.outcome).toBe("won");

  fireEvent.click(results().getByRole("button", { name: "Try Hard" }));
  expect(currentMatch().snapshot().match).toMatchObject({ status: "running", difficulty: "hard" });
  expect(savedMatches()).toEqual(first);
  finish("won");
  advanceFrames();
  const second = savedMatches();
  expect(second).toHaveLength(2);
  expect(second).toContainEqual(first[0]);
  expect(second.find(({ id }) => id !== first[0]!.id)?.outcome).toBe("won");
});

it("WRECK-T21: a retry while the 3D view is lost holds the new match until the player resumes", async () => {
  await playOnNormal();
  const dialog = finish("lost");
  act(() => { document.querySelector(".city-battle canvas")!.dispatchEvent(new Event("webglcontextlost", { cancelable: true })); });
  fireEvent.click(dialog.getByRole("button", { name: "Retry on Easy" }));
  advanceFrames();
  advanceFrames();

  // WRECK-T2 kept: nothing ticks while there is nothing to draw with, and the player is offered the retry.
  expect(currentMatch().snapshot()).toMatchObject({ tick: 0, match: { difficulty: "easy" } });
  expect(screen.getByRole("alertdialog")).toBeTruthy();
});
