import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../../src/App";
import { DriveHud } from "../../src/game/Hud";
import { createDrivingControls } from "../../src/game/input";
import { TouchControls } from "../../src/game/TouchControls";
import { createControls } from "../../src/input/controls";
import { toCommand } from "../../src/input/intent";
import { createIndexedGeometry, parseCity } from "../../src/maps/midtown";
import type { LiveCityOutcome } from "../../src/maps/tile-city";
import {
  createCityMatch, createCombatMatch, MINE_ARM_TICKS, MINE_COOLDOWN_TICKS, MINE_DAMAGE, MINE_DROP_BACK, MINE_LIFETIME_TICKS,
  MINE_MAX_LIVE, MINE_SLOW, MINE_TRIGGER_RADIUS, PLAYER_ID, type Follower,
} from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_RATE, type CombatAuthority, type CombatSnapshot, type SimEvent } from "../../src/sim/contracts";

/** The 3D scene is replaced by a bare canvas: jsdom cannot draw, and the HUD and the simulation do not need it. */
vi.mock("../../src/game/CityScene", () => ({
  CityScene: () => createElement("canvas", { "data-testid": "city-canvas" }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const city = parseCity(JSON.parse(readFileSync("public/maps/midtown/city.json", "utf8")));
const spawn = city.spawns[0]!;
const parked = { ...spawn, vx: 0, vz: 0 };

/** A bot that was on the car's tail, `back` metres behind it and heading the way the car faces. */
function follower(back: number, health = 100): Follower {
  return {
    kind: "rivet", x: spawn.x - Math.sin(spawn.heading) * back, z: spawn.z - Math.cos(spawn.heading) * back,
    heading: spawn.heading, speed: 0, condition: { health, missiles: 0, specialCooldown: 0 },
  };
}

/** One tick with the car braking in place and `mine` as asked; returns the events it caused. */
function tick(match: CombatAuthority, mine: boolean | undefined, drive: { throttle?: number } = {}): SimEvent[] {
  match.submitInput({
    v: CONTRACT_VERSION, tick: match.snapshot().tick, playerId: PLAYER_ID, steer: 0, throttle: drive.throttle ?? 0, brake: drive.throttle === undefined,
    ...(mine === undefined ? {} : { mine }),
  });
  match.advance(1 / TICK_RATE);
  return match.drainEvents();
}
const mineHits = (events: SimEvent[]) => events.filter((e) => e.kind === "hit" && e.weapon === "mine");
const me = (s: CombatSnapshot) => s.vehicles[0]!;

describe("WRECK-T40: a mine behind the car", () => {
  it("WRECK-T40: a mine is laid behind the car only on a press and arms before it can go off", () => {
    // Nobody presses: nothing about mines is in a snapshot, so the match serializes as it always did.
    const quiet = createCityMatch(city, { seed: 5 });
    for (let i = 0; i < 120; i += 1) {
      tick(quiet, undefined);
      const s = quiet.snapshot();
      expect("mines" in s).toBe(false);
      for (const v of s.vehicles) expect("mineCooldown" in v).toBe(false);
    }
    const idle = createCityMatch(city, { seed: 5 });
    for (let i = 0; i < 30; i += 1) tick(idle, false);
    expect("mines" in idle.snapshot()).toBe(false);

    // One press lays one mine, MINE_DROP_BACK behind the car, and holding it lays no second.
    const match = createCityMatch(city, { seed: 5, freeDrive: { start: parked } });
    tick(match, true);
    const first = match.snapshot();
    const car = me(first);
    expect(first.mines).toHaveLength(1);
    expect(first.mines![0]).toMatchObject({ id: 1, ownerId: PLAYER_ID, armed: false });
    expect(first.mines![0]!.x).toBeCloseTo(car.x - Math.sin(car.heading) * MINE_DROP_BACK, 6);
    expect(first.mines![0]!.z).toBeCloseTo(car.z - Math.cos(car.heading) * MINE_DROP_BACK, 6);
    expect(car.mineCooldown).toBe(MINE_COOLDOWN_TICKS);
    for (let i = 1; i < MINE_COOLDOWN_TICKS; i += 1) tick(match, true);
    expect(match.snapshot().mines).toHaveLength(1);
    expect(me(match.snapshot()).mineCooldown).toBe(1);
    tick(match, true);
    expect(match.snapshot().mines).toHaveLength(2);

    // A bot on the mine before it arms takes nothing; the blast comes on the tick the mine arms.
    const trap = createCityMatch(city, { seed: 5, freeDrive: { start: parked, followers: [follower(6)] } });
    const events = tick(trap, true);
    const bot = (s: CombatSnapshot) => s.vehicles[1]!;
    const laid = trap.snapshot().mines![0]!;
    const gap = () => Math.hypot(bot(trap.snapshot()).x - laid.x, bot(trap.snapshot()).z - laid.z);
    let blasted = -1;
    let gapWhileUnarmed = Infinity;
    for (let i = 1; i < MINE_ARM_TICKS + 5 && blasted < 0; i += 1) {
      events.push(...tick(trap, false));
      const s = trap.snapshot();
      if (mineHits(events).length > 0) blasted = s.tick;
      else {
        expect(s.mines![0]!.armed).toBe(false);
        gapWhileUnarmed = gap();
      }
    }
    // The bot was already on the mine for the last tick before it armed, and took nothing until then.
    expect(gapWhileUnarmed).toBeLessThanOrEqual(MINE_TRIGGER_RADIUS);
    expect(bot(trap.snapshot()).health).toBe(100 - MINE_DAMAGE);
    expect(blasted).toBe(MINE_ARM_TICKS);

    // The owner driving back over its own armed mine takes no damage and leaves the mine where it is.
    const own = createCityMatch(city, { seed: 5, freeDrive: { start: parked } });
    tick(own, true);
    for (let i = 0; i < MINE_ARM_TICKS + 5; i += 1) tick(own, false);
    const armed = own.snapshot().mines![0]!;
    expect(armed.armed).toBe(true);
    let closest = Infinity;
    const ownEvents: SimEvent[] = [];
    for (let i = 0; i < 90; i += 1) {
      ownEvents.push(...tick(own, false, { throttle: -1 }));
      closest = Math.min(closest, Math.hypot(me(own.snapshot()).x - armed.x, me(own.snapshot()).z - armed.z));
    }
    expect(closest).toBeLessThan(MINE_TRIGGER_RADIUS);
    expect(ownEvents.filter((e) => e.kind === "hit")).toEqual([]);
    expect(me(own.snapshot()).health).toBe(me(createCityMatch(city, { seed: 5, freeDrive: { start: parked } }).snapshot()).health);
    expect(own.snapshot().mines).toHaveLength(1);
  });

  it("WRECK-T40: a car that drives over an armed mine takes the blast and is slowed", () => {
    // A bot drives up the street behind the parked car and over its mine.
    const match = createCityMatch(city, { seed: 5, freeDrive: { start: parked, followers: [follower(25)] } });
    const events = tick(match, true);
    let before = match.snapshot().vehicles[1]!;
    let blast: SimEvent[] = [];
    for (let i = 0; i < 400 && blast.length === 0; i += 1) {
      before = match.snapshot().vehicles[1]!;
      const now = tick(match, false);
      blast = mineHits(now);
      events.push(...now);
    }
    expect(blast).toHaveLength(1);
    expect(blast[0]).toMatchObject({ kind: "hit", playerId: PLAYER_ID, targetId: "bot-1", weapon: "mine", damage: MINE_DAMAGE });
    const after = match.snapshot();
    expect(after.vehicles[1]!.health).toBe(before.health - MINE_DAMAGE);
    expect(before.speed).toBeGreaterThan(5);
    expect(after.vehicles[1]!.speed).toBeLessThan(before.speed * MINE_SLOW + 1);
    expect(after.mines).toBeUndefined();
    expect(events.filter((e) => e.kind === "wrecked")).toEqual([]);

    // A blast that wrecks the bot credits the car that laid the mine.
    const weak = createCityMatch(city, { seed: 5, freeDrive: { start: parked, followers: [follower(25, 20)] } });
    const all = tick(weak, true);
    for (let i = 0; i < 400 && !all.some((e) => e.kind === "wrecked"); i += 1) all.push(...tick(weak, false));
    expect(all.find((e) => e.kind === "wrecked")).toMatchObject({ playerId: "bot-1", byId: PLAYER_ID });
    expect(mineHits(all)[0]).toMatchObject({ damage: 20, playerId: PLAYER_ID });
    expect(weak.snapshot().vehicles[1]!.alive).toBe(false);

    // A bot that launches off the arena's ramp flies over an armed mine under it and takes nothing.
    const arena = createCombatMatch({ seed: 2, bots: 1 });
    const [wx, wz] = [30, -20];
    let laidAt = -1;
    let overhead = 0;
    const arenaEvents: SimEvent[] = [];
    for (let i = 0; i < 400; i += 1) {
      const s = arena.snapshot();
      const car = s.vehicles[0]!;
      let error = Math.atan2(wx - car.x, wz - car.z) - car.heading;
      while (error > Math.PI) error -= Math.PI * 2;
      while (error < -Math.PI) error += Math.PI * 2;
      const arrived = Math.hypot(wx - car.x, wz - car.z) < 2 || laidAt >= 0;
      if (arrived && laidAt < 0) laidAt = i;
      arena.submitInput({
        v: CONTRACT_VERSION, tick: s.tick, playerId: PLAYER_ID, steer: Math.max(-1, Math.min(1, -error * 2.5)), throttle: arrived ? 0 : 1,
        brake: arrived, mine: laidAt === i,
      });
      arena.advance(1 / TICK_RATE);
      arenaEvents.push(...arena.drainEvents());
      const after = arena.snapshot();
      const flyer = after.vehicles[1]!;
      for (const m of after.mines ?? []) {
        if (m.armed && flyer.airborne > 0 && Math.hypot(flyer.x - m.x, flyer.z - m.z) <= MINE_TRIGGER_RADIUS) overhead += 1;
      }
    }
    expect(laidAt).toBeGreaterThan(0);
    expect(overhead).toBeGreaterThan(0);
    expect(mineHits(arenaEvents)).toEqual([]);
  });

  it("WRECK-T40: mines expire, cap per car and are cleared by a restart", () => {
    // Holding the button lays a mine each time the cooldown ends, until MINE_MAX_LIVE are on the street.
    const capped = createCityMatch(city, { seed: 5, freeDrive: { start: parked } });
    for (let i = 0; i < 3 * MINE_COOLDOWN_TICKS + 60; i += 1) tick(capped, true);
    expect(capped.snapshot().mines!.map((m) => m.id)).toEqual([1, 2, 3]);
    expect(capped.snapshot().mines).toHaveLength(MINE_MAX_LIVE);

    // A mine nobody drives over is gone once its lifetime is up, and not before.
    const lone = createCityMatch(city, { seed: 5, freeDrive: { start: parked } });
    tick(lone, true);
    for (let i = 1; i < MINE_LIFETIME_TICKS - 1; i += 1) tick(lone, false);
    expect(lone.snapshot().mines).toHaveLength(1);
    tick(lone, false);
    expect("mines" in lone.snapshot()).toBe(false);

    // A restart takes every mine and the cooldown away.
    capped.restart();
    const fresh = capped.snapshot();
    expect("mines" in fresh).toBe(false);
    expect("mineCooldown" in me(fresh)).toBe(false);
    tick(capped, true);
    expect(capped.snapshot().mines![0]!.id).toBe(1);

    // Against cover the mine goes under the car, not into the building behind it.
    const geometry = createIndexedGeometry(city);
    const heading = -Math.PI / 2;
    const place = city.buildings.map((b) => {
      const xs = b.footprint.map((p) => p[0]);
      const zs = b.footprint.map((p) => p[1]);
      return { x: Math.min(...xs) - 1.5, z: (Math.min(...zs) + Math.max(...zs)) / 2 };
    }).find((p) => !geometry.solidAt(p.x, p.z) && geometry.solidAt(p.x - Math.sin(heading) * MINE_DROP_BACK, p.z - Math.cos(heading) * MINE_DROP_BACK));
    expect(place).toBeDefined();
    const wall = createCityMatch(city, { seed: 5, freeDrive: { start: { x: place!.x, z: place!.z, heading, vx: 0, vz: 0 } } });
    tick(wall, true);
    const car = me(wall.snapshot());
    expect(geometry.solidAt(car.x - Math.sin(car.heading) * MINE_DROP_BACK, car.z - Math.cos(car.heading) * MINE_DROP_BACK)).toBe(true);
    expect(wall.snapshot().mines![0]).toMatchObject({ x: car.x, z: car.z });
  });
});

describe("WRECK-T40: the Mine button and the HUD", () => {
  it("WRECK-T40: the Mine button, the R key and the HUD lay a mine and show when the next is ready", async () => {
    // The on-screen button: a press is one intent with a mine, which consume() spends; holding it does not latch again.
    const driving = createDrivingControls({ storage: null, getGamepads: () => [] });
    render(createElement(TouchControls, { controls: driving }));
    const button = screen.getByRole("button", { name: "Mine" });
    expect(button.className).toContain("action-mine");
    fireEvent.pointerDown(button, { pointerId: 7 });
    const pressed = driving.sample();
    expect(pressed.mine).toBe(true);
    expect(toCommand(pressed, 3, PLAYER_ID)).toMatchObject({ mine: true });
    driving.consume();
    expect(driving.sample().mine).toBe(false);
    expect(driving.sample().mine).toBe(false);
    fireEvent.pointerUp(button, { pointerId: 7 });
    fireEvent.pointerDown(button, { pointerId: 7 });
    expect(driving.sample().mine).toBe(true);
    cleanup();

    // The keyboard: U is one press however long it is held. R stays the restart key, so it is not a control.
    const keyboard = createControls({ getGamepads: () => [] });
    expect(keyboard.key(true, "r")).toBe(false);
    keyboard.key(true, "u");
    keyboard.key(true, "u");
    expect(keyboard.sample().mine).toBe(true);
    keyboard.consume();
    expect(keyboard.sample().mine).toBe(false);
    keyboard.key(false, "u");
    keyboard.key(true, "U");
    expect(keyboard.sample().mine).toBe(true);

    // A gamepad's D-pad down latches on its rising edge only.
    let down = false;
    const pad = createControls({ getGamepads: () => [{ axes: [0, 0], buttons: Array.from({ length: 16 }, (_, i) => ({ value: i === 13 && down ? 1 : 0, pressed: i === 13 && down })) }] });
    expect(pad.sample().mine).toBe(false);
    down = true;
    expect(pad.sample().mine).toBe(true);
    pad.consume();
    expect(pad.sample().mine).toBe(false);

    // The running app: the HUD says ready, the press starts the cooldown, and it counts down to ready again.
    let time = 0;
    let next = 0;
    const queue = new Map<number, FrameRequestCallback>();
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { queue.set(++next, callback); return next; });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => queue.delete(id));
    const run = (ticks: number) => act(() => {
      for (let i = 0; i < ticks; i += 1) {
        time += 1000 / TICK_RATE;
        for (const [id, callback] of [...queue]) { queue.delete(id); callback(time); }
      }
    });
    vi.stubGlobal("WebGL2RenderingContext", class {});
    const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ getExtension: () => null } as never);
    const refuse = async (): Promise<LiveCityOutcome> => ({ ok: false, reason: "offline", fallback: "pinned-midtown", notes: [] });
    render(createElement(App, { loadCity: refuse }));
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    fireEvent.click(await screen.findByRole("button", { name: "Play pinned Midtown" }));
    await vi.dynamicImportSettled();
    await screen.findByTestId("city-canvas");
    run(10);
    expect(screen.getByText("Mine: ready")).toBeTruthy();
    fireEvent.keyDown(window, { key: "u" });
    fireEvent.keyUp(window, { key: "u" });
    run(10);
    expect(screen.getByText("Mine: 4s")).toBeTruthy();
    run(MINE_COOLDOWN_TICKS / 2);
    expect(screen.getByText(/^Mine: [23]s$/)).toBeTruthy();
    run(MINE_COOLDOWN_TICKS / 2 + 8);
    expect(screen.getByText("Mine: ready")).toBeTruthy();
    context.mockRestore();
    cleanup();

    // The World Drive's HUD shows the same reading from the same snapshot.
    const drive = createCityMatch(city, { seed: 5, freeDrive: { start: parked } });
    render(createElement(DriveHud, { snapshot: drive.snapshot() }));
    expect(screen.getByText("Mine: ready")).toBeTruthy();
    cleanup();
    tick(drive, true);
    render(createElement(DriveHud, { snapshot: drive.snapshot() }));
    expect(screen.getByText("Mine: 4s")).toBeTruthy();
    cleanup();
    for (let i = 0; i < MINE_COOLDOWN_TICKS - 1; i += 1) tick(drive, false);
    render(createElement(DriveHud, { snapshot: drive.snapshot() }));
    expect(screen.getByText("Mine: 1s")).toBeTruthy();
    cleanup();
    tick(drive, false);
    render(createElement(DriveHud, { snapshot: drive.snapshot() }));
    expect(screen.getByText("Mine: ready")).toBeTruthy();
  });
});
