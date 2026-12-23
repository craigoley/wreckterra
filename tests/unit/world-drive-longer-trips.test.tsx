import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import midtown from "../../public/maps/midtown/city.json";
import App from "../../src/App";
import type { CityBattleProps } from "../../src/game/VehicleScene";
import { roundPoint, type LatLon } from "../../src/maps/city-cache";
import { project, type CityData } from "../../src/maps/city-compiler";
import { parseCity } from "../../src/maps/midtown";
import { limitToPlaySquare, LIVE_HALF_SIZE_M, type LiveCityOutcome } from "../../src/maps/tile-city";
import { createCellLattice, handoffFor, MAX_SQUARES_IN_MEMORY, OVERLAP_M, reanchorLattice, WORLD_DRIVE_RADIUS_CELLS as radius } from "../../src/maps/world-cells";
import { createProgressStore } from "../../src/progress/profile";
import { ENCOUNTER_BOTS, type CityMatchAuthority } from "../../src/sim/combat";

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

const origin = { lat: 0, lon: 1 };
const city = parseCity(midtown);

function cell(lattice: ReturnType<typeof createCellLattice>, i: number, j: number) {
  const result = lattice.neighbourCell(i, j);
  if (!result.ok) throw new Error(result.reason);
  return result;
}

it("WRECK-T29: a re-anchored grid keeps the car's square and overlaps its neighbours", () => {
  for (const lat of [0, 40.758, -33.9, 69]) {
    const lattice = createCellLattice({ lat, lon: 1.23456 });
    for (let n = -radius; n <= radius; n += 1) {
      for (const [i, j] of [[radius, n], [n, radius]] as const) {
        const edge = lattice.neighbourCell(i, j);
        if (!edge.ok) continue;
        const anchored = reanchorLattice(edge, "Test point");
        if (!anchored.ok) throw new Error(anchored.reason);
        expect(anchored.cell).toMatchObject({ i: 0, j: 0, center: edge.center, key: edge.key,
          offset: { x: 0, z: 0, eastScale: 1 } });
        expect(anchored.lattice.neighbourCell(radius + 1, 0)).toMatchObject({ ok: false, reason: expect.stringContaining("Test point") });
        for (let di = -1; di <= 1; di += 1) {
          for (let dj = -1; dj <= 1; dj += 1) {
            const { center } = cell(anchored.lattice, di, dj);
            expect(center).toEqual(roundPoint(center));
            const [x, z] = project(center.lat, center.lon, edge.center);
            expect(2 * LIVE_HALF_SIZE_M - Math.abs(x)).toBeGreaterThanOrEqual(2 * OVERLAP_M);
            expect(2 * LIVE_HALF_SIZE_M - Math.abs(z)).toBeGreaterThanOrEqual(2 * OVERLAP_M);
          }
        }
      }
    }
  }

  const polar = cell(createCellLattice({ lat: 69.96, lon: 0 }), 0, -radius);
  const dateline = cell(createCellLattice({ lat: 0, lon: 179.954 }), radius, 0);
  for (const [edge, di, dj, reason] of [[polar, 0, -1, "live tiles can cover"], [dateline, 1, 0, "antimeridian"]] as const) {
    const anchored = reanchorLattice(edge);
    if (!anchored.ok) throw new Error(anchored.reason);
    expect(anchored.lattice.neighbourCell(di, dj)).toMatchObject({ ok: false, reason: expect.stringContaining(reason) });
  }
});

function track(point: LatLon, encounter = false): CityData {
  const road = { ...city.roads[0]!, points: [[-350, 0], [350, 0]] as [number, number][], nodeIds: [1, 2], width: 12 };
  const sideRoad = { ...road, id: road.id + 1, points: [[-350, 250], [350, 250]] as [number, number][], nodeIds: [3, 4] };
  const edge = { length: 700, roadId: road.id, width: road.width };
  const sideEdge = { ...edge, roadId: sideRoad.id };
  return limitToPlaySquare({
    ...city, origin: point, buildings: [], parks: [], sidewalks: [], trees: [], lamps: [],
    roads: [road, sideRoad],
    graph: {
      nodes: [{ id: 1, x: -350, z: 0 }, { id: 2, x: 350, z: 0 }, { id: 3, x: -350, z: 250 }, { id: 4, x: 350, z: 250 }],
      edges: [{ from: 0, to: 1, ...edge }, { from: 1, to: 0, ...edge }, { from: 2, to: 3, ...sideEdge }, { from: 3, to: 2, ...sideEdge }],
    },
    spawns: [{ x: 0, z: 0, heading: Math.PI / 2 },
      ...(encounter ? [150, 250].map((x) => ({ x, z: 250, heading: Math.PI / 2 })) : [])],
  });
}

function deferredCities() {
  const pending: { point: LatLon; resolve: (outcome: LiveCityOutcome) => void }[] = [];
  let peak = 0;
  const loadCity = vi.fn((point: LatLon) => new Promise<LiveCityOutcome>((resolve) => {
    pending.push({ point, resolve });
    peak = Math.max(peak, pending.length);
  }));
  return {
    loadCity, pending, peak: () => peak,
    async settle(outcome?: LiveCityOutcome) {
      const job = pending.shift()!;
      await act(async () => job.resolve(outcome ?? { ok: true, city: track(job.point), from: "network", stats: null, notes: [] }));
    },
  };
}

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
  const run = (count: number, ms?: number) => act(() => { for (let i = 0; i < count; i += 1) frame(ms); });
  function until(done: () => boolean) {
    for (let i = 0; i < 1600 && !done(); i += 1) run(1);
    expect(done()).toBe(true);
  }
  return {
    run,
    until,
    enter() {
      const previous = match();
      until(() => match() !== previous);
    },
  };
}

const match = () => drawn.current!.match as CityMatchAuthority;
const motion = () => match().playerMotion();
const square = () => drawn.current!.city.origin;
const botsAlive = () => match().snapshot().match.botsAlive;
const bots = () => match().snapshot().vehicles.filter((vehicle) => vehicle.bot);
const arrow = (key: "ArrowUp" | "ArrowDown", down: boolean) =>
  (down ? fireEvent.keyDown : fireEvent.keyUp)(window, { key, code: key });

async function openDrive(loader: ReturnType<typeof deferredCities>, start = origin) {
  const frames = manualFrames();
  let pick: ((point: LatLon) => void) | undefined;
  render(<App loadCity={loader.loadCity} createMap={async (_element, options) => {
    pick = options.onPick;
    return { show() {}, destroy() {} };
  }} />);
  await waitFor(() => expect(pick).toBeDefined());
  act(() => pick!(start));
  fireEvent.click(screen.getByRole("button", { name: /Rivet/ }));
  fireEvent.click(screen.getByRole("radio", { name: /^Easy/ }));
  fireEvent.click(screen.getByRole("button", { name: "World Drive" }));
  expect(loader.pending.map(({ point }) => point)).toEqual([start]);
  await loader.settle();
  await screen.findByLabelText("Rendered city");
  return frames;
}

function eastwardCells(start: LatLon) {
  const lattice = createCellLattice(start);
  const edge = cell(lattice, radius, 0);
  const beyond = createCellLattice(edge.center);
  const east = (i: number) => i <= radius ? cell(lattice, i, 0) : cell(beyond, i - radius, 0);
  return east;
}

it("WRECK-T29: a drive carries on past eight squares and stops only where the real map stops", async () => {
  const before = createProgressStore().state().profile;
  const loader = deferredCities();
  const frames = await openDrive(loader);
  const east = eastwardCells(origin);
  const last = radius + 3;
  arrow("ArrowUp", true);
  for (let i = 1; i <= last; i += 1) {
    frames.until(() => loader.pending.length > 0);
    expect(loader.pending.map(({ point }) => point)).toEqual([east(i).center]);
    expect(loader.loadCity).toHaveBeenCalledTimes(i + 1);
    expect(square()).toEqual(east(i - 1).center);
    expect(screen.queryByText(/This is as far as World Drive reaches/)).toBeNull();

    if (i === radius + 1) {
      frames.until(() => handoffFor(motion(), east(radius).stepMetres)?.di === 1);
      const moving = motion();
      expect(moving.vx).toBeGreaterThan(10);
      await loader.settle();
      frames.run(1, 0);
      const carried = motion();
      const [x, z] = project(square().lat, square().lon, east(radius).center);
      expect(Math.hypot(carried.x + x - moving.x, carried.z + z - moving.z)).toBeLessThan(1);
      expect(carried).toMatchObject({ heading: moving.heading, vx: moving.vx, vz: moving.vz });
    } else {
      await loader.settle();
      frames.enter();
    }
    expect(square()).toEqual(east(i).center);
  }

  frames.until(() => loader.pending.length > 0);
  expect(loader.pending.map(({ point }) => point)).toEqual([east(last + 1).center]);
  const reason = "No drivable roads in the next square";
  await loader.settle({ ok: false, kind: "unsupported", reason, fallback: "pinned-midtown", notes: [] });
  frames.run(300);
  expect(screen.getByText(reason)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(square()).toEqual(east(last).center);
  expect(motion().x).toBeGreaterThan(LIVE_HALF_SIZE_M - 5);
  expect(motion().x).toBeLessThan(LIVE_HALF_SIZE_M);
  expect(loader.loadCity).toHaveBeenCalledTimes(last + 2);

  arrow("ArrowUp", false);
  arrow("ArrowDown", true);
  for (let i = last - 1; i > last - MAX_SQUARES_IN_MEMORY; i -= 1) {
    frames.enter();
    expect(square()).toEqual(east(i).center);
    expect(loader.loadCity).toHaveBeenCalledTimes(last + 2);
  }
  frames.until(() => loader.pending.length > 0);
  expect(loader.pending.map(({ point }) => point)).toEqual([east(last - MAX_SQUARES_IN_MEMORY).center]);
  expect(loader.peak()).toBe(1);
  await loader.settle();
  fireEvent.click(screen.getByRole("button", { name: "Leave" }));
  expect(screen.getByRole("region", { name: "Start screen" })).toBeTruthy();
  expect(createProgressStore().state().profile).toEqual(before);

  cleanup();
  const dateline = { lat: 0, lon: 179.954 };
  const coast = deferredCities();
  const coastFrames = await openDrive(coast, dateline);
  const lattice = createCellLattice(dateline);
  arrow("ArrowUp", true);
  for (let i = 1; i <= radius; i += 1) {
    coastFrames.until(() => coast.pending.length === 1);
    expect(coast.pending[0]!.point).toEqual(cell(lattice, i, 0).center);
    await coast.settle();
    coastFrames.enter();
  }
  coastFrames.run(300);
  expect(screen.getByText("World Drive cannot cross the antimeridian.")).toBeTruthy();
  expect(square()).toEqual(cell(lattice, radius, 0).center);
  expect(coast.loadCity).toHaveBeenCalledTimes(radius + 1);
});

it("WRECK-T29: a re-anchor does not respawn the encounter of the square the car is in", async () => {
  const loader = deferredCities();
  const frames = await openDrive(loader);
  const east = eastwardCells(origin);
  arrow("ArrowUp", true);
  for (let i = 1; i <= radius; i += 1) {
    frames.until(() => loader.pending.length > 0);
    expect(loader.pending.map(({ point }) => point)).toEqual([east(i).center]);
    const encountered = track(east(i).center, i === radius);
    await loader.settle({ ok: true, city: encountered, from: "network", stats: null, notes: [] });
    frames.enter();
    expect(square()).toEqual(east(i).center);
  }

  const active = match();
  const firstEncounter = bots();
  expect(botsAlive()).toBe(ENCOUNTER_BOTS);
  frames.until(() => loader.pending.length > 0);
  expect(loader.pending.map(({ point }) => point)).toEqual([east(radius + 1).center]);
  expect(match()).toBe(active);
  expect(match().snapshot().tick).toBeGreaterThan(0);
  expect(botsAlive()).toBe(ENCOUNTER_BOTS);
  await loader.settle();
  frames.enter();
  expect(square()).toEqual(east(radius + 1).center);

  arrow("ArrowUp", false);
  arrow("ArrowDown", true);
  frames.enter();
  expect(square()).toEqual(east(radius).center);
  expect(botsAlive()).toBe(0);
  expect(loader.loadCity).toHaveBeenCalledTimes(radius + 2);

  cleanup();
  const replay = deferredCities();
  const replayFrames = await openDrive(replay, east(radius - 1).center);
  arrow("ArrowUp", true);
  replayFrames.until(() => replay.pending.length === 1);
  expect(replay.pending[0]!.point).toEqual(east(radius).center);
  await replay.settle({ ok: true, city: track(east(radius).center, true), from: "network", stats: null, notes: [] });
  replayFrames.enter();
  expect(bots()).toEqual(firstEncounter);
});
