import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import cityFile from "../../public/maps/midtown/city.json";
import App from "../../src/App";
import { FIGHT } from "../../src/game/fight";
import { parseCity } from "../../src/maps/midtown";
import type { LiveCityOutcome } from "../../src/maps/tile-city";
import { createCityMatch, PLAYER_ID } from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_RATE, type CombatAuthority, type SimEvent } from "../../src/sim/contracts";
import type { MapFactory } from "../../src/ui/StartScreen";

/** The tick on which the player's mine wrecks the last bot, and so wins the match. */
const wonAt = new WeakMap<CombatAuthority, { tick: number; told: boolean }>();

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
          const win = wonAt.get(match);
          return win ? { ...snapshot, match: { ...snapshot.match, status: "won", reason: "last-car-running", endedTick: win.tick } } : snapshot;
        },
        drainEvents() {
          const events = real.drainEvents();
          const win = wonAt.get(match);
          if (!win || win.told) return events;
          win.told = true;
          const at = { v: CONTRACT_VERSION, tick: win.tick, x: 0, z: 0 };
          const last: SimEvent[] = [
            { ...at, kind: "hit", playerId: PLAYER_ID, targetId: "bot-1", weapon: "mine", damage: 40 },
            { ...at, kind: "wrecked", playerId: "bot-1", byId: PLAYER_ID },
          ];
          return last;
        },
      };
      return match;
    }),
  };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("the wreck that wins the match gets its call, and then the results come up", async () => {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  vi.stubGlobal("WebGL2RenderingContext", class {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ getExtension: () => null } as never);
  const loadCity = async (): Promise<LiveCityOutcome> => ({ ok: true, city: parseCity(cityFile), from: "cache", stats: null, notes: [] });
  const map: MapFactory = async () => ({ show: () => undefined, destroy: () => undefined });
  render(<App loadCity={loadCity} createMap={map} />);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Play" })); });
  const match = vi.mocked(createCityMatch).mock.results.at(-1)!.value as CombatAuthority;
  act(() => { vi.advanceTimersByTime(500); });

  wonAt.set(match, { tick: match.snapshot().tick, told: false });
  act(() => { vi.advanceTimersByTime(160); });
  expect(match.snapshot().match.status).toBe("won");
  expect(screen.getByText("Mine trap")).toBeTruthy();
  expect(screen.queryByRole("dialog", { name: "Match results" })).toBeNull();

  act(() => { vi.advanceTimersByTime((FIGHT.calloutTicks / TICK_RATE) * 1000 + 200); });
  expect(screen.getByRole("dialog", { name: "Match results" })).toBeTruthy();
  expect(document.querySelector(".callout")!.textContent).toBe("");
});
