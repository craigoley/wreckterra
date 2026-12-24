import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../../src/App";
import cityFile from "../../public/maps/midtown/city.json";
import { createDrivingControls } from "../../src/game/input";
import { RUNNING } from "../../src/game/lifecycle";
import { DriveHud } from "../../src/game/Hud";
import { minesOut, TouchControls } from "../../src/game/TouchControls";
import WorldDrive from "../../src/game/WorldDrive";
import { bindMatchRuntime, VEHICLES } from "../../src/game/VehicleScene";
import { parseCity } from "../../src/maps/midtown";
import { createCityMatch, MINE_COOLDOWN_TICKS, SPECIAL_COOLDOWN_TICKS } from "../../src/sim/combat";

vi.mock("../../src/game/VehicleScene", async (original) => ({
  ...(await original<typeof import("../../src/game/VehicleScene")>()),
  // The 3D view is not under test, and this DOM has no WebGL to give it.
  CityBattle: () => null,
}));

const city = parseCity(cityFile);

/** Animation frames under the test's hand, so a match moves only when it says so. */
function handFrames() {
  let now = 0;
  let next = 1;
  const waiting = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { waiting.set(next, callback); return next++; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { waiting.delete(id); });
  vi.spyOn(performance, "now").mockImplementation(() => now);
  return (count: number) => act(() => {
    for (let i = 0; i < count; i += 1) {
      now += 1000 / 60;
      const due = [...waiting.values()];
      waiting.clear();
      for (const callback of due) callback(now);
    }
  });
}

let frames: ReturnType<typeof handFrames>;
beforeEach(() => { localStorage.clear(); frames = handFrames(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const pausePanel = () => screen.queryByRole("button", { name: /tap to resume/ });
const clock = () => screen.getByLabelText("Time left").textContent;

async function startMatch() {
  render(createElement(App, { loadCity: async () => ({ ok: true, city }) as never, createMap: async () => ({ show() {}, destroy() {} }) }));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Play" })); });
  frames(30);
}

const css = readFileSync("src/styles.css", "utf8");
/** The declarations a selector has outside any media rule. */
const plain = (selector: string): string => {
  const sheet = document.createElement("style");
  sheet.textContent = css;
  document.head.append(sheet);
  const found = [...sheet.sheet!.cssRules].filter((rule) => (rule as CSSStyleRule).selectorText === selector).map((rule) => (rule as CSSStyleRule).style.cssText).join(" ");
  sheet.remove();
  return found;
};

describe("the start screen", () => {
  it("Play is the first control of the start screen and says what it starts", () => {
    render(createElement(App, { createMap: async () => ({ show() {}, destroy() {} }) }));
    const start = screen.getByRole("region", { name: "Start screen" });
    expect(start.querySelector("button, a[href], input, select, textarea")).toBe(within(start).getByRole("button", { name: "Play" }));
    const bar = start.querySelector(".play-bar")!;
    expect(bar.textContent).toContain("Midtown Manhattan, New York · Switchback · Easy");
    fireEvent.click(screen.getByRole("button", { name: "Shibuya, Tokyo" }));
    fireEvent.click(screen.getByRole("button", { name: /Rivet/ }));
    fireEvent.click(screen.getByRole("radio", { name: /Hard/ }));
    expect(bar.textContent).toContain("Shibuya, Tokyo · Rivet · Hard");
  });

  it("a long address is cut short in the play bar, and the car and level never are", () => {
    render(createElement(App, { createMap: async () => ({ show() {}, destroy() {} }) }));
    const [place, setup] = [".play-place", ".play-setup"].map((name) => document.querySelector(`.play-choice ${name}`)!);
    expect(place!.textContent).toBe("Midtown Manhattan, New York");
    expect(setup!.textContent).toBe("Switchback · Easy");
    // Each has a line of its own, and only the place's line hides what does not fit.
    expect(plain(".play-choice")).toMatch(/display: grid/);
    expect(plain(".play-choice")).not.toMatch(/overflow|max-height/);
    expect(plain(".play-place")).toMatch(/overflow: hidden; text-overflow: ellipsis; white-space: nowrap/);
    expect(plain(".play-setup")).not.toMatch(/overflow|nowrap/);
  });

  it("the play bar is gone once a match loads", async () => {
    await startMatch();
    expect(screen.getByRole("region", { name: "Combat city" })).toBeTruthy();
    expect(document.querySelector(".play-bar")).toBeNull();
  });
});

describe("the player's own pause", () => {
  it("the Pause button holds the match and a tap carries on from the same moment", async () => {
    await startMatch();
    frames(60);
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(pausePanel()).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();
    const held = clock();
    frames(600);
    expect(clock()).toBe(held);
    fireEvent.click(pausePanel()!);
    expect(pausePanel()).toBeNull();
    // Ten seconds went by behind the panel. None of them is played now.
    frames(5);
    expect(clock()).toBe(held);
    frames(120);
    expect(clock()).not.toBe(held);
  });

  it("Escape and P pause and resume once per press", async () => {
    await startMatch();
    for (const key of ["Escape", "p", "P"]) {
      fireEvent.keyDown(window, { key });
      expect(pausePanel(), key).toBeTruthy();
      fireEvent.keyDown(window, { key, repeat: true });
      expect(pausePanel(), `${key} held down`).toBeTruthy();
      fireEvent.keyDown(window, { key });
      expect(pausePanel(), `${key} again`).toBeNull();
    }
    fireEvent.keyDown(window, { key: "p", ctrlKey: true });
    fireEvent.keyDown(window, { key: "p", metaKey: true });
    expect(pausePanel()).toBeNull();
  });

  it("leaves the match from the pause", async () => {
    await startMatch();
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Leave the match" }));
    expect(screen.getByRole("region", { name: "Start screen" })).toBeTruthy();
  });

  it("a finished match cannot be paused", async () => {
    await startMatch();
    for (let i = 0; i < 80 && !screen.queryByRole("dialog", { name: "Match results" }); i += 1) frames(300);
    expect(screen.getByRole("dialog", { name: "Match results" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(pausePanel()).toBeNull();
  });

  it("a match with nothing to draw it cannot be paused by the player", () => {
    const loop = { pause: vi.fn(), resume: vi.fn(), stop: vi.fn(), running: true };
    const match = createCityMatch(city, { seed: 1 });
    const runtime = bindMatchRuntime({ controls: createDrivingControls({ storage: null, getGamepads: () => [] }), match, loop, surface: null, onChange: vi.fn() });
    expect(runtime.state()).toEqual(RUNNING);
    expect(runtime.hold()).toBe(true);
    expect(runtime.hold()).toBe(false);
    runtime.resume();
    runtime.rendererFailed();
    expect(runtime.hold()).toBe(false);
    runtime.dispose();
  });

  it("a key held through the pause still drives, and one let go during it does not", () => {
    const loop = { pause: vi.fn(), resume: vi.fn(), stop: vi.fn(), running: true };
    const controls = createDrivingControls({ storage: null, getGamepads: () => [] });
    const forget = vi.fn();
    controls.onRelease(forget);
    const runtime = bindMatchRuntime({ controls, match: createCityMatch(city, { seed: 1 }), loop, surface: null, onChange: vi.fn() });
    for (const key of ["ArrowUp", " "]) fireEvent.keyDown(window, { key });
    controls.touch.steerStart(1, 0, 0);
    controls.brake(true, 2);
    expect(controls.sample()).toMatchObject({ throttle: 1, fire: true, brake: true });

    runtime.hold();
    // The fingers are forgotten, the keys are not.
    expect(forget).toHaveBeenCalledTimes(1);
    fireEvent.keyUp(window, { key: " " });
    fireEvent.keyDown(window, { key: "q" });
    runtime.resume();
    // Nor is a missile key pressed behind the panel a shot.
    expect(controls.sample()).toMatchObject({ throttle: 1, fire: false, brake: false, missile: false });

    // Leaving the page is different: it never reports the release, so everything goes.
    runtime.hold();
    fireEvent.blur(window);
    runtime.resume();
    expect(controls.sample().throttle).toBe(0);
    fireEvent.keyDown(window, { key: "ArrowUp" });
    runtime.rendererFailed();
    expect(controls.sample().throttle).toBe(0);
    runtime.dispose();
  });

  it("World Drive pauses the same way", async () => {
    const never = () => new Promise<never>(() => undefined);
    await act(async () => {
      render(createElement(WorldDrive, {
        place: { name: "Midtown", lat: city.origin.lat, lon: city.origin.lon }, city, loadCity: never, vehicle: VEHICLES[0], muted: true,
        controls: createDrivingControls({ storage: null, getGamepads: () => [] }), onSoundChange: vi.fn(), onLeave: vi.fn(), onEnterCity: vi.fn(),
      }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(pausePanel()).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(pausePanel()).toBeNull();
    fireEvent.keyDown(window, { key: "p" });
    expect(pausePanel()).toBeTruthy();
  });
});

describe("the match on the screen", () => {
  it("a match fills the screen, and Play stays at the bottom of the start screen", () => {
    expect(plain(".drive")).toMatch(/position: fixed; inset: 0/);
    expect(plain(".drive-stage")).toMatch(/position: absolute; inset: 0/);
    expect(plain(".city-battle")).toBe("height: 100%;");
    expect(plain(".play-bar")).toMatch(/position: fixed;.*bottom: 0/);
    expect(plain(".start")).toMatch(/padding-bottom: 5\.5rem/);
  });

  it("the map credit is above the touch controls and clear of the steering text", () => {
    const credit = plain(".osm-attribution, .world-drive-credit");
    expect(credit).toMatch(/z-index: 3/);
    expect(plain(".touch-layer")).toMatch(/z-index: 2/);
    expect(plain(".steer-hint")).toMatch(/bottom: 1\.9rem/);
    // A World Drive has a second line of credit, up to 1.25rem and a line higher; its steering text stands above both.
    expect(plain(".world-drive-credit")).toMatch(/bottom: calc\(.*1\.25rem\)/);
    expect(plain(".world-drive .steer-hint")).toMatch(/bottom: calc\(.*3rem\)/);
  });

  it("each weapon button shows its own count or wait", () => {
    const car = { ...createCityMatch(city, { seed: 1 }).snapshot().vehicles[0]!, missiles: 3, specialCooldown: SPECIAL_COOLDOWN_TICKS / 2, mineCooldown: 0 };
    const controls = createDrivingControls({ storage: null, getGamepads: () => [] });
    const view = render(createElement(TouchControls, { controls, car }));
    const button = (name: string) => screen.getByRole("button", { name });
    const badge = (name: string) => button(name).querySelector(".action-badge")?.textContent;
    expect(badge("Missile")).toBe("3");
    expect(badge("Special")).toBe("10");
    expect(button("Special").style.getPropertyValue("--wait")).toBe("0.5");
    expect(button("Special").className).toContain("action-waiting");
    expect(badge("Mine")).toBeUndefined();
    expect(button("Mine").className).not.toContain("action-waiting");
    view.rerender(createElement(TouchControls, { controls, car: { ...car, missiles: 0, specialCooldown: 0, mineCooldown: MINE_COOLDOWN_TICKS } }));
    expect(button("Missile").className).toContain("action-waiting");
    expect(button("Special").className).not.toContain("action-waiting");
    expect(badge("Mine")).toBe("4");
  });

  it("the Mine button and the panel say when every mine is still out", () => {
    const match = createCityMatch(city, { seed: 1, freeDrive: {} });
    let laid = 0;
    for (let i = 0; i < 3 * MINE_COOLDOWN_TICKS + 3; i += 1) {
      match.submitInput({ v: 1, tick: i, playerId: "player-1", steer: 0, throttle: 0, brake: true, mine: true });
      match.advance(1 / 60);
      laid += match.drainEvents().filter((event) => event.kind === "mine-laid").length;
    }
    const snapshot = match.snapshot();
    const car = snapshot.vehicles[0]!;
    // The wait is over, the button is held, and the match still refuses a fourth.
    expect([laid, minesOut(snapshot), car.mineCooldown]).toEqual([3, 3, 0]);
    const controls = createDrivingControls({ storage: null, getGamepads: () => [] });
    const view = render(createElement(TouchControls, { controls, car, mines: 3 }));
    const button = screen.getByRole("button", { name: "Mine" });
    expect(button.querySelector(".action-badge")?.textContent).toBe("3/3");
    expect(button.className).toContain("action-waiting");
    view.rerender(createElement(TouchControls, { controls, car, mines: 2 }));
    expect(button.className).not.toContain("action-waiting");
    render(createElement(DriveHud, { snapshot }));
    expect(screen.getByText("Mine: 3 out")).toBeTruthy();
  });
});
