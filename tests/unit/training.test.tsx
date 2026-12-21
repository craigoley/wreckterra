import { readFileSync } from "node:fs";
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../../src/App";
import { NO_TRAINING_DONE, TRAINING_STEPS, trainingSteps, type TrainingDone } from "../../src/game/training";
import { parseCity } from "../../src/maps/midtown";
import type { LiveCityOutcome } from "../../src/maps/tile-city";
import { decodeProfile, PROFILE_KEY } from "../../src/progress/profile";
import * as combat from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_RATE, type CombatAuthority, type CombatSnapshot, type SimEvent } from "../../src/sim/contracts";
import type { Difficulty } from "../../src/sim/difficulty";
import { NOMINATIM_ATTRIBUTION, type PlaceSearch } from "../../src/ui/place-search";
import type { MapFactory } from "../../src/ui/StartScreen";

/** The 3D scene is a bare canvas: jsdom has no WebGL. */
vi.mock("../../src/game/CityScene", () => ({
  CityScene: () => createElement("canvas", { "data-testid": "city-canvas" }),
}));

/** Lets a test end the app's running match; null leaves the real simulation alone. */
const ending = vi.hoisted(() => ({ status: null as "won" | "lost" | null }));

vi.mock("../../src/sim/combat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/sim/combat")>();
  return {
    ...actual,
    createCityMatch: vi.fn((...args: Parameters<typeof actual.createCityMatch>) => {
      const real = actual.createCityMatch(...args);
      return {
        ...real,
        snapshot: () => {
          const now = real.snapshot();
          return ending.status ? { ...now, match: { ...now.match, status: ending.status, reason: "last-car-running" as const, endedTick: now.tick } } : now;
        },
        restart: () => { ending.status = null; real.restart(); },
      };
    }),
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  ending.status = null;
  vi.mocked(combat.createCityMatch).mockClear();
});

const city = parseCity(JSON.parse(readFileSync("public/maps/midtown/city.json", "utf8")));
const PLAYER = combat.PLAYER_ID;
const IDLE = { steer: 0, throttle: 0, brake: false, fire: false, missile: false, special: false };

describe("WRECK-T24: training", () => {
  it("WRECK-T24: a match without training replays exactly as before", async () => {
    const actual = await vi.importActual<typeof import("../../src/sim/combat")>("../../src/sim/combat");
    for (const difficulty of ["easy", "normal", "hard"] as Difficulty[]) {
      const runs = [{}, { training: false }].map((extra) => {
        const match = actual.createCityMatch(city, { seed: 20261124, difficulty, ...extra });
        const events: SimEvent[] = [];
        for (let i = 0; i < 20 * TICK_RATE; i += 1) {
          const now = match.snapshot();
          // A scripted driver: roll forward, weave, and press every weapon now and then.
          match.submitInput({
            v: CONTRACT_VERSION, tick: now.tick, playerId: PLAYER, ...IDLE,
            steer: Math.sin(i / 40), throttle: 1, fire: i % 9 < 4, missile: i % 150 === 0, special: i % 400 === 0,
          });
          match.advance(1 / TICK_RATE);
          events.push(...match.drainEvents());
        }
        return { snapshot: match.snapshot(), events };
      });
      expect(runs[1]!.snapshot, difficulty).toEqual(runs[0]!.snapshot);
      expect(runs[1]!.events, difficulty).toEqual(runs[0]!.events);
      expect(runs[0]!.snapshot.match.difficulty).toBe(difficulty);
      expect(runs[0]!.events.length).toBeGreaterThan(0);
    }
  });

  it("WRECK-T24: training bots chase but never fire", async () => {
    const actual = await vi.importActual<typeof import("../../src/sim/combat")>("../../src/sim/combat");
    const match = actual.createCityMatch(city, { seed: 20261124, training: true, difficulty: "hard" });
    const gaps = (s: CombatSnapshot) => {
      const me = s.vehicles[0]!;
      return s.vehicles.filter((v) => v.bot).map((v) => Math.hypot(v.x - me.x, v.z - me.z));
    };
    const first = match.snapshot();
    const start = gaps(first);
    expect(start).toHaveLength(4);
    const seen: SimEvent[] = [];
    // The player sits still for a minute, well past every difficulty's opening grace.
    for (let i = 0; i < 60 * TICK_RATE; i += 1) {
      match.submitInput({ v: CONTRACT_VERSION, tick: match.snapshot().tick, playerId: PLAYER, ...IDLE });
      match.advance(1 / TICK_RATE);
      seen.push(...match.drainEvents());
    }
    const end = match.snapshot();
    expect(end.tick).toBe(60 * TICK_RATE);
    const me = end.vehicles[0]!;
    expect(me.health).toBe(me.maxHealth);
    expect(seen.filter((e) => e.kind === "shot" || e.kind === "missile-launched" || e.kind === "special" || e.kind === "hit")).toEqual([]);
    expect(end.missiles).toEqual([]);
    // The bots still drive: at least one is closer than it began, and they are not parked where they started.
    const after = gaps(end);
    expect(after.some((gap, i) => gap < start[i]!)).toBe(true);
    const moved = end.vehicles.filter((v, i) => v.bot && Math.hypot(v.x - first.vehicles[i]!.x, v.z - first.vehicles[i]!.z) > 20);
    expect(moved.length).toBeGreaterThan(0);
    // The rules are still Easy's, so the snapshot shape and level are the ones a skirmish reports.
    expect(end.match.difficulty).toBe("easy");
  });

  it("WRECK-T24: the checklist follows only the player's own moves", () => {
    const stamp = { v: CONTRACT_VERSION, tick: 10 };
    const snapshot = (speed: number, playerAlive = true): CombatSnapshot => ({
      v: CONTRACT_VERSION, tick: 10, seed: 1, missiles: [], pickups: [],
      vehicles: [
        { playerId: PLAYER, x: 0, z: 0, heading: 0, speed, kind: "switchback", bot: false, health: 100, maxHealth: 100, alive: playerAlive, missiles: 4, maxMissiles: 8, special: "repair", specialCooldown: 0, lockId: null, lastHitTick: -1000, wreckedTick: null, airborne: 0, boost: 0 },
      ],
      match: { status: "running", reason: null, endedTick: null, timeLimitTicks: 100, difficulty: "easy", botsAlive: 4 },
    }) as CombatSnapshot;
    const ids = (done: TrainingDone) => TRAINING_STEPS.filter((s) => done.has(s.id)).map((s) => s.id);

    // A bot's pickup, hit, missile, special and wreck mark nothing, and neither does a slow player.
    const bots: SimEvent[] = [
      { ...stamp, kind: "pickup", playerId: "bot-1", padId: "p1", pickup: "health" },
      { ...stamp, kind: "hit", playerId: "bot-2", targetId: PLAYER, weapon: "gun", damage: 4, x: 0, z: 0 },
      { ...stamp, kind: "missile-launched", playerId: "bot-3", targetId: PLAYER },
      { ...stamp, kind: "special", playerId: "bot-4", special: "repair" },
      { ...stamp, kind: "wrecked", playerId: PLAYER, byId: "bot-1", x: 0, z: 0 },
    ];
    expect(ids(trainingSteps(NO_TRAINING_DONE, bots, snapshot(3), PLAYER))).toEqual([]);

    // Each step is marked by its own player event; a missile with no lock does not count; a self-wreck is not a target.
    let done = trainingSteps(NO_TRAINING_DONE, [{ ...stamp, kind: "missile-launched", playerId: PLAYER, targetId: null }], snapshot(3), PLAYER);
    expect(ids(done)).toEqual([]);
    done = trainingSteps(done, [{ ...stamp, kind: "wrecked", playerId: PLAYER, byId: PLAYER, x: 0, z: 0 }], snapshot(3), PLAYER);
    expect(ids(done)).toEqual([]);
    done = trainingSteps(done, [{ ...stamp, kind: "hit", playerId: PLAYER, targetId: "bot-1", weapon: "missile", damage: 30, x: 0, z: 0 }], snapshot(3), PLAYER);
    expect(ids(done)).toEqual([]);
    done = trainingSteps(done, [{ ...stamp, kind: "hit", playerId: PLAYER, targetId: "bot-1", weapon: "gun", damage: 4, x: 0, z: 0 }], snapshot(3), PLAYER);
    expect(ids(done)).toEqual(["gun"]);
    done = trainingSteps(done, [{ ...stamp, kind: "missile-launched", playerId: PLAYER, targetId: "bot-1" }], snapshot(3), PLAYER);
    done = trainingSteps(done, [{ ...stamp, kind: "special", playerId: PLAYER, special: "repair" }], snapshot(3), PLAYER);
    done = trainingSteps(done, [{ ...stamp, kind: "pickup", playerId: PLAYER, padId: "p1", pickup: "ammo" }], snapshot(3), PLAYER);
    done = trainingSteps(done, [{ ...stamp, kind: "wrecked", playerId: "bot-1", byId: PLAYER, x: 0, z: 0 }], snapshot(3), PLAYER);
    done = trainingSteps(done, [], snapshot(8), PLAYER);
    expect(ids(done)).toEqual(["drive", "gun", "missile", "special", "pickup", "wreck"]);

    // A done step stays done, and a frame that changes nothing returns the same set.
    expect(trainingSteps(done, bots, snapshot(0), PLAYER)).toBe(done);
    // A restart (the player spawning again) clears the list.
    const restarted = trainingSteps(done, [{ ...stamp, tick: 0, kind: "spawned", playerId: PLAYER }], snapshot(0), PLAYER);
    expect(ids(restarted)).toEqual([]);
  });

  it("WRECK-T24: training starts in pinned Midtown without a tile request and earns nothing", async () => {
    vi.stubGlobal("WebGL2RenderingContext", class {});
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ getExtension: () => null } as never);
    const search: PlaceSearch = { attribution: NOMINATIM_ATTRIBUTION, search: async () => ({ ok: true as const, places: [] }) };
    const map: MapFactory = async () => ({ show: () => undefined, destroy: () => undefined });
    const load = vi.fn(async (): Promise<LiveCityOutcome> => ({ ok: true, city, from: "cache", stats: null, notes: [] }));
    render(createElement(App, { loadCity: load, search, createMap: map }));
    await act(async () => undefined);

    // Picking a car alone starts nothing; the Training button does.
    expect(screen.queryByLabelText("Combat city")).toBeNull();
    expect(screen.getByText("Learn the controls against targets that never shoot back")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Training" }));
    await screen.findByLabelText("Combat city");
    expect(load).not.toHaveBeenCalled();
    expect(vi.mocked(combat.createCityMatch).mock.calls.at(-1)![1]).toMatchObject({ training: true });

    const checklist = screen.getByRole("region", { name: "Training checklist" });
    expect(within(checklist).getAllByRole("listitem")).toHaveLength(TRAINING_STEPS.length);
    expect(checklist.textContent).toContain("Wreck a target");

    // The run ends: it says so, offers no difficulty retry, and records nothing.
    ending.status = "won";
    const dialog = await screen.findByRole("dialog", { name: "Match results" });
    expect(dialog.textContent).toContain("Training over");
    expect(dialog.textContent).not.toContain("garage points");
    expect(within(dialog).queryByRole("button", { name: /Try|Retry/ })).toBeNull();
    await act(() => new Promise<void>((done) => { setTimeout(done, 150); }));
    const saved = localStorage.getItem(PROFILE_KEY);
    const decoded = saved === null ? null : decodeProfile(saved);
    expect(decoded === null || (decoded.ok && decoded.profile.matches.length === 0)).toBe(true);

    fireEvent.click(within(dialog).getByRole("button", { name: "Back to start" }));
    await waitFor(() => expect(screen.getByRole("region", { name: "Start screen" })).toBeTruthy());
    expect(screen.getByRole("region", { name: "Progress" }).textContent).toContain("Garage points: 0");
    expect(load).not.toHaveBeenCalled();
  });
});
