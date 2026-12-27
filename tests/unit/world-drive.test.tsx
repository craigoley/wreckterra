import { createHash } from "node:crypto";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import midtown from "../../public/maps/midtown/city.json";
import App from "../../src/App";
import WorldDrive from "../../src/game/WorldDrive";
import type { CityBattleProps } from "../../src/game/VehicleScene";
import { VEHICLES, useDriverControls } from "../../src/game/VehicleScene";
import { cityCacheKey, roundPoint, type LatLon } from "../../src/maps/city-cache";
import { project, type CityData } from "../../src/maps/city-compiler";
import { parseCity } from "../../src/maps/midtown";
import { limitToPlaySquare, LIVE_HALF_SIZE_M, OPENMAPTILES_ATTRIBUTION, type LiveCityOutcome } from "../../src/maps/tile-city";
import { carryOver, createCellLattice, handoffFor, HANDOFF_HYSTERESIS_M, MAX_SQUARES_IN_MEMORY, OVERLAP_M, WORLD_DRIVE_RADIUS_CELLS } from "../../src/maps/world-cells";
import { createProgressStore } from "../../src/progress/profile";
import { createCityMatch, MATCH_TICKS, PLAYER_ID, type CityMatchAuthority, type CombatOptions } from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_RATE, TICK_SECONDS, type CombatAuthority } from "../../src/sim/contracts";
import { DIFFICULTIES } from "../../src/sim/difficulty";
import { activeLoopCount } from "../../src/sim/world";

const drawn = vi.hoisted(() => ({ current: null as CityBattleProps | null }));
vi.mock(import("../../src/game/VehicleScene"), async (original) => ({
  ...await original(),
  CityBattle: (props: CityBattleProps) => { drawn.current = props; return <canvas aria-label="Rendered city" />; },
}));

afterEach(() => {
  cleanup();
  drawn.current = null;
  vi.unstubAllGlobals();
  localStorage.clear();
});

const pinnedCity = parseCity(midtown);

function replay(options: CombatOptions) {
  const match = createCityMatch(pinnedCity, options);
  const first = match.snapshot();
  expect(first.match.botsAlive).toBe(4);
  expect(first.pickups.length).toBeGreaterThan(0);
  const events = match.drainEvents();
  for (let tick = 0; tick < MATCH_TICKS && match.snapshot().match.status === "running"; tick += 1) {
    driveTick(match, { steer: tick % 90 < 30 ? 0.12 : 0, throttle: tick % 120 < 80 ? 0.7 : 0, fire: tick % 3 === 0 });
    events.push(...match.drainEvents());
  }
  const last = match.snapshot();
  expect(last.match.status).not.toBe("running");
  expect(events.filter((event) => event.kind === "match-ended")).toHaveLength(1);
  return { first, last, events };
}

function driveTick(match: CombatAuthority, command: { steer?: number; throttle?: number; fire?: boolean }) {
  match.submitInput({ v: CONTRACT_VERSION, playerId: PLAYER_ID, tick: match.snapshot().tick, steer: 0, throttle: 0, brake: false, ...command });
  match.advance(TICK_SECONDS);
}

it("WRECK-T26: a match without free drive replays exactly as before", () => {
  const modes: CombatOptions[] = [
    ...DIFFICULTIES.map(({ id }) => ({ seed: 26, difficulty: id })),
    { seed: 26, training: true },
  ];
  const baseline = modes.map(replay);
  expect(modes.map((mode) => replay({ ...mode, freeDrive: undefined }))).toEqual(baseline);
  const traceHash = (runs: typeof baseline) => createHash("sha256").update(JSON.stringify(runs, (_key, value) =>
    typeof value === "number" ? Number(value.toFixed(6)) : value)).digest("hex");
  // Normal, Hard and training: captured from the simulation at 4f501a6, with the Rammer (WRECK-T43, level matches
  // only) and car-to-car impacts (WRECK-T44).
  // WRECK-T51 re-pinned this on purpose: the Minelayer joined the level matches and changed their part of
  // the trace; training has no Minelayer, so training's part is unchanged.
  // All of them, Easy below too, were pinned again on purpose when a wall behind a rival stopped blocking the missile lock.
  // WRECK-T62 re-pinned it on purpose too: see the Easy pin below.
  // Every pin here was taken again when Midtown gained its missing landmarks (The Plaza, 550 Madison Avenue): the map
  // changed and src/sim did not. With the earlier map files the earlier values still come out.
  // Taken again on purpose when cars became nearly as fast off the road as on it, and rivals stopped circling.
  // WRECK-T74 re-pinned this on purpose: a bot's shockwave now follows the level's damage scale.
  // Every pin here was taken again on purpose when the match got its own sine and cosine (src/sim/exact-math.ts), so that it is the same on every device.
  expect(traceHash(baseline.slice(1))).toBe("83bbae79724ce576d0a010e11df08bdbf9c6bbbee4e1dfef93e3141365017700");
  // Easy: pinned again on purpose when its bots began to take turns to shoot.
  // WRECK-T51 re-pinned this on purpose too: the Minelayer joined the Easy level match.
  // WRECK-T62 re-pinned this on purpose: level matches now have three jump ramps and cars launch from them.
  // Training has no ramps, so its part is unchanged (tests/unit/city-ramps.test.tsx pins its trace and World
  // Drive's from before ramps).
  // WRECK-T74 re-pinned this on purpose: a bot's shockwave now follows the level's damage scale (Easy's is 5, not 22).
  expect(traceHash(baseline.slice(0, 1))).toBe("e8d35bfb544d7e7213794c3051b45a6e838d52d8c3944e3b14553538e6d4514e");
}, 30_000);

function cell(lattice: ReturnType<typeof createCellLattice>, i: number, j: number) {
  const result = lattice.neighbourCell(i, j);
  if (!result.ok) throw new Error(result.reason);
  return result;
}

it("WRECK-T26: neighbour squares sit on the rounded-point lattice and overlap", () => {
  for (const lat of [0, 40.758, -33.9, 69.9]) {
    const lattice = createCellLattice({ lat: lat + 0.0002, lon: 1.23456, name: "Test point" });
    const radius = WORLD_DRIVE_RADIUS_CELLS;
    for (let i = -radius; i <= radius; i += 1) {
      for (let j = -radius; j <= radius; j += 1) {
        const here = cell(lattice, i, j);
        expect(here.center).toEqual(roundPoint(here.center));
        expect(here.key).toBe(cityCacheKey(here.center));
        const nextCells = [[i + 1, j], [i, j + 1]].filter(([a, b]) => a! <= radius && b! <= radius);
        for (const [a, b] of nextCells) {
          const { center } = cell(lattice, a!, b!);
          const [x, z] = project(center.lat, center.lon, here.center);
          expect(2 * LIVE_HALF_SIZE_M - Math.abs(x)).toBeGreaterThanOrEqual(2 * OVERLAP_M);
          expect(2 * LIVE_HALF_SIZE_M - Math.abs(z)).toBeGreaterThanOrEqual(2 * OVERLAP_M);
        }
      }
    }
    expect(lattice.neighbourCell(radius + 1, 0)).toMatchObject({ ok: false, reason: expect.stringContaining("Test point") });
  }
  expect(createCellLattice({ lat: 69.999, lon: 0 }).neighbourCell(0, -1)).toMatchObject({ ok: false, reason: expect.any(String) });
  expect(createCellLattice({ lat: 0, lon: 179.999 }).neighbourCell(1, 0)).toMatchObject({ ok: false, reason: expect.any(String) });
});

const place = { lat: 0, lon: 1, name: "Equatorial drive" };

/** A straight, unobstructed test track. Only the test loader can return it. */
function track(origin: LatLon, x = 0): CityData {
  return limitToPlaySquare({
    ...pinnedCity, origin, buildings: [], parks: [], sidewalks: [], trees: [], lamps: [],
    roads: [{ ...pinnedCity.roads[0]!, points: [[-350, 0], [350, 0]], width: 12 }],
    spawns: [{ x, z: 0, heading: Math.PI / 2 }],
  });
}

function deferredCities() {
  const pending: { point: LatLon; settle: (outcome: LiveCityOutcome) => void }[] = [];
  let peak = 0;
  const loadCity = vi.fn((point: LatLon) => new Promise<LiveCityOutcome>((resolve) => {
    pending.push({ point, settle: resolve });
    peak = Math.max(peak, pending.length);
  }));
  const settle = async (failure?: LiveCityOutcome) => {
    const job = pending.shift()!;
    await act(async () => { job.settle(failure ?? live(track(job.point))); });
  };
  return { loadCity, settle, pending, peak: () => peak };
}

const live = (city: CityData): LiveCityOutcome => ({ ok: true, city, from: "network", stats: null, notes: [] });

function manualFrames() {
  let time = 0;
  let next = 0;
  const queue = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { queue.set(++next, callback); return next; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => queue.delete(id));
  function frame(ms = 100) {
    time += ms;
    for (const [id, callback] of [...queue]) {
      queue.delete(id);
      callback(time);
    }
  }
  return {
    run: (count: number, ms?: number) => act(() => { for (let i = 0; i < count; i += 1) frame(ms); }),
    until: (done: () => boolean) => {
      act(() => { for (let i = 0; i < 1600 && !done(); i += 1) frame(); });
      expect(done()).toBe(true);
    },
  };
}

function openDrive(loader: ReturnType<typeof deferredCities>, spawn = 0) {
  const frames = manualFrames();
  const onEnterCity = vi.fn<(city: CityData) => void>();
  function TestDrive() {
    const controls = useDriverControls();
    return <WorldDrive place={place} city={track(place, spawn)} loadCity={loader.loadCity} controls={controls}
      vehicle={VEHICLES[0]} muted onSoundChange={() => undefined} onLeave={() => undefined} onEnterCity={onEnterCity} />;
  }
  render(<TestDrive />);
  return { ...frames, onEnterCity };
}

const motion = () => (drawn.current!.match as CityMatchAuthority).playerMotion();
const arrow = (key: "ArrowUp" | "ArrowDown", down: boolean) =>
  (down ? fireEvent.keyDown : fireEvent.keyUp)(window, { key, code: key });

it("WRECK-T26: the car crosses into a ready square without a jump and waits at a square that is not ready", async () => {
  const lattice = createCellLattice({ lat: 69.9, lon: 6 });
  const west = cell(lattice, 0, 8);
  const east = cell(lattice, 1, 8);
  const line = west.stepMetres.x / 2 + HANDOFF_HYSTERESIS_M;
  const car = { x: line + 0.01, z: 250, heading: 1.2, vx: 34, vz: -4 };
  const moved = carryOver(car, west.offset, east.offset);
  const [degreeX] = project(west.center.lat, west.center.lon + 1, west.center);
  const [movedDegreeX] = project(east.center.lat, east.center.lon + 1, east.center);
  expect(Math.abs((east.center.lon + moved.x / movedDegreeX - west.center.lon - car.x / degreeX) * degreeX)).toBeLessThan(1);
  expect(moved.z).toBeCloseTo(car.z, 5);
  expect(moved).toMatchObject({ heading: car.heading, vx: car.vx, vz: car.vz });
  expect(handoffFor({ x: car.x, z: line + 300 }, west.stepMetres)).toEqual({ di: 1, dj: 1 });
  expect(handoffFor({ ...moved, z: 0 }, east.stepMetres)).toBeNull();
  expect(handoffFor({ x: moved.x - 2 * HANDOFF_HYSTERESIS_M + 0.1, z: 0 }, east.stepMetres)).toBeNull();
  expect(handoffFor({ x: moved.x - 2 * HANDOFF_HYSTERESIS_M - 0.1, z: 0 }, east.stepMetres)).toEqual({ di: -1, dj: 0 });

  const loader = deferredCities();
  const drive = openDrive(loader, 200);
  const loops = activeLoopCount();
  arrow("ArrowUp", true);
  drive.run(30 * TICK_RATE + 1, 1000 * TICK_SECONDS);
  expect(loader.loadCity).toHaveBeenCalledTimes(1);
  expect(drive.onEnterCity).not.toHaveBeenCalled();
  expect(motion().x).toBeGreaterThan(345);
  expect(motion().x).toBeLessThan(LIVE_HALF_SIZE_M);
  expect(screen.getByText("Loading the next streets…")).toBeTruthy();

  await loader.settle({ ok: false, kind: "retryable", reason: "Tiles offline", fallback: "pinned-midtown", notes: [] });
  drive.run(1);
  expect(screen.getByText("Tiles offline")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(loader.pending).toHaveLength(1);
  expect(loader.loadCity).toHaveBeenCalledTimes(2);
  await loader.settle();
  const before = motion();
  drive.run(1, 0);
  const layout = createCellLattice(place);
  expect(motion()).toEqual(carryOver(before, cell(layout, 0, 0).offset, cell(layout, 1, 0).offset));
  expect(drive.onEnterCity).toHaveBeenCalledTimes(1);
  expect(activeLoopCount()).toBe(loops);
  drive.run(100);
  expect(motion().x).toBeGreaterThan(-200);
});

it("WRECK-T26: World Drive loads one square at a time and keeps at most four in memory", async () => {
  const loader = deferredCities();
  const drive = openDrive(loader);
  const lattice = createCellLattice(place);
  arrow("ArrowUp", true);
  for (let i = 1; i <= 5; i += 1) {
    drive.until(() => loader.pending.length > 0);
    expect(loader.pending.map(({ point }) => point)).toEqual([cell(lattice, i, 0).center]);
    // Leave the later requests unresolved while the car travels toward the wall.
    if (i > 1) drive.run(40);
    expect(drive.onEnterCity).toHaveBeenCalledTimes(i - 1);
    expect(loader.loadCity).toHaveBeenCalledTimes(i);
    await loader.settle();
    drive.until(() => drive.onEnterCity.mock.calls.length === i);
    expect(drawn.current!.city.origin).toEqual(cell(lattice, i, 0).center);
    if (i === 1) expect(motion().vx).toBeGreaterThan(10);
  }
  arrow("ArrowUp", false);
  arrow("ArrowDown", true);
  for (let i = 1; i < MAX_SQUARES_IN_MEMORY; i += 1) {
    drive.until(() => drive.onEnterCity.mock.calls.length === 5 + i);
    expect(drawn.current!.city.origin).toEqual(cell(lattice, 5 - i, 0).center);
    expect(loader.loadCity).toHaveBeenCalledTimes(5);
  }
  drive.until(() => loader.pending.length > 0);
  expect(loader.pending.map(({ point }) => point)).toEqual([cell(lattice, 5 - MAX_SQUARES_IN_MEMORY, 0).center]);
  expect(loader.loadCity).toHaveBeenCalledTimes(6);
  await loader.settle();
  drive.until(() => drive.onEnterCity.mock.calls.length === 5 + MAX_SQUARES_IN_MEMORY);
  expect(loader.peak()).toBe(1);
});

it("WRECK-T26: World Drive starts only from its button and earns nothing", async () => {
  const frames = manualFrames();
  const before = createProgressStore().state().profile;
  const refused: LiveCityOutcome = { ok: false, kind: "retryable", reason: "Tiles offline", fallback: "pinned-midtown", notes: [] };
  const loadCity = vi.fn<(point: LatLon) => Promise<LiveCityOutcome>>()
    .mockResolvedValueOnce(refused)
    .mockImplementation(async (point) => live(track(roundPoint(point))));
  const createMap = async () => ({ show: () => undefined, destroy: () => undefined });
  render(<App loadCity={loadCity} createMap={createMap} />);
  fireEvent.click(screen.getByRole("button", { name: "The Loop, Chicago" }));
  fireEvent.click(screen.getByRole("button", { name: /Rivet/ }));
  expect(loadCity).not.toHaveBeenCalled();
  expect(screen.queryByRole("region", { name: "World Drive" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "World Drive" }));
  expect(loadCity).toHaveBeenCalledWith({ lat: 41.8819, lon: -87.6278 }, expect.any(Function));
  expect((await screen.findByRole("alert")).textContent).toBe("Tiles offline");
  expect(screen.queryByRole("button", { name: /Play pinned/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByLabelText("Rendered city");
  expect(screen.getByText(OPENMAPTILES_ATTRIBUTION)).toBeTruthy();
  expect(loadCity).toHaveBeenCalledTimes(2);
  expect(drawn.current!.match.snapshot().vehicles).toMatchObject([{ bot: false, kind: "rivet" }]);
  expect(drawn.current!.match.snapshot().pickups).toEqual([]);
  frames.run(MATCH_TICKS + 2, TICK_SECONDS * 1000);
  expect(drawn.current!.match.snapshot().tick).toBeGreaterThan(MATCH_TICKS);
  expect(drawn.current!.match.snapshot().match).toMatchObject({ status: "running", botsAlive: 0, endedTick: null });
  act(() => window.dispatchEvent(new Event("pagehide")));
  const tick = drawn.current!.match.snapshot().tick;
  frames.run(10);
  expect(drawn.current!.match.snapshot().tick).toBe(tick);
  fireEvent.click(screen.getByRole("button", { name: /tap to resume/ }));
  frames.run(3);
  expect(drawn.current!.match.snapshot().tick).toBeGreaterThan(tick);

  const neighbour = deferredCities();
  const loops = activeLoopCount();
  loadCity.mockImplementationOnce(neighbour.loadCity);
  arrow("ArrowUp", true);
  frames.until(() => neighbour.pending.length === 1);
  const next = cell(createCellLattice({ lat: 41.8819, lon: -87.6278 }), 1, 0);
  expect(neighbour.pending[0]!.point).toEqual(next.center);
  await neighbour.settle();
  frames.run(180);
  expect(drawn.current!.city.origin).toEqual(next.center);
  expect(activeLoopCount()).toBe(loops);

  loadCity.mockImplementationOnce(neighbour.loadCity);
  frames.until(() => neighbour.pending.length === 1);
  fireEvent.click(screen.getByRole("button", { name: "Leave" }));
  expect(screen.getByRole("region", { name: "Start screen" })).toBeTruthy();
  expect(createProgressStore().state().profile).toEqual(before);

  // A build already on the network finishes before the new drive's first square starts.
  fireEvent.click(screen.getByRole("button", { name: "World Drive" }));
  expect(loadCity).toHaveBeenCalledTimes(4);
  await neighbour.settle();
  await screen.findByLabelText("Rendered city");
  expect(loadCity).toHaveBeenCalledTimes(5);
  expect(drawn.current!.city.origin).toEqual({ lat: 41.882, lon: -87.628 });
});
