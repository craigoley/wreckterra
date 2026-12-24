import { readFileSync } from "node:fs";
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../../src/App";
import { NO_TRAINING_DONE, TRAINING_STEPS, trainingComplete, trainingSteps, type TrainingDone, type TrainingStepId } from "../../src/game/training";
import { parseCity } from "../../src/maps/midtown";
import type { LiveCityOutcome } from "../../src/maps/tile-city";
import { createCityMatch, PLAYER_ID } from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_RATE, type CombatSnapshot, type SimEvent } from "../../src/sim/contracts";
import { NOMINATIM_ATTRIBUTION, type PlaceSearch } from "../../src/ui/place-search";
import type { MapFactory } from "../../src/ui/StartScreen";

/** The 3D scene is a bare canvas: jsdom has no WebGL. */
vi.mock("../../src/game/CityScene", () => ({
  CityScene: () => createElement("canvas", { "data-testid": "city-canvas" }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const city = parseCity(JSON.parse(readFileSync("public/maps/midtown/city.json", "utf8")));
const stamp = { v: CONTRACT_VERSION, tick: 10 };
const ids = (done: TrainingDone) => TRAINING_STEPS.filter((s) => done.has(s.id)).map((s) => s.id);

/** A snapshot with only the player in it, too slow to count as driving. */
function snapshot(): CombatSnapshot {
  return {
    v: CONTRACT_VERSION, tick: 10, seed: 1, missiles: [], pickups: [],
    vehicles: [
      { playerId: PLAYER_ID, x: 0, z: 0, heading: 0, speed: 0, kind: "switchback", bot: false, health: 100, maxHealth: 100, alive: true, missiles: 4, maxMissiles: 8, special: "repair", specialCooldown: 0, lockId: null, lastHitTick: -1000, wreckedTick: null, airborne: 0, boost: 0 },
    ],
    match: { status: "running", reason: null, endedTick: null, timeLimitTicks: 100, difficulty: "easy", botsAlive: 4 },
  } as CombatSnapshot;
}

const mineHit = (playerId: string): SimEvent => ({ ...stamp, kind: "hit", playerId, targetId: "bot-1", weapon: "mine", damage: 35, x: 0, z: 0 });

describe("WRECK-T42: the mine in Training", () => {
  it("WRECK-T42: a mine hit by the player ticks the mine step and nothing else does", async () => {
    // The player's mine hit ticks "mine" alone.
    const done = trainingSteps(NO_TRAINING_DONE, [mineHit(PLAYER_ID)], snapshot(), PLAYER_ID);
    expect(ids(done)).toEqual(["mine"]);

    // A bot's mine hit, and every other weapon the player lands, leave it unticked.
    const others: SimEvent[] = [
      mineHit("bot-2"),
      { ...stamp, kind: "hit", playerId: PLAYER_ID, targetId: "bot-1", weapon: "gun", damage: 4, x: 0, z: 0 },
      { ...stamp, kind: "hit", playerId: PLAYER_ID, targetId: "bot-1", weapon: "missile", damage: 30, x: 0, z: 0 },
      { ...stamp, kind: "hit", playerId: PLAYER_ID, targetId: "bot-1", weapon: "special", damage: 10, x: 0, z: 0 },
    ];
    expect(ids(trainingSteps(NO_TRAINING_DONE, others, snapshot(), PLAYER_ID))).toEqual(["gun"]);
    expect(ids(trainingSteps(NO_TRAINING_DONE, others.filter((e) => e.kind === "hit" && e.weapon !== "gun"), snapshot(), PLAYER_ID))).toEqual([]);

    // A mine that goes off under the player (a bot's) never ticks the player's step, and a done step stays done.
    expect(trainingSteps(done, [mineHit("bot-2")], snapshot(), PLAYER_ID)).toBe(done);

    // A player spawn is a restart and clears it.
    const restarted = trainingSteps(done, [{ ...stamp, tick: 0, kind: "spawned", playerId: PLAYER_ID }], snapshot(), PLAYER_ID);
    expect(ids(restarted)).toEqual([]);

    // Through the real simulation: on the pinned Midtown training match, a mine the player lays is driven over by a target car.
    const match = createCityMatch(city, { seed: 20261124, training: true });
    let steps: TrainingDone = NO_TRAINING_DONE;
    const seen: SimEvent[] = [];
    for (let i = 0; i < 90 * TICK_RATE && !steps.has("mine"); i += 1) {
      const now = match.snapshot();
      match.submitInput({ v: CONTRACT_VERSION, tick: now.tick, playerId: PLAYER_ID, steer: 0, throttle: 0, brake: true, mine: true });
      match.advance(1 / TICK_RATE);
      const events = match.drainEvents();
      seen.push(...events);
      steps = trainingSteps(steps, events, match.snapshot(), PLAYER_ID);
    }
    expect(seen.find((e) => e.kind === "hit" && e.weapon === "mine")).toMatchObject({ playerId: PLAYER_ID });
    expect(steps.has("mine" satisfies TrainingStepId)).toBe(true);
  });

  it("WRECK-T42: Training lists the mine step and completes only once it is done", async () => {
    const older = TRAINING_STEPS.map((s) => s.id).filter((id) => id !== "mine");
    expect(older).toHaveLength(6);
    expect(TRAINING_STEPS.map((s) => s.label)).toContain("Hit a target with a mine");
    expect(trainingComplete(new Set(older))).toBe(false);
    expect(trainingComplete(new Set([...older, "mine" as const]))).toBe(true);
    expect(trainingComplete(new Set(["mine" as const]))).toBe(false);

    // The running app's Training run shows the line and counts seven.
    vi.stubGlobal("WebGL2RenderingContext", class {});
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ getExtension: () => null } as never);
    const search: PlaceSearch = { attribution: NOMINATIM_ATTRIBUTION, search: async () => ({ ok: true as const, places: [] }) };
    const map: MapFactory = async () => ({ show: () => undefined, destroy: () => undefined });
    const load = vi.fn(async (): Promise<LiveCityOutcome> => ({ ok: true, city, from: "cache", stats: null, notes: [] }));
    render(createElement(App, { loadCity: load, search, createMap: map }));
    await act(async () => undefined);
    fireEvent.click(screen.getByRole("button", { name: "Training" }));
    await screen.findByLabelText("Combat city");

    const checklist = screen.getByRole("region", { name: "Training checklist" });
    expect(within(checklist).getAllByRole("listitem")).toHaveLength(7);
    expect(checklist.textContent).toContain("Hit a target with a mine");
    expect(checklist.textContent).toContain("Training: 7 to go");
  });
});
