import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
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

const HUD_EVERY_TICKS = 4;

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
const shownHealth = () => Number(screen.getByRole("meter", { name: "Your health" }).getAttribute("aria-valuenow"));
const shownMissiles = () => Number(/Missiles (\d+)\//.exec(document.body.textContent ?? "")?.[1]);
const botMarkers = () => document.querySelectorAll('svg[aria-label="Radar"] circle[fill="#e8553f"]').length;
const hudBox = () => document.querySelector(".hud")!;

function setup(frames: ReturnType<typeof manualFrames>) {
  const place = { lat: 0, lon: 1, name: "Test drive" };
  const lattice = createCellLattice(place);
  const west = lattice.neighbourCell(-1, 0);
  const first = lattice.neighbourCell(0, 0);
  const east = lattice.neighbourCell(1, 0);
  if (!west.ok || !first.ok || !east.ok) throw new Error("Expected adjacent squares");
  const initialCity = track(first.center, [], -295);
  const pending: { point: LatLon; resolve: (outcome: LiveCityOutcome) => void }[] = [];
  const loadCity = vi.fn((point: LatLon) => new Promise<LiveCityOutcome>((resolve) => pending.push({ point, resolve })));
  const entered = vi.fn<(square: CityData) => void>();
  function TestDrive() {
    const controls = useDriverControls();
    return <WorldDrive place={place} city={initialCity} loadCity={loadCity} controls={controls}
      vehicle={VEHICLES[1]} difficulty="hard" muted onSoundChange={() => undefined} onLeave={() => undefined} onEnterCity={entered} />;
  }
  async function finishLoad(square: CityData) {
    const job = pending.shift()!;
    await act(async () => { job.resolve({ ok: true, city: square, from: "network", stats: null, notes: [] }); });
    frames.run(0);
    expect(drawn.current!.city).toBe(square);
  }
  return { first, west, east, initialCity, pending, entered, finishLoad, TestDrive };
}

it("WRECK-T36: World Drive shows health and missiles but no match clock", () => {
  const { TestDrive } = setup(manualFrames());
  render(<TestDrive />);
  const maxHealth = player().maxHealth;
  const meter = screen.getByRole("meter", { name: "Your health" });
  expect(meter.getAttribute("aria-valuenow")).toBe(String(maxHealth));
  expect(meter.getAttribute("aria-valuemax")).toBe(String(maxHealth));
  expect(screen.getByText(`Missiles ${MISSILE_START_AMMO}/${MISSILE_MAX_AMMO}`)).toBeTruthy();
  expect(screen.getByText("No lock")).toBeTruthy();
  expect(screen.getByText(/: ready$/)).toBeTruthy();
  expect(screen.getByRole("img", { name: "Radar" })).toBeTruthy();
  expect(screen.queryByLabelText("Time left")).toBeNull();
  expect(screen.queryByRole("button", { name: "Restart" })).toBeNull();
  expect(screen.queryByText(/Bots left/)).toBeNull();
  expect(screen.getAllByRole("switch", { name: "Sound" })).toHaveLength(1);
});

it("WRECK-T36: the World Drive HUD follows hits and carries over a square line", async () => {
  const frames = manualFrames();
  const { first, west, east, initialCity, entered, pending, finishLoad, TestDrive } = setup(frames);
  render(<TestDrive />);
  const maxHealth = player().maxHealth;
  expect(shownHealth()).toBe(maxHealth);
  expect(botMarkers()).toBe(0);

  key("ArrowUp", true);
  frames.until(() => pending.length > 0);
  frames.until(() => handoffFor(match().playerMotion(), first.stepMetres)?.di === -1);
  await finishLoad(track(west.center, [-120, -40]));
  key("ArrowUp", false);
  expect(match().snapshot().match.botsAlive).toBe(ENCOUNTER_BOTS);
  frames.run();
  expect(botMarkers()).toBe(ENCOUNTER_BOTS);

  // The bots come to the car: the lock and the damage reach the HUD within one cadence of the sim.
  frames.until(() => player().lockId !== null);
  frames.run();
  expect(screen.getByText("LOCKED")).toBeTruthy();
  frames.until(() => player().alive && player().health < maxHealth);
  const hitTick = match().snapshot().tick;
  frames.until(() => shownHealth() < maxHealth);
  expect(match().snapshot().tick - hitTick).toBeLessThanOrEqual(HUD_EVERY_TICKS * 2);
  expect(hudBox().classList.contains("hud-critical")).toBe(shownHealth() / maxHealth < 0.3);

  // A fired missile lowers the shown count.
  key("q", true);
  frames.run();
  key("q", false);
  frames.until(() => player().missiles === MISSILE_START_AMMO - 1 && shownMissiles() === MISSILE_START_AMMO - 1);
  key("b", true);
  frames.until(() => player().alive && !Number.isInteger(player().health));
  key("b", false);

  // Crossing back shows the carried condition at once, not the old square's snapshot.
  key("ArrowDown", true);
  const westMatch = match();
  frames.until(() => entered.mock.calls.length === 2);
  const carried = player(westMatch);
  expect(drawn.current!.city).toBe(initialCity);
  frames.run();
  expect(shownHealth()).toBe(Math.round(carried.health));
  expect(shownMissiles()).toBe(MISSILE_START_AMMO - 1);
  expect(botMarkers()).toBe(0);

  frames.until(() => handoffFor(match().playerMotion(), first.stepMetres)?.di === 1);
  await finishLoad(track(east.center, [120, 40]));
  key("ArrowDown", false);
  frames.run();
  expect(shownHealth()).toBe(Math.round(player().health));
  expect(shownMissiles()).toBe(MISSILE_START_AMMO - 1);
  expect(botMarkers()).toBe(ENCOUNTER_BOTS);

  // A wreck, then Drive on: a fresh car reads full health and the starting missiles.
  key("b", true);
  frames.until(() => !player().alive);
  key("b", false);
  fireEvent.click(screen.getByRole("button", { name: "Drive on" }));
  frames.run();
  expect(shownHealth()).toBe(maxHealth);
  expect(shownMissiles()).toBe(MISSILE_START_AMMO);
  expect(hudBox().classList.contains("hud-critical")).toBe(false);
});
