import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import midtown from "../../public/maps/midtown/city.json";
import WorldDrive from "../../src/game/WorldDrive";
import { VEHICLES, useDriverControls, type CityBattleProps } from "../../src/game/VehicleScene";
import type { LatLon } from "../../src/maps/city-cache";
import type { CityData } from "../../src/maps/city-compiler";
import { parseCity } from "../../src/maps/midtown";
import { limitToPlaySquare, type LiveCityOutcome } from "../../src/maps/tile-city";
import { createCellLattice, handoffFor } from "../../src/maps/world-cells";
import { ENCOUNTER_BOTS, MISSILE_MAX_AMMO, MISSILE_START_AMMO, type CityMatchAuthority } from "../../src/sim/combat";

const drawn = vi.hoisted(() => ({ current: null as CityBattleProps | null }));
vi.mock(import("../../src/game/VehicleScene"), async (original) => ({
  ...await original(),
  CityBattle: (props: CityBattleProps) => { drawn.current = props; return <canvas />; },
}));

afterEach(() => {
  cleanup();
  drawn.current = null;
  vi.unstubAllGlobals();
});

const city = parseCity(midtown);

function track(origin: LatLon, botSpawns: number[] = [], initialX = 0): CityData {
  const road = { ...city.roads[0]!, points: [[-350, 0], [350, 0]] as [number, number][], nodeIds: [1, 2], width: 12 };
  const edge = { length: 700, roadId: road.id, width: road.width };
  return limitToPlaySquare({
    ...city, origin, buildings: [], parks: [], sidewalks: [], trees: [], lamps: [], roads: [road],
    graph: { nodes: [{ id: 1, x: -350, z: 0 }, { id: 2, x: 350, z: 0 }],
      edges: [{ from: 0, to: 1, ...edge }, { from: 1, to: 0, ...edge }] },
    spawns: [{ x: initialX, z: 0, heading: -Math.PI / 2 }, ...botSpawns.map((x) => ({ x, z: 0, heading: Math.sign(x) * -Math.PI / 2 }))],
  });
}

function manualFrames() {
  let time = 0;
  let next = 0;
  const queue = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { queue.set(++next, callback); return next; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => queue.delete(id));
  function frame(ms: number) {
    time += ms;
    for (const [id, callback] of [...queue]) {
      queue.delete(id);
      callback(time);
    }
  }
  return {
    run: (ms = 100) => act(() => frame(ms)),
    until: (done: () => boolean) => {
      act(() => { for (let i = 0; i < 1600 && !done(); i += 1) frame(100); });
      expect(done()).toBe(true);
    },
  };
}

const key = (name: string, down: boolean) => (down ? fireEvent.keyDown : fireEvent.keyUp)(window, { key: name });
const match = () => drawn.current!.match as CityMatchAuthority;
const player = (current = match()) => current.snapshot().vehicles[0]!;
const meter = () => screen.getByRole("meter", { name: "Your health" });
const shownHealth = () => Number(meter().getAttribute("aria-valuenow"));
const shownMissiles = () => Number(/Missiles (\d+)\//.exec(document.body.textContent ?? "")?.[1]);
const hud = () => document.querySelector(".hud") as HTMLElement;
const botMarkers = () => document.querySelectorAll('.radar circle[fill="#e8553f"]').length;

const place = { lat: 0, lon: 1, name: "Test drive" };
const lattice = createCellLattice(place);
const west = lattice.neighbourCell(-1, 0);
const first = lattice.neighbourCell(0, 0);
const east = lattice.neighbourCell(1, 0);
if (!west.ok || !first.ok || !east.ok) throw new Error("Expected three adjacent squares");

function mountDrive(initialCity: CityData) {
  const pending: { point: LatLon; resolve: (outcome: LiveCityOutcome) => void }[] = [];
  const loadCity = vi.fn((point: LatLon) => new Promise<LiveCityOutcome>((resolve) => pending.push({ point, resolve })));
  const entered = vi.fn<(square: CityData) => void>();
  function TestDrive() {
    const controls = useDriverControls();
    return <WorldDrive place={place} city={initialCity} loadCity={loadCity} controls={controls}
      vehicle={VEHICLES[1]} difficulty="hard" muted onSoundChange={() => undefined} onLeave={() => undefined} onEnterCity={entered} />;
  }
  render(<TestDrive />);
  return { pending, entered };
}

it("WRECK-T36: World Drive shows health and missiles but no match clock", () => {
  mountDrive(track(first.center, [], -295));
  const maxHealth = player().maxHealth;
  expect(meter().getAttribute("aria-valuenow")).toBe(String(maxHealth));
  expect(meter().getAttribute("aria-valuemax")).toBe(String(maxHealth));
  const text = hud().textContent ?? "";
  expect(text).toContain(`Missiles ${MISSILE_START_AMMO}/${MISSILE_MAX_AMMO}`);
  expect(text).toContain("No lock");
  expect(text).toMatch(/: ready/);
  expect(within(hud()).getByRole("img", { name: "Radar" })).toBeTruthy();
  expect(hud().classList.contains("hud-critical")).toBe(false);
  expect(screen.queryByLabelText("Time left")).toBeNull();
  expect(screen.queryByRole("button", { name: /Restart/ })).toBeNull();
  expect(screen.queryByText(/Bots left/)).toBeNull();
  expect(screen.getAllByRole("switch", { name: "Sound" })).toHaveLength(1);
});

it("WRECK-T36: the World Drive HUD follows a missile and the lock in an encounter", async () => {
  const frames = manualFrames();
  const { pending } = mountDrive(track(first.center, [], -295));
  async function finishLoad(square: CityData) {
    const job = pending.shift()!;
    await act(async () => { job.resolve({ ok: true, city: square, from: "network", stats: null, notes: [] }); });
    frames.run(0);
    expect(drawn.current!.city).toBe(square);
  }
  expect(botMarkers()).toBe(0);

  key("ArrowUp", true);
  frames.until(() => pending.length > 0);
  frames.until(() => handoffFor(match().playerMotion(), first.stepMetres)?.di === -1);
  await finishLoad(track(west.center, [-120, -40]));
  key("ArrowUp", false);
  expect(botMarkers()).toBe(ENCOUNTER_BOTS);
  // A fresh square's HUD is that square's snapshot, not the last one of the square left behind.
  expect(shownHealth()).toBe(Math.round(player().health));

  // Fire a missile on a tick that is not a cadence boundary: the shown count still follows.
  key("b", true);
  frames.until(() => player().alive && !Number.isInteger(player().health));
  key("q", true);
  frames.run();
  key("q", false);
  frames.until(() => player().missiles < MISSILE_START_AMMO && shownMissiles() === player().missiles);
  expect(shownMissiles()).toBeLessThan(MISSILE_START_AMMO);
  expect(shownHealth()).toBeLessThan(player().maxHealth);
  frames.until(() => Math.abs(shownHealth() - Math.round(player().health)) <= 1 && player().lockId !== null);
  frames.until(() => /LOCKED/.test(hud().textContent ?? ""));
  expect(player().lockId).not.toBeNull();
  key("b", false);
});

it("WRECK-T36: the World Drive HUD follows hits and carries over a square line", async () => {
  const frames = manualFrames();
  const { pending, entered } = mountDrive(track(first.center, [], -295));
  async function finishLoad(square: CityData) {
    const job = pending.shift()!;
    await act(async () => { job.resolve({ ok: true, city: square, from: "network", stats: null, notes: [] }); });
    frames.run(0);
    expect(drawn.current!.city).toBe(square);
  }
  key("ArrowUp", true);
  frames.until(() => pending.length > 0);
  frames.until(() => handoffFor(match().playerMotion(), first.stepMetres)?.di === -1);
  await finishLoad(track(west.center, [-120, -40]));
  key("ArrowUp", false);
  key("b", true);
  frames.until(() => player().alive && !Number.isInteger(player().health));
  key("q", true);
  frames.run();
  key("q", false);
  key("b", false);
  key("ArrowDown", true);
  frames.until(() => entered.mock.calls.length === 2);
  const carried = { health: Math.round(player().health), missiles: player().missiles };
  expect(carried.health).toBeLessThan(player().maxHealth);
  expect(carried.missiles).toBeLessThan(MISSILE_START_AMMO);
  expect(shownHealth()).toBe(carried.health);
  expect(shownMissiles()).toBe(carried.missiles);
  expect(botMarkers()).toBe(0);

  frames.until(() => handoffFor(match().playerMotion(), first.stepMetres)?.di === 1);
  await finishLoad(track(east.center, [120, 40]));
  key("ArrowDown", false);
  expect(botMarkers()).toBe(ENCOUNTER_BOTS);
  expect(shownHealth()).toBe(Math.round(player().health));
  key("b", true);
  // Idle under fire: the shown meter turns critical below 30% while the car is still alive.
  let sawCritical = false;
  for (let i = 0; i < 1600 && player().alive; i += 1) {
    frames.run();
    const current = player();
    if (current.alive && hud().classList.contains("hud-critical")) {
      sawCritical = true;
      expect(shownHealth() / current.maxHealth).toBeLessThan(0.3);
    }
  }
  expect(player().alive).toBe(false);
  expect(sawCritical).toBe(true);
  key("b", false);
  fireEvent.click(screen.getByRole("button", { name: "Drive on" }));
  expect(shownHealth()).toBe(player().maxHealth);
  expect(shownMissiles()).toBe(MISSILE_START_AMMO);
  expect(hud().classList.contains("hud-critical")).toBe(false);
});
