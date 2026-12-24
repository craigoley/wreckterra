import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import cityFile from "../../public/maps/midtown/city.json";
import App from "../../src/App";
import { parseCity } from "../../src/maps/midtown";
import type { LiveCityOutcome } from "../../src/maps/tile-city";
import { createCityMatch, PLAYER_ID } from "../../src/sim/combat";
import type { CombatAuthority } from "../../src/sim/contracts";
import type { MapFactory } from "../../src/ui/StartScreen";

type Ending = { status: "won" | "lost"; reason: "time-limit" | "wrecked"; player: number; bots: number[] };
const endings = new WeakMap<CombatAuthority, Ending>();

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
          const ending = endings.get(match);
          if (!ending) return snapshot;
          let botIndex = 0;
          const vehicles = snapshot.vehicles.map((car) => {
            if (car.playerId === PLAYER_ID) return { ...car, health: ending.player, maxHealth: 100, alive: ending.player > 0 };
            const health = ending.bots[botIndex] ?? 0;
            botIndex += 1;
            return { ...car, health, maxHealth: 100, alive: health > 0 };
          });
          const { status, reason } = ending;
          return { ...snapshot, vehicles, match: { ...snapshot.match, status, reason, endedTick: snapshot.tick } };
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

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  createMatch.mockClear();
});

async function play() {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  vi.stubGlobal("WebGL2RenderingContext", class {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ getExtension: () => null } as never);
  const loadCity = vi.fn(async (): Promise<LiveCityOutcome> => ({ ok: true, city, from: "cache", stats: null, notes: [] }));
  render(<App loadCity={loadCity} createMap={map} />);
  fireEvent.click(screen.getByRole("radio", { name: /Normal/ }));
  fireEvent.click(screen.getByRole("button", { name: /Rivet/ }));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Play" })); });
  expect(currentMatch().snapshot().match.status).toBe("running");
}

function finish(ending: Ending) {
  endings.set(currentMatch(), ending);
  act(() => { vi.advanceTimersByTime(160); });
  return within(screen.getByRole("dialog", { name: "Match results" }));
}

it("WRECK-T52: a match lost on the clock says Time's up and why", async () => {
  await play();
  // One bot is wrecked (0%, not counted); the best bot still running has 40%.
  const dialog = finish({ status: "lost", reason: "time-limit", player: 13, bots: [0, 40, 25] });

  expect(dialog.getByText("Time's up")).toBeTruthy();
  expect(dialog.queryByText("Wrecked")).toBeNull();
  expect(dialog.getByText(/Yours had 13%, the healthiest bot 40%\./)).toBeTruthy();
});

it("WRECK-T52: a match won on the clock says the player's car was the healthiest", async () => {
  await play();
  const dialog = finish({ status: "won", reason: "time-limit", player: 60, bots: [40, 25] });

  expect(dialog.getByText("Victory")).toBeTruthy();
  expect(dialog.getByText("Time ran out and your car was the healthiest.")).toBeTruthy();
});

it("WRECK-T52: a match lost by being wrecked still says Wrecked and gives no clock reason", async () => {
  await play();
  const dialog = finish({ status: "lost", reason: "wrecked", player: 0, bots: [40, 25] });

  expect(dialog.getByText("Wrecked")).toBeTruthy();
  expect(dialog.queryByText("Time's up")).toBeNull();
  expect(dialog.queryByText(/healthiest/)).toBeNull();
});
