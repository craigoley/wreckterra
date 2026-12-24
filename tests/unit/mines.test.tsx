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

/**
 * Lays one mine after `delay` idle ticks, so not only on the first tick of a match, and follows it: the match ticks on which it
 * armed, vanished and let the next mine be laid. Arming, expiry and cooldown all count from the tick it was laid on.
 */
function lifespan(delay: number) {
  const match = createCityMatch(city, { seed: 5, freeDrive: { start: parked } });
  for (let i = 0; i < delay; i += 1) tick(match, false);
  tick(match, true);
  const laidAt = match.snapshot().tick;
  let armedAt = -1;
  let readyAt = -1;
  let goneAt = -1;
  while (goneAt < 0 && match.snapshot().tick < laidAt + MINE_LIFETIME_TICKS + 10) {
    tick(match, false);
    const s = match.snapshot();
    const lone = s.mines?.[0];
    if (armedAt < 0 && lone?.armed) armedAt = s.tick;
    if (readyAt < 0 && me(s).mineCooldown === 0) readyAt = s.tick;
    if (!lone) goneAt = s.tick;
  }
  return { laidAt, armedAt, readyAt, goneAt };
}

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
    const laidAt = trap.snapshot().tick;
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
    // It arms MINE_ARM_TICKS whole ticks after the tick it was laid on, not one tick sooner.
    expect(blasted).toBe(laidAt + MINE_ARM_TICKS);

    // The same holds for a mine laid mid-match, where the match tick is not 1: it arms and its cooldown ends on the same count.
    for (const delay of [0, 53, 423]) {
      const life = lifespan(delay);
      expect(life.laidAt).toBe(delay + 1);
      expect(life.armedAt).toBe(life.laidAt + MINE_ARM_TICKS);
      expect(life.readyAt).toBe(life.laidAt + MINE_COOLDOWN_TICKS);
    }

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

    // A mine nobody drives over is gone MINE_LIFETIME_TICKS ticks after the one it was laid on, and not before,
    // whether it was laid on the first tick or in the middle of a match.
    for (const delay of [0, 53, 423]) {
      const life = lifespan(delay);
      expect(life.goneAt).toBe(life.laidAt + MINE_LIFETIME_TICKS);
    }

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

    // The keyboard: R (and U) is one press however long it is held, and reaches the simulation as one command with a mine.
    for (const letter of ["r", "R", "u", "U"]) {
      const keyboard = createControls({ getGamepads: () => [] });
      expect(keyboard.key(true, letter)).toBe(true);
      expect(keyboard.key(true, letter)).toBe(true);
      const intent = keyboard.sample();
      expect(intent.mine).toBe(true);
      expect(toCommand(intent, 3, PLAYER_ID)).toMatchObject({ mine: true });
      keyboard.consume();
      expect(keyboard.sample().mine).toBe(false);
      keyboard.key(false, letter);
      expect(keyboard.sample().mine).toBe(false);
      keyboard.key(true, letter);
      expect(keyboard.sample().mine).toBe(true);
    }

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
    // R used to restart the match; now it lays a mine, and the match carries on.
    fireEvent.keyDown(window, { key: "r" });
    fireEvent.keyUp(window, { key: "r" });
    run(10);
    expect(screen.getByText("Mine: 4s")).toBeTruthy();
    run(MINE_COOLDOWN_TICKS / 2);
    expect(screen.getByText(/^Mine: [23]s$/)).toBeTruthy();
    // A second press mid-cooldown lays nothing and does not restart the match (a restart would read "ready").
    fireEvent.keyDown(window, { key: "R" });
    fireEvent.keyUp(window, { key: "R" });
    run(2);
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

  it("the controls help on the start page and under the match says R lays a mine, not a restart", async () => {
    vi.stubGlobal("WebGL2RenderingContext", class {});
    const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ getExtension: () => null } as never);
    const refuse = async (): Promise<LiveCityOutcome> => ({ ok: false, reason: "offline", fallback: "pinned-midtown", notes: [] });
    const { container } = render(createElement(App, { loadCity: refuse }));
    const card = screen.getByRole("region", { name: "Controls" }).textContent;
    expect(card).toContain("R for a mine");
    expect(card).not.toMatch(/restart/i);
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    fireEvent.click(await screen.findByRole("button", { name: "Play pinned Midtown" }));
    await vi.dynamicImportSettled();
    await screen.findByTestId("city-canvas");
    const hint = container.querySelector(".drive-hint")?.textContent;
    expect(hint).toContain("R drops a mine");
    expect(hint).not.toMatch(/restart/i);
    context.mockRestore();
  });
});

interface CssRule { media: string; selector: string; decls: Record<string, string> }
interface View { width: number; height: number }

/** The style sheet's rules in order, each with the media query it sits in ("" for none). */
function parseCss(source: string): CssRule[] {
  const rules: CssRule[] = [];
  const walk = (body: string, media: string): void => {
    let at = 0;
    while (at < body.length) {
      const open = body.indexOf("{", at);
      if (open < 0) return;
      let depth = 1;
      let close = open + 1;
      while (close < body.length && depth > 0) {
        depth += body[close] === "{" ? 1 : body[close] === "}" ? -1 : 0;
        close += 1;
      }
      const head = body.slice(at, open).trim();
      const inner = body.slice(open + 1, close - 1);
      if (head.startsWith("@media")) walk(inner, head);
      else if (!head.startsWith("@")) {
        const decls: Record<string, string> = {};
        for (const part of inner.split(";")) {
          const colon = part.indexOf(":");
          if (colon > 0) decls[part.slice(0, colon).trim()] = part.slice(colon + 1).trim();
        }
        for (const selector of head.split(",")) rules.push({ media, selector: selector.trim(), decls });
      }
      at = close;
    }
  };
  walk(source.replace(/\/\*[\s\S]*?\*\//g, ""), "");
  return rules;
}

/** Whether a media query holds on a view; a condition this model does not know never holds. */
function applies(media: string, view: View): boolean {
  if (media === "") return true;
  const conditions = [...media.matchAll(/\(([^)]+)\)/g)].map((m) => m[1]!.replace(/\s+/g, " ").trim());
  return conditions.length > 0 && conditions.every((condition) => {
    if (condition === "orientation: portrait") return view.height >= view.width;
    if (condition === "orientation: landscape") return view.width > view.height;
    const max = /^max-(width|height): (\d+)px$/.exec(condition);
    return max ? view[max[1] as keyof View] <= Number(max[2]) : false;
  });
}

const px = (value: string | undefined): number => {
  const m = /^(-?[\d.]+)(rem|px)$/.exec(value ?? "");
  if (!m) throw new Error(`not a length: ${value}`);
  return Number(m[1]) * (m[2] === "rem" ? 16 : 1);
};

/** The weapon cluster as the style sheet lays it out on a view: its size, and the grid cell and size of each button. */
function cluster(rules: CssRule[], view: View, names: string[]) {
  const style = (selector: string): Record<string, string> => Object.assign({}, ...rules.filter((r) => r.selector === selector && applies(r.media, view)).map((r) => r.decls));
  const weapons = style(".weapons");
  const columns = weapons["grid-template-columns"]!.split(/\s+/).length;
  const rows = weapons["grid-template-rows"]!.split(/\s+/).length;
  const [rowGap, columnGap = rowGap] = weapons.gap!.split(/\s+/).map(px) as [number, number | undefined];
  const padding = px(weapons.padding);
  const buttons = names.map((name) => {
    const s = style(`.action-${name}`);
    const [first, last] = s["grid-column"]!.split("/").map((n) => Number(n.trim()));
    return {
      name, column: first!, span: last === undefined ? 1 : last - first!, row: Number(s["grid-row"]),
      width: Math.max(px(s.width), s["min-width"] ? px(s["min-width"]) : 0), height: Math.max(px(s.height), s["min-height"] ? px(s["min-height"]) : 0),
    };
  });
  const widest = (column: number) => Math.max(0, ...buttons.filter((b) => b.span === 1 && b.column === column).map((b) => b.width));
  const tallest = (row: number) => Math.max(0, ...buttons.filter((b) => b.row === row).map((b) => b.height));
  const width = Array.from({ length: columns }, (_, i) => widest(i + 1)).reduce((a, b) => a + b, 0) + (columns - 1) * columnGap + 2 * padding;
  const height = Array.from({ length: rows }, (_, i) => tallest(i + 1)).reduce((a, b) => a + b, 0) + (rows - 1) * rowGap + 2 * padding;
  const cells = buttons.flatMap((b) => Array.from({ length: b.span }, (_, i) => `${b.column + i},${b.row}`));
  return { columns, rows, buttons, width, height, cells };
}

describe("WRECK-T40: the touch weapon cluster and the mine disc", () => {
  it("WRECK-T40: the Mine button has its own place in the touch weapon cluster", () => {
    render(createElement(TouchControls, { controls: createDrivingControls({ storage: null, getGamepads: () => [] }) }));
    const group = screen.getByRole("group", { name: "Weapon controls" });
    const names = [...group.querySelectorAll("button")].map((b) => b.className.split(" ").find((c) => c.startsWith("action-"))!.slice("action-".length));
    expect(names).toContain("mine");
    expect(screen.getByRole("button", { name: "Mine" }).parentElement).toBe(group);
    const rules = parseCss(readFileSync("src/styles.css", "utf8"));

    // The page's side margins leave the touch layer 48 px narrower than the phone, as measured on a portrait phone.
    const steerWidth = (view: View): number => view.width - 48 - cluster(rules, view, names).width;
    for (const view of [{ width: 320, height: 568 }, { width: 360, height: 640 }, { width: 390, height: 844 }, { width: 640, height: 360 }, { width: 1280, height: 800 }]) {
      const laid = cluster(rules, view, names);
      // Still two columns, every button on a cell of its own and inside the grid, and each big enough for a thumb.
      expect(laid.columns).toBe(2);
      expect(new Set(laid.cells).size).toBe(laid.cells.length);
      for (const b of laid.buttons) {
        expect(b.column + b.span - 1).toBeLessThanOrEqual(laid.columns);
        expect(b.row).toBeLessThanOrEqual(laid.rows);
        expect(b.width).toBeGreaterThanOrEqual(44);
        expect(b.height).toBeGreaterThanOrEqual(44);
      }
    }
    // On a narrow portrait phone the cluster leaves the steering pad as much room as the two-column cluster did.
    expect(steerWidth({ width: 320, height: 568 })).toBeGreaterThanOrEqual(75);
    expect(steerWidth({ width: 360, height: 640 })).toBeGreaterThanOrEqual(115);
    // A short landscape view still fits the whole stack inside the city view's minimum height.
    expect(cluster(rules, { width: 640, height: 360 }, names).height).toBeLessThanOrEqual(260);
  });

  it("WRECK-T40: the mine disc lies above the sidewalk slab so a curbside mine is not hidden under it", async () => {
    const { buildCityGeometry, MINE_DISC_Y } = await vi.importActual<typeof import("../../src/game/CityScene")>("../../src/game/CityScene");
    const positions = buildCityGeometry(city).sidewalks!.getAttribute("position");
    let top = 0;
    for (let i = 0; i < positions.count; i += 1) top = Math.max(top, positions.getY(i));
    expect(top).toBeGreaterThan(0);
    expect(MINE_DISC_Y).toBeGreaterThan(top);
    expect(MINE_DISC_Y).toBeLessThan(top + 0.2);
  });
});
