import { readFileSync } from "node:fs";
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../../src/App";
import { DriveHud, Hud } from "../../src/game/Hud";
import { TouchControls } from "../../src/game/TouchControls";
import { createDrivingControls } from "../../src/game/input";
import { createControls, type Controls, type GamepadLike } from "../../src/input/controls";
import { IDLE_INTENT, toCommand } from "../../src/input/intent";
import type { CityData, Spawn } from "../../src/maps/city-compiler";
import { parseCity } from "../../src/maps/midtown";
import type { LiveCityOutcome } from "../../src/maps/tile-city";
import {
  createCityMatch, MINE_ARM_TICKS, MINE_COOLDOWN_TICKS, MINE_DAMAGE, MINE_DROP_BACK, MINE_LIFETIME_TICKS, MINE_MAX_LIVE, MINE_SLOW, MINE_TRIGGER_RADIUS,
  PLAYER_ID, type CityMatchAuthority, type CombatOptions,
} from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_RATE, TICK_SECONDS, type CombatSnapshot, type SimEvent } from "../../src/sim/contracts";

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

const city: CityData = parseCity(JSON.parse(readFileSync("public/maps/midtown/city.json", "utf8")));

/** A straight stretch of West 57th Street: the road's direction, and a start 130 m along it with room both ways. */
const road = city.roads.find((r) => r.name === "West 57th Street")!;
const [a, b] = [road.points[1]!, road.points[2]!];
const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
const [ux, uz] = [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
const heading = Math.atan2(ux, uz);
const start = { x: a[0] + ux * 130, z: a[1] + uz * 130 };
const along = (metres: number): Spawn => ({ x: start.x + ux * metres, z: start.z + uz * metres, heading });

const withSpawns = (spawns: Spawn[]): CityData => ({ ...city, spawns });
/** The player and one bot facing the same way, the bot `gap` metres behind: a bot on the player's tail. */
const tail = (gap: number): CityData => withSpawns([along(0), along(-gap)]);
/** The player and one bot facing each other, the bot `gap` metres ahead. */
const facing = (gap: number): CityData => withSpawns([along(0), { ...along(gap), heading: heading + Math.PI }]);

const TRAINING: CombatOptions = { seed: 40, bots: 1, training: true };
/** A free drive with the player alone on the street: nobody to drive over a mine, and no end to the match. */
const solo = (seed = 40): CityMatchAuthority => createCityMatch(city, { seed, freeDrive: { start: { ...along(0), vx: 0, vz: 0 } } });

function tick(match: CityMatchAuthority, command: { mine?: boolean; throttle?: number } = {}): SimEvent[] {
  expect(match.submitInput({ v: CONTRACT_VERSION, tick: match.snapshot().tick, playerId: PLAYER_ID, steer: 0, throttle: 0, brake: false, ...command })).toEqual({ accepted: true });
  match.advance(TICK_SECONDS);
  return match.drainEvents();
}

const player = (s: CombatSnapshot) => s.vehicles[0]!;
const bot = (s: CombatSnapshot) => s.vehicles[1]!;
const mineHits = (events: SimEvent[]) => events.filter((e) => e.kind === "hit" && e.weapon === "mine");

/** Step until `done`, handing back every event; fails rather than run forever. */
function until(match: CityMatchAuthority, done: (s: CombatSnapshot) => boolean, command: { mine?: boolean; throttle?: number } = {}, limit = 900): SimEvent[] {
  const events: SimEvent[] = [];
  for (let i = 0; i < limit && !done(match.snapshot()); i += 1) events.push(...tick(match, command));
  expect(done(match.snapshot())).toBe(true);
  return events;
}

describe("WRECK-T40: a mine dropped behind the car", () => {
  it("WRECK-T40: a mine is laid behind the car only on a press and arms before it can go off", () => {
    // Nobody presses Mine: no key at all in the snapshot, so a match serializes exactly as before.
    const quiet = createCityMatch(tail(40), TRAINING);
    for (let i = 0; i < 120; i += 1) {
      tick(quiet);
      const s = quiet.snapshot();
      expect("mines" in s).toBe(false);
      for (const car of s.vehicles) expect("mineCooldown" in car).toBe(false);
    }
    expect(JSON.stringify(quiet.snapshot())).not.toContain("mine");

    // One press, with the bot far ahead: exactly one mine, MINE_DROP_BACK behind the car, on cooldown.
    const match = createCityMatch(facing(100), TRAINING);
    const before = player(match.snapshot());
    tick(match, { mine: true });
    const laidTick = match.snapshot().tick;
    const laid = match.snapshot().mines!;
    expect(laid).toHaveLength(1);
    expect(laid[0]).toMatchObject({ id: 1, ownerId: PLAYER_ID, armed: false });
    expect(laid[0]!.x).toBeCloseTo(before.x - Math.sin(before.heading) * MINE_DROP_BACK, 3);
    expect(laid[0]!.z).toBeCloseTo(before.z - Math.cos(before.heading) * MINE_DROP_BACK, 3);
    expect(player(match.snapshot()).mineCooldown).toBe(MINE_COOLDOWN_TICKS);

    // It arms MINE_ARM_TICKS after it was laid, not before.
    until(match, (s) => s.tick === laidTick + MINE_ARM_TICKS - 1, { mine: true });
    expect(match.snapshot().mines![0]!.armed).toBe(false);
    tick(match, { mine: true });
    expect(match.snapshot().mines![0]!.armed).toBe(true);

    // Holding the button lays no second mine until the cooldown ends.
    until(match, (s) => s.tick === laidTick + MINE_COOLDOWN_TICKS - 1, { mine: true });
    expect(match.snapshot().mines).toHaveLength(1);
    expect(player(match.snapshot()).mineCooldown).toBe(1);
    tick(match, { mine: true });
    expect(match.snapshot().mines).toHaveLength(2);
    expect(match.snapshot().mines![1]!.id).toBe(2);
    expect(player(match.snapshot()).mineCooldown).toBe(MINE_COOLDOWN_TICKS);

    // A bot on the mine before it arms takes nothing; the blast comes the tick it arms.
    const trap = createCityMatch(tail(4), TRAINING);
    tick(trap, { mine: true });
    const trapTick = trap.snapshot().tick;
    const mine = trap.snapshot().mines![0]!;
    const events = until(trap, (s) => s.tick === trapTick + MINE_ARM_TICKS - 1);
    expect(Math.hypot(bot(trap.snapshot()).x - mine.x, bot(trap.snapshot()).z - mine.z)).toBeLessThanOrEqual(MINE_TRIGGER_RADIUS);
    expect(bot(trap.snapshot()).health).toBe(bot(trap.snapshot()).maxHealth);
    expect(mineHits(events)).toHaveLength(0);
    expect(trap.snapshot().mines).toHaveLength(1);
    expect(mineHits(tick(trap))).toHaveLength(1);
    expect(trap.snapshot().tick).toBe(trapTick + MINE_ARM_TICKS);

    // The owner driving back over its own armed mine takes nothing, and the mine stays.
    const owner = createCityMatch(facing(100), TRAINING);
    tick(owner, { mine: true });
    const own = owner.snapshot().mines![0]!;
    until(owner, (s) => s.tick >= MINE_ARM_TICKS + 10);
    let nearest = Infinity;
    const seen: SimEvent[] = [];
    for (let i = 0; i < 150; i += 1) {
      seen.push(...tick(owner, { throttle: -1 }));
      const me = player(owner.snapshot());
      nearest = Math.min(nearest, Math.hypot(me.x - own.x, me.z - own.z));
    }
    expect(nearest).toBeLessThan(MINE_TRIGGER_RADIUS);
    expect(player(owner.snapshot()).health).toBe(player(owner.snapshot()).maxHealth);
    expect(mineHits(seen)).toHaveLength(0);
    expect(owner.snapshot().mines).toHaveLength(1);
  });

  it("WRECK-T40: a car that drives over an armed mine takes the blast and is slowed", () => {
    // The bot chases the player down the street, straight over the mine laid in its path.
    const laidRun = (lay: boolean) => {
      const match = createCityMatch(tail(60), TRAINING);
      tick(match, lay ? { mine: true } : {});
      return match;
    };
    const match = laidRun(true);
    const control = laidRun(false);
    const mine = match.snapshot().mines![0]!;
    const events: SimEvent[] = [];
    let blastTick = 0;
    for (let i = 0; i < 900 && blastTick === 0; i += 1) {
      const fresh = tick(match);
      tick(control);
      events.push(...fresh);
      if (mineHits(fresh).length > 0) blastTick = match.snapshot().tick;
    }
    expect(blastTick).toBeGreaterThan(MINE_ARM_TICKS);
    const hits = mineHits(events);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ kind: "hit", playerId: PLAYER_ID, targetId: "bot-1", weapon: "mine", damage: MINE_DAMAGE, x: mine.x, z: mine.z });
    // The blast is the whole difference: the same bot, a tick before it was slowed, is the control's bot.
    const hurt = bot(match.snapshot());
    const spared = bot(control.snapshot());
    expect(spared.health).toBe(spared.maxHealth);
    expect(hurt.health).toBe(hurt.maxHealth - MINE_DAMAGE);
    expect(hurt.speed).toBeCloseTo(spared.speed * MINE_SLOW, 6);
    expect("mines" in match.snapshot()).toBe(false);
    expect(events.filter((e) => e.kind === "wrecked")).toHaveLength(0);
    // It goes off once: the mine is gone, so the bot is not hit again by it.
    expect(mineHits(until(match, (s) => s.tick >= blastTick + 120))).toHaveLength(0);

    // A blast that wrecks a bot credits the owner: a follower with 20 health left on the player's tail.
    const frail = createCityMatch(city, {
      seed: 40,
      freeDrive: {
        start: { x: start.x, z: start.z, heading, vx: 0, vz: 0 },
        followers: [{ kind: "voltage", x: along(-40).x, z: along(-40).z, heading, speed: 0, condition: { health: 20, missiles: 0, specialCooldown: 0 } }],
      },
    });
    expect(bot(frail.snapshot()).health).toBe(20);
    tick(frail, { mine: true });
    const wreckEvents: SimEvent[] = [];
    for (let i = 0; i < 900 && !wreckEvents.some((e) => e.kind === "wrecked"); i += 1) wreckEvents.push(...tick(frail));
    expect(mineHits(wreckEvents)).toHaveLength(1);
    expect(mineHits(wreckEvents)[0]).toMatchObject({ playerId: PLAYER_ID, targetId: "bot-1", weapon: "mine", damage: 20 });
    expect(wreckEvents.find((e) => e.kind === "wrecked")).toMatchObject({ playerId: "bot-1", byId: PLAYER_ID });
    expect(bot(frail.snapshot())).toMatchObject({ alive: false, health: 0, speed: 0 });
  });

  it("WRECK-T40: mines expire, cap per car and are cleared by a restart", () => {
    // The cap: three live mines, a fourth press is refused, however long it is held.
    const match = solo();
    for (let i = 0; i < MINE_MAX_LIVE; i += 1) {
      until(match, (s) => player(s).mineCooldown === undefined || player(s).mineCooldown === 0);
      tick(match, { mine: true });
      expect(match.snapshot().mines).toHaveLength(i + 1);
    }
    const third = match.snapshot().tick;
    until(match, (s) => player(s).mineCooldown === 0);
    tick(match, { mine: true });
    expect(match.snapshot().mines).toHaveLength(MINE_MAX_LIVE);
    expect(match.snapshot().mines!.map((m) => m.id)).toEqual([1, 2, 3]);
    expect(match.snapshot().tick).toBeGreaterThan(third);

    // Restart clears every mine, the cooldown and the numbering.
    match.restart();
    expect("mines" in match.snapshot()).toBe(false);
    expect("mineCooldown" in player(match.snapshot())).toBe(false);
    tick(match, { mine: true });
    expect(match.snapshot().mines!.map((m) => m.id)).toEqual([1]);

    // A mine nobody drives over is gone after MINE_LIFETIME_TICKS.
    const lone = solo(41);
    tick(lone, { mine: true });
    const laidAt = lone.snapshot().tick;
    until(lone, (s) => s.tick === laidAt + MINE_LIFETIME_TICKS - 1, {}, MINE_LIFETIME_TICKS);
    expect(lone.snapshot().mines).toHaveLength(1);
    tick(lone);
    expect("mines" in lone.snapshot()).toBe(false);

    // Dropped against cover, the mine is laid at the car's own position, never inside the wall.
    const wall = { id: 9001, height: 30, heightSource: "height" as const, footprint: [[-20, -2], [-5.8, -2], [-5.8, 2], [-20, 2]] as [number, number][] };
    const walled = createCityMatch({ ...city, buildings: [wall], spawns: [{ x: -3, z: 0, heading: Math.PI / 2 }, { x: 30, z: 0, heading: -Math.PI / 2 }] }, TRAINING);
    const there = player(walled.snapshot());
    tick(walled, { mine: true });
    const placed = walled.snapshot().mines![0]!;
    expect(placed.x).toBeCloseTo(player(walled.snapshot()).x, 6);
    expect(placed.z).toBeCloseTo(player(walled.snapshot()).z, 6);
    expect(Math.hypot(placed.x - there.x, placed.z - there.z)).toBeLessThan(MINE_DROP_BACK);
  });
});

const pad = (pressed: Record<number, number>): GamepadLike => ({
  axes: [0, 0],
  buttons: Array.from({ length: 16 }, (_, i) => ({ value: pressed[i] ?? 0, pressed: (pressed[i] ?? 0) > 0.5 })),
});

/** One frame of the real loop: sample, submit, advance, and spend the latches only if a tick ran. */
function frame(match: CityMatchAuthority, controls: Controls, seconds: number): void {
  match.submitInput(toCommand(controls.sample(seconds), match.snapshot().tick, PLAYER_ID));
  if (match.advance(seconds) > 0) controls.consume();
  match.drainEvents();
}

describe("WRECK-T40: the Mine button and its readiness", () => {
  it("WRECK-T40: the Mine button, the R key and the HUD lay a mine and show when the next is ready", async () => {
    // The Mine button: a pointer press on the one named "Mine" is one intent with `mine`, spent by consume().
    const driving = createDrivingControls({ storage: null, getGamepads: () => [] });
    render(<TouchControls controls={driving} />);
    const button = screen.getByRole("button", { name: "Mine" });
    expect(button.className).toContain("action-mine");
    expect(driving.sample().mine).toBe(false);
    fireEvent.pointerDown(button, { pointerId: 7 });
    expect(driving.sample().mine).toBe(true);
    expect(toCommand(driving.sample(), 0, PLAYER_ID).mine).toBe(true);
    driving.consume();
    expect(driving.sample().mine).toBe(false);
    // A held press does not latch again; lifting and pressing again does.
    driving.sample();
    driving.consume();
    expect(driving.sample().mine).toBe(false);
    fireEvent.pointerUp(button, { pointerId: 7 });
    fireEvent.pointerDown(button, { pointerId: 7 });
    expect(driving.sample().mine).toBe(true);
    fireEvent.pointerUp(button, { pointerId: 7 });
    driving.clear();

    // The R and U keys, and the D-pad down button, are the same intent; a held key does not latch again.
    for (const name of ["r", "R", "u"]) {
      const keyboard = createControls({ getGamepads: () => [] });
      expect(keyboard.key(true, name)).toBe(true);
      expect(keyboard.key(true, name)).toBe(true);
      expect(keyboard.sample()).toEqual({ ...IDLE_INTENT, mine: true });
      keyboard.consume();
      expect(keyboard.sample().mine).toBe(false);
      keyboard.key(false, name);
      keyboard.key(true, name);
      expect(keyboard.sample().mine).toBe(true);
    }
    let held = pad({ 13: 1 });
    const gamepad = createControls({ getGamepads: () => [held] });
    expect(gamepad.sample().mine).toBe(true);
    gamepad.consume();
    expect(gamepad.sample().mine).toBe(false);
    held = pad({});
    gamepad.sample();
    held = pad({ 13: 1 });
    expect(gamepad.sample().mine).toBe(true);

    // The latch carries to the simulation once: one press lays one mine.
    const sim = createCityMatch(facing(100), TRAINING);
    const keys = createControls({ getGamepads: () => [] });
    keys.key(true, "r");
    for (let i = 0; i < 5; i += 1) frame(sim, keys, TICK_SECONDS);
    expect(sim.snapshot().mines).toHaveLength(1);
    expect(player(sim.snapshot()).mineCooldown).toBeLessThan(MINE_COOLDOWN_TICKS);

    // The HUDs read "Mine: ready", then the seconds to the next, then ready again.
    const reading = (shown: CombatSnapshot) => {
      cleanup();
      const inMatch = render(<Hud snapshot={shown} onRestart={() => undefined} muted onToggleSound={() => undefined} />).container.textContent ?? "";
      cleanup();
      const inDrive = render(<DriveHud snapshot={shown} />).container.textContent ?? "";
      return { match: inMatch, drive: inDrive };
    };
    const hud = createCityMatch(facing(100), TRAINING);
    const idle = reading(hud.snapshot());
    expect(idle.match).toContain("Mine: ready");
    expect(idle.drive).toContain("Mine: ready");
    tick(hud, { mine: true });
    const shown = reading(hud.snapshot());
    expect(shown.match).toContain("Mine: 4s");
    expect(shown.drive).toContain("Mine: 4s");
    until(hud, (s) => player(s).mineCooldown === TICK_RATE * 2);
    expect(reading(hud.snapshot()).drive).toContain("Mine: 2s");
    until(hud, (s) => player(s).mineCooldown === 0);
    const done = reading(hud.snapshot());
    expect(done.match).toContain("Mine: ready");
    expect(done.drive).toContain("Mine: ready");
    cleanup();

    // In the running app: ready, then 4s after an R press, counting down to ready. Restart is no longer on R.
    // jsdom reports a page that is never visible and has no WebGL, either of which would start the match paused.
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    vi.stubGlobal("WebGL2RenderingContext", class {});
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ getExtension: () => null } as never);
    let time = 0;
    let next = 0;
    const queue = new Map<number, FrameRequestCallback>();
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { queue.set(++next, callback); return next; });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => queue.delete(id));
    const run = (ms: number, frames: number) => act(() => {
      for (let i = 0; i < frames; i += 1) {
        time += ms;
        for (const [id, callback] of [...queue]) { queue.delete(id); callback(time); }
      }
    });
    const refuse = async (): Promise<LiveCityOutcome> => ({ ok: false, reason: "offline", fallback: "pinned-midtown", notes: [] });
    render(createElement(App, { loadCity: refuse }));
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    fireEvent.click(await screen.findByRole("button", { name: "Play pinned Midtown" }));
    const text = () => document.querySelector(".hud")?.textContent ?? "";
    run(1000 / TICK_RATE, 3);
    expect(text()).toContain("Mine: ready");
    fireEvent.keyDown(window, { key: "r" });
    fireEvent.keyUp(window, { key: "r" });
    run(1000 / TICK_RATE, 12);
    expect(text()).toContain("Mine: 4s");
    expect(text()).not.toContain("Mine: ready");
    run(1000 / TICK_RATE, MINE_COOLDOWN_TICKS);
    expect(text()).toContain("Mine: ready");
  });
});
