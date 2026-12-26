import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import cityFile from "../../public/maps/midtown/city.json";
import { accuracy, FIGHT, followFight, hurtMarks, NO_FIGHT, type FightLog } from "../../src/game/fight";
import { FightSummary, Hud } from "../../src/game/Hud";
import { createMatchSound, engineNote } from "../../src/game/sound";
import { parseCity } from "../../src/maps/midtown";
import { createCityMatch, PLAYER_ID } from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_RATE, type CombatSnapshot, type SimEvent, type WeaponKind } from "../../src/sim/contracts";
import type { Difficulty } from "../../src/sim/difficulty";

afterEach(cleanup);

const city = parseCity(cityFile);
const v = CONTRACT_VERSION;

/** A still player at 0,0 facing +z, with bot-1 where the test puts it. */
function scene(tick: number, bot = { x: 0, z: 20 }, health = 1): CombatSnapshot {
  const snapshot = structuredClone(createCityMatch(city, { seed: 3 }).snapshot()) as CombatSnapshot;
  const vehicles = snapshot.vehicles.map((car) => (car.playerId === PLAYER_ID
    ? { ...car, x: 0, z: 0, heading: 0, health: car.maxHealth * health }
    : car.playerId === "bot-1" ? { ...car, ...bot, kind: "rivet" as const } : car));
  return { ...snapshot, tick, vehicles };
}
const shot = (tick: number): SimEvent => ({ v, tick, kind: "shot", playerId: PLAYER_ID, x: 0, z: 0, toX: 0, toZ: 20 });
const hit = (tick: number, targetId: string, z = 20, weapon: WeaponKind = "gun"): SimEvent => ({ v, tick, kind: "hit", playerId: PLAYER_ID, targetId, weapon, damage: 6, x: 0, z });
const wreck = (tick: number, playerId: string, byId: string | null = PLAYER_ID): SimEvent => ({ v, tick, kind: "wrecked", playerId, byId, x: 0, z: 20 });
const struck = (tick: number, by = "bot-1"): SimEvent => ({ v, tick, kind: "hit", playerId: by, targetId: PLAYER_ID, weapon: "gun", damage: 4, x: 0, z: 0 });
const follow = (events: SimEvent[], snapshot = scene(events.at(-1)!.tick), log: FightLog = NO_FIGHT) => followFight(log, events, snapshot, PLAYER_ID);

describe("the story of a fight", () => {
  it("counts the driver's own shots, hits, damage and wrecks, and nobody else's", () => {
    const log = follow([shot(1), hit(1, "bot-1"), shot(9), shot(17), hit(17, "bot-1"), wreck(17, "bot-1"), wreck(18, "bot-2", "bot-3"), struck(19)]);
    expect(log).toMatchObject({ shots: 3, shotsHit: 2, damage: 12, wrecks: 1 });
    expect(accuracy(log)).toBe(67);
    expect(accuracy(NO_FIGHT)).toBeNull();
    // Nothing happened: the same log comes back, so nothing is drawn again.
    expect(followFight(log, [], scene(20), PLAYER_ID)).toBe(log);
    expect(follow([{ v, tick: 0, kind: "spawned", playerId: PLAYER_ID }], scene(0), log)).toEqual(NO_FIGHT);
  });

  it("names a special wreck by what made it special", () => {
    const called = (events: SimEvent[], snapshot?: CombatSnapshot) => follow(events, snapshot).callout;
    expect(called([hit(5, "bot-1"), wreck(5, "bot-1")])).toMatchObject({ text: "Rivet wrecked", medal: false });
    expect(called([hit(5, "bot-4"), wreck(5, "bot-4")])).toMatchObject({ text: "Rammer wrecked", medal: false });
    expect(called([hit(5, "bot-1", 12, "mine"), wreck(5, "bot-1")])).toMatchObject({ text: "Mine trap", medal: true });
    expect(called([hit(5, "bot-1", 60, "missile"), wreck(5, "bot-1")])).toMatchObject({ text: "Long shot" });
    expect(called([hit(5, "bot-1"), wreck(5, "bot-1")], scene(5, undefined, 0.2))).toMatchObject({ text: "Close call" });
    const row = [wreck(5, "bot-1"), wreck(300, "bot-2"), wreck(5 + FIGHT.rowTicks, "bot-3")];
    expect(follow(row).medals).toEqual(["double", "triple"]);
    expect(follow([wreck(5, "bot-1"), wreck(6 + FIGHT.rowTicks, "bot-2")]).medals).toEqual([]);
    const won: SimEvent = { v, tick: 9, kind: "match-ended", status: "won", reason: "last-car-running" };
    expect(follow([won], scene(9, undefined, 0.8)).medals).toEqual(["untouched"]);
    expect(follow([won], scene(9, undefined, 0.5)).medals).toEqual([]);
  });

  it("points at whoever hit the car, and follows them until the mark fades", () => {
    const log = follow([struck(100)]);
    // Facing +z, the driver's right is -x.
    for (const [bot, angle] of [[{ x: 0, z: 20 }, 0], [{ x: -20, z: 0 }, 90], [{ x: 20, z: 0 }, -90], [{ x: 0, z: -20 }, -180]] as const) {
      const [mark] = hurtMarks(log, scene(100, bot), PLAYER_ID);
      expect(Math.abs(mark!.angle)).toBe(Math.abs(angle));
      if (Math.abs(angle) === 90) expect(mark!.angle).toBe(angle);
    }
    expect(hurtMarks(log, scene(100 + FIGHT.hurtTicks), PLAYER_ID)).toEqual([]);
    // A second hit by the same car renews its mark; another car gets its own.
    expect(follow([struck(110), struck(112, "bot-2")], scene(112), log).hurts).toEqual([{ fromId: "bot-1", tick: 110 }, { fromId: "bot-2", tick: 112 }]);
  });

  it("shows the marks and the call on the screen, and takes them away again", () => {
    const log = follow([struck(100), hit(100, "bot-1", 60, "missile"), wreck(100, "bot-1")]);
    const hud = (tick: number) => <Hud snapshot={scene(tick)} fight={log} onRestart={vi.fn()} muted onToggleSound={vi.fn()} />;
    const view = render(hud(101));
    expect(screen.getByText("Long shot")).toBeTruthy();
    expect(view.container.querySelectorAll(".hurt-ring path")).toHaveLength(1);
    view.rerender(hud(100 + FIGHT.calloutTicks));
    expect(screen.queryByText("Long shot")).toBeNull();
    expect(view.container.querySelector(".hurt-ring")).toBeNull();
    // The wreck that ends the match on its own tick is called like any other.
    const over = (tick: number) => ({ ...scene(tick), match: { ...scene(tick).match, status: "won" as const, reason: "last-car-running" as const, endedTick: 100 } });
    view.rerender(<Hud snapshot={over(100)} fight={log} onRestart={vi.fn()} muted onToggleSound={vi.fn()} />);
    expect(screen.getByText("Long shot")).toBeTruthy();
  });

  it("the results show wrecks, accuracy, damage and each medal once", () => {
    render(<FightSummary fight={{ ...NO_FIGHT, shots: 4, shotsHit: 1, damage: 61.6, wrecks: 3, medals: ["trap", "double", "trap"] }} />);
    expect(screen.getByText("Wrecks").nextElementSibling!.textContent).toBe("3");
    expect(screen.getByText("25%")).toBeTruthy();
    expect(screen.getByText("62")).toBeTruthy();
    expect([...screen.getByRole("list", { name: "Medals" }).children].map((item) => item.textContent)).toEqual(["Mine trap ×2", "Double wreck"]);
  });
});

describe("turns to shoot", () => {
  const TURN = 4 * TICK_RATE;
  it("on Easy a bot that waits its turn keeps its blasts away from the driver, also when it fights another bot", () => {
    for (const seed of [7, 11, 14]) {
      const match = createCityMatch(city, { seed, difficulty: "easy" });
      let last: { id: string; tick: number } | null = null;
      while (match.snapshot().match.status === "running" && match.snapshot().tick < 90 * TICK_RATE) {
        match.advance(1 / TICK_RATE);
        const guns = match.snapshot().vehicles.filter((car) => car.bot && car.role !== "rammer").map((car) => car.playerId);
        for (const event of match.drainEvents()) {
          if (event.kind !== "hit" || event.targetId !== PLAYER_ID || !guns.includes(event.playerId)) continue;
          // Within one turn, and with no missile left over from the turn before, two bots never hit the driver together.
          if (last && last.id !== event.playerId && (event.tick - 1) % TURN > TICK_RATE) expect(event.tick - last.tick, `seed ${seed}, tick ${event.tick}`).toBeGreaterThan(TICK_RATE);
          last = { id: event.playerId, tick: event.tick };
        }
      }
    }
  });

  /** The most bots that shot the player in any one turn of a match against a player who stands still. */
  function mostShooters(difficulty: Difficulty, seed: number): number {
    const match = createCityMatch(city, { seed, difficulty });
    const turns = new Map<number, Set<string>>();
    while (match.snapshot().match.status === "running" && match.snapshot().tick < 45 * TICK_RATE) {
      match.advance(1 / TICK_RATE);
      for (const event of match.drainEvents()) {
        // Bots waiting for their turn may still fight each other, and a missile can land in the next turn.
        if (event.kind !== "hit" || event.targetId !== PLAYER_ID || event.weapon !== "gun") continue;
        const turn = Math.floor((event.tick - 1) / TURN);
        turns.set(turn, (turns.get(turn) ?? new Set()).add(event.playerId));
      }
    }
    return Math.max(...[...turns.values()].map((ids) => ids.size));
  }

  it("on Easy one bot shoots at a time, and on Normal they all may", () => {
    const most = (difficulty: Difficulty) => Math.max(...[5, 6, 7, 8].map((seed) => mostShooters(difficulty, seed)));
    expect(most("easy")).toBe(1);
    expect(most("normal")).toBeGreaterThan(1);
  });

  it("the Rammer has no gun, so on Easy it charges without waiting for a turn to shoot", () => {
    const match = createCityMatch(city, { seed: 5, difficulty: "easy" });
    const rammer = match.snapshot().vehicles.find((car) => car.role === "rammer")!.playerId;
    let rams = 0;
    while (match.snapshot().match.status === "running" && match.snapshot().tick < 45 * TICK_RATE) {
      match.advance(1 / TICK_RATE);
      rams += match.drainEvents().filter((event) => event.kind === "hit" && event.targetId === PLAYER_ID && event.playerId === rammer).length;
    }
    expect(rams).toBeGreaterThan(0);
  });
});

describe("the engine", () => {
  const car = (speed: number, boost = 0) => ({ kind: "switchback" as const, speed, boost, alive: true });

  it("climbs through a gear, drops at the next and does not flutter between them", () => {
    let gear = 0;
    const notes = Array.from({ length: 400 }, (_, i) => { const note = engineNote(car(i / 10), gear); gear = note.gear; return note; });
    expect(new Set(notes.map((note) => note.gear)).size).toBeGreaterThanOrEqual(4);
    const shift = notes.findIndex((note) => note.gear === 1);
    expect(notes[shift]!.hz).toBeLessThan(notes[shift - 1]!.hz);
    expect(engineNote(car((shift - 1) / 10), 1).gear).toBe(1);
    expect(engineNote(car(0), 4).gear).toBe(0);
    expect(engineNote(car(10, 30)).hz).toBeGreaterThan(engineNote(car(10)).hz);
  });

  it("runs as one sound, stops for a wreck, a mute and a cleared match, and never breaks the other sounds", () => {
    const param = () => ({ value: 0, setTargetAtTime: vi.fn(), setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() });
    const node = () => ({ connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn(), gain: param(), frequency: param() });
    const audio = { state: "running", currentTime: 0, destination: {}, createGain: vi.fn(node), createOscillator: vi.fn(node), createBiquadFilter: vi.fn(node) };
    const sound = createMatchSound({ context: () => audio as unknown as AudioContext, muted: false });
    for (let i = 0; i < 60; i += 1) sound.engine(car(i / 3));
    expect(audio.createOscillator).toHaveBeenCalledTimes(2);
    const stopped = () => audio.createOscillator.mock.results.filter(({ value }) => value.stop.mock.calls.length > 0).length;
    sound.engine({ ...car(20), alive: false });
    expect(stopped()).toBe(2);
    sound.engine(car(1));
    sound.setMuted(true);
    expect(stopped()).toBe(4);
    sound.engine(car(1));
    expect(audio.createOscillator).toHaveBeenCalledTimes(4);
    sound.setMuted(false);
    sound.engine(car(1));
    sound.clear();
    expect(stopped()).toBe(6);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    audio.createBiquadFilter.mockImplementation(() => { throw new Error("no filter"); });
    sound.engine(car(1));
    sound.engine(car(1));
    expect(warn).toHaveBeenCalledTimes(1);
    const before = audio.createOscillator.mock.calls.length;
    sound.playCues([{ kind: "lock", volume: 1, pitch: 1 }]);
    expect(audio.createOscillator.mock.calls.length).toBeGreaterThan(before);
    warn.mockRestore();
  });
});
