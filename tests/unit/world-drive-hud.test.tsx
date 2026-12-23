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
const meter = () => screen.getByRole("meter", { name: "Your health" });
const shownHealth = () => Number(meter().getAttribute("aria-valuenow"));
const hudBox = (container: HTMLElement) => container.querySelector(".hud")!;
const botMarkers = (container: HTMLElement) => container.querySelectorAll('svg.radar circle[fill="#e8553f"]').length;

it("WRECK-T36: World Drive shows health and missiles but no match clock", () => {
  manualFrames();
  const place = { lat: 0, lon: 1, name: "Test drive" };
  const first = createCellLattice(place).neighbourCell(0, 0);
  if (!first.ok) throw new Error("Expected the first square");
  const { center } = first;
  function TestDrive() {
    const controls = useDriverControls();
    return <WorldDrive place={place} city={track(center)} loadCity={vi.fn(() => new Promise<LiveCityOutcome>(() => undefined))}
      controls={controls} vehicle={VEHICLES[1]} muted onSoundChange={() => undefined} onLeave={() => undefined} onEnterCity={() => undefined} />;
  }
  render(<TestDrive />);
  expect(meter().getAttribute("aria-valuenow")).toBe(String(player().maxHealth));
  expect(meter().getAttribute("aria-valuemax")).toBe(String(player().maxHealth));
  expect(screen.getByText(`Missiles ${MISSILE_START_AMMO}/${MISSILE_MAX_AMMO}`)).toBeTruthy();
  expect(screen.getByText("No lock")).toBeTruthy();
  expect(screen.getByText(/: ready$/)).toBeTruthy();
  expect(screen.getByRole("img", { name: "Radar" })).toBeTruthy();
  expect(screen.queryByLabelText("Time left")).toBeNull();
  expect(screen.queryByRole("button", { name: /Restart/ })).toBeNull();
  expect(screen.queryByText(/Bots left/)).toBeNull();
  expect(screen.getAllByRole("switch", { name: "Sound" })).toHaveLength(1);
});

it("WRECK-T36: the World Drive HUD follows hits and carries over a square line", async () => {
  const frames = manualFrames();
  const place = { lat: 0, lon: 1, name: "Test drive" };
  const lattice = createCellLattice(place);
  const west = lattice.neighbourCell(-1, 0);
  const first = lattice.neighbourCell(0, 0);
  const east = lattice.neighbourCell(1, 0);
  if (!west.ok || !first.ok || !east.ok) throw new Error("Expected three adjacent squares");
  const initialCity = track(first.center, [], -295);
  const pending: { point: LatLon; resolve: (outcome: LiveCityOutcome) => void }[] = [];
  const loadCity = vi.fn((point: LatLon) => new Promise<LiveCityOutcome>((resolve) => pending.push({ point, resolve })));
  const entered = vi.fn<(square: CityData) => void>();
  function TestDrive() {
    const controls = useDriverControls();
    return <WorldDrive place={place} city={initialCity} loadCity={loadCity} controls={controls}
      vehicle={VEHICLES[1]} difficulty="hard" muted onSoundChange={() => undefined} onLeave={() => undefined} onEnterCity={entered} />;
  }
  const { container } = render(<TestDrive />);
  const maxHealth = player().maxHealth;
  expect(botMarkers(container)).toBe(0);

  key("ArrowUp", true);
  frames.until(() => pending.length > 0);
  frames.until(() => handoffFor(match().playerMotion(), first.stepMetres)?.di === -1);
  const job = pending.shift()!;
  const square = track(west.center, [-120, -40]);
  await act(async () => { job.resolve({ ok: true, city: square, from: "network", stats: null, notes: [] }); });
  frames.run(0);
  key("ArrowUp", false);
  expect(drawn.current!.city).toBe(square);
  expect(match().snapshot().match.botsAlive).toBe(ENCOUNTER_BOTS);
  // The new square's snapshot is shown at once: a fresh car with the encounter's bots on the radar.
  expect(shownHealth()).toBe(maxHealth);
  expect(botMarkers(container)).toBe(ENCOUNTER_BOTS);

  // A bot ahead gives the car a lock, and the HUD reads it.
  frames.until(() => player().lockId !== null);
  frames.run();
  expect(screen.getByText("LOCKED")).toBeTruthy();

  // Standing still under fire, the shown health follows the car within a few ticks.
  key("b", true);
  frames.until(() => player().alive && player().health < maxHealth);
  frames.run();
  expect(shownHealth()).toBeLessThan(maxHealth);
  expect(Math.abs(shownHealth() - Math.round(player().health))).toBeLessThanOrEqual(HUD_EVERY_TICKS * 2);
  frames.until(() => !player().alive || player().health / maxHealth < 0.3);
  expect(player().alive).toBe(true);
  frames.run();
  expect(hudBox(container).className).toContain("hud-critical");
  key("b", false);

  // A fired missile lowers the shown count.
  key("q", true);
  frames.run();
  key("q", false);
  expect(player().missiles).toBe(MISSILE_START_AMMO - 1);
  expect(screen.getByText(`Missiles ${MISSILE_START_AMMO - 1}/${MISSILE_MAX_AMMO}`)).toBeTruthy();

  // Back over the line the HUD shows the carried condition, not the old square's.
  key("ArrowDown", true);
  frames.until(() => entered.mock.calls.length === 2);
  expect(drawn.current!.city).toBe(initialCity);
  const carried = player();
  expect(carried.health).toBeLessThan(maxHealth);
  frames.run();
  expect(shownHealth()).toBe(Math.round(carried.health));
  expect(screen.getByText(`Missiles ${carried.missiles}/${MISSILE_MAX_AMMO}`)).toBeTruthy();
  expect(botMarkers(container)).toBe(0);

  // Drive on after a wreck starts a fresh car, and the HUD shows it.
  frames.until(() => handoffFor(match().playerMotion(), first.stepMetres)?.di === 1);
  key("ArrowDown", false);
  const eastJob = pending.shift()!;
  const eastSquare = track(east.center, [120, 40]);
  await act(async () => { eastJob.resolve({ ok: true, city: eastSquare, from: "network", stats: null, notes: [] }); });
  frames.run(0);
  expect(drawn.current!.city).toBe(eastSquare);
  expect(botMarkers(container)).toBe(ENCOUNTER_BOTS);
  expect(shownHealth()).toBe(Math.round(carried.health));
  key("b", true);
  frames.until(() => !player().alive);
  key("b", false);
  frames.run();
  fireEvent.click(screen.getByRole("button", { name: "Drive on" }));
  expect(player().alive).toBe(true);
  expect(shownHealth()).toBe(maxHealth);
  expect(screen.getByText(`Missiles ${MISSILE_START_AMMO}/${MISSILE_MAX_AMMO}`)).toBeTruthy();
  expect(hudBox(container).className).not.toContain("hud-critical");
});
