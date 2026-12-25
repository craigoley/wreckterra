import { createHash } from "node:crypto";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import midtown from "../../public/maps/midtown/city.json";
import App from "../../src/App";
import WorldDrive from "../../src/game/WorldDrive";
import { VEHICLES, useDriverControls, type CityBattleProps } from "../../src/game/VehicleScene";
import type { LatLon } from "../../src/maps/city-cache";
import type { CityData } from "../../src/maps/city-compiler";
import { parseCity } from "../../src/maps/midtown";
import { limitToPlaySquare, LIVE_HALF_SIZE_M, OPENMAPTILES_ATTRIBUTION, type LiveCityOutcome } from "../../src/maps/tile-city";
import { createCellLattice, handoffFor, MAX_SQUARES_IN_MEMORY } from "../../src/maps/world-cells";
import { createProgressStore } from "../../src/progress/profile";
import { createCityMatch, ENCOUNTER_BOTS, ENCOUNTER_MIN_GAP_M, MATCH_TICKS, PLAYER_ID, type CityMatchAuthority, type CombatOptions } from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_SECONDS, type SimEvent } from "../../src/sim/contracts";
import { DIFFICULTIES, difficultyRules } from "../../src/sim/difficulty";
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

const city = parseCity(midtown);

function replay(freeDrive: NonNullable<CombatOptions["freeDrive"]>) {
  const match = createCityMatch(city, { seed: 28, freeDrive });
  const frames = [];
  for (let tick = 0; tick < 240; tick += 1) {
    match.submitInput({ v: CONTRACT_VERSION, tick, playerId: PLAYER_ID, steer: tick % 60 < 30 ? 0.2 : 0,
      throttle: tick < 180 ? 0.7 : 0, brake: tick >= 180, fire: true, missile: tick === 0 });
    match.advance(TICK_SECONDS);
    const snapshot = match.snapshot();
    expect(snapshot.match.botsAlive).toBe(0);
    frames.push({ snapshot, events: match.drainEvents() });
  }
  return frames;
}

it("WRECK-T28: a free drive without an encounter replays exactly as before", () => {
  const start = { ...city.spawns[2]!, vx: 4, vz: 3 };
  const baseline = [replay({}), replay({ start })];
  expect([replay({ encounter: undefined }), replay({ start, encounter: undefined })]).toEqual(baseline);
  const trace = JSON.stringify(baseline, (_key, value) => typeof value === "number" ? Number(value.toFixed(6)) : value);
  // Taken again on purpose when cars became nearly as fast off the road as on it.
  expect(createHash("sha256").update(trace).digest("hex")).toBe("49314fabbf31e4c4b46f1a8f65784c824deb5d20407e7fc64e468b95990b46d2");
});

it("WRECK-T28: an encounter puts armed bots on the streets away from the entry and never ends the drive", () => {
  expect(ENCOUNTER_BOTS).toBe(2);
  expect(ENCOUNTER_MIN_GAP_M).toBe(80);
  const start = { ...city.spawns[0]!, vx: 0, vz: 0 };
  for (const { id: difficulty } of DIFFICULTIES) {
    const options = { seed: 28, difficulty, freeDrive: { start, encounter: { bots: ENCOUNTER_BOTS } } };
    const match = createCityMatch(city, options);
    const initial = match.snapshot();
    expect(initial).toEqual(createCityMatch(city, options).snapshot());
    expect(initial.match).toMatchObject({ botsAlive: 2, status: "running", difficulty, timeLimitTicks: 0 });
    expect(initial.pickups).toEqual([]);
    for (const bot of initial.vehicles.slice(1)) {
      expect(bot).toMatchObject({ alive: true, bot: true, missiles: expect.any(Number) });
      expect(bot.missiles).toBeGreaterThan(0);
      expect(city.spawns.slice(1)).toContainEqual({ x: bot.x, z: bot.z, heading: bot.heading });
      expect(Math.hypot(bot.x - start.x, bot.z - start.z)).toBeGreaterThanOrEqual(80);
    }
    const events: SimEvent[] = [];
    for (let tick = 0; tick <= MATCH_TICKS; tick += 1) {
      match.advance(TICK_SECONDS);
      events.push(...match.drainEvents());
    }
    const hit = events.find((event) => event.kind === "hit" && event.targetId === PLAYER_ID && event.playerId.startsWith("bot-"));
    expect(hit?.tick).toBeGreaterThanOrEqual(difficultyRules(difficulty).botGraceTicks);
    expect(match.snapshot()).toMatchObject({ tick: MATCH_TICKS + 1, match: { status: "running", endedTick: null } });
    expect(events.some((event) => event.kind === "match-ended")).toBe(false);
  }

  const spawnCount = (spawns: CityData["spawns"], bots: number, startX = 0) => createCityMatch({ ...city, spawns }, {
    seed: 28, freeDrive: { start: { x: startX, z: 0, heading: 0, vx: 0, vz: 0 }, encounter: { bots } },
  }).snapshot().match.botsAlive;
  const spawn = (x: number) => ({ x, z: 0, heading: 0 });
  const spawns = [spawn(0), spawn(80), spawn(120), spawn(160)];
  expect(spawnCount(spawns, 4)).toBe(2);
  expect(spawnCount(spawns, 1.9)).toBe(1);
  expect(spawnCount(spawns, -1)).toBe(0);
  expect(spawnCount([spawn(0)], 2)).toBe(0);
  expect(spawnCount([spawn(0), spawn(90), spawn(189), spawn(city.bounds.maxX + 20)], 2, 110)).toBe(0);
}, 30_000);

function track(origin: LatLon, extraSpawns: number[] = [], firstX = 0, z = 0): CityData {
  const road = { ...city.roads[0]!, points: [[-350, z], [350, z]] as [number, number][], nodeIds: [1, 2], width: 12 };
  const edge = { length: 700, roadId: road.id, width: road.width };
  return limitToPlaySquare({
    ...city, origin, buildings: [], parks: [], sidewalks: [], trees: [], lamps: [], roads: [road],
    graph: { nodes: [{ id: 1, x: -350, z }, { id: 2, x: 350, z }],
      edges: [{ from: 0, to: 1, ...edge }, { from: 1, to: 0, ...edge }] },
    spawns: [{ x: firstX, z, heading: Math.PI / 2 }, ...extraSpawns.map((x) => ({ x, z, heading: -Math.PI / 2 }))],
  });
}

const live = (square: CityData): LiveCityOutcome => ({ ok: true, city: square, from: "network", stats: null, notes: [] });

function manualFrames() {
  let time = 0;
  let next = 0;
  const queue = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { queue.set(++next, callback); return next; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => queue.delete(id));
  function frame() {
    time += 100;
    for (const [id, callback] of [...queue]) {
      queue.delete(id);
      callback(time);
    }
  }
  return {
    run: (count: number) => act(() => { for (let i = 0; i < count; i += 1) frame(); }),
    until: (done: () => boolean) => {
      let reached = false;
      act(() => { for (let i = 0; i <= 1800 && !(reached = done()); i += 1) frame(); });
      expect(reached).toBe(true);
    },
  };
}

const key = (name: string, down: boolean) => (down ? fireEvent.keyDown : fireEvent.keyUp)(window, { key: name });
const match = () => drawn.current!.match as CityMatchAuthority;
const square = () => drawn.current!.city;
const botsAlive = () => match().snapshot().match.botsAlive;

it("WRECK-T28: each square meets its encounter once per drive and the first square stays calm", async () => {
  const frames = manualFrames();
  const place = { lat: 0, lon: 1, name: "Test drive" };
  const lattice = createCellLattice(place);
  const centre = (i: number) => {
    const result = lattice.neighbourCell(i, 0);
    if (!result.ok) throw new Error(result.reason);
    return result.center;
  };
  const makeSquare = (point: LatLon) => track(point, point.lon <= centre(1).lon ? [125, 200] : []);
  let finishLoad: (() => void) | undefined;
  const loadCity = vi.fn((point: LatLon) => new Promise<LiveCityOutcome>((resolve) => {
    finishLoad = () => { finishLoad = undefined; resolve(live(makeSquare(point))); };
  }));
  const entered = vi.fn<(city: CityData) => void>();
  function TestDrive() {
    const controls = useDriverControls();
    return <WorldDrive place={place} city={makeSquare(centre(0))} loadCity={loadCity} vehicle={VEHICLES[0]} controls={controls}
      muted onSoundChange={() => undefined} onLeave={() => undefined} onEnterCity={entered} />;
  }
  render(<TestDrive />);
  expect(botsAlive()).toBe(0);

  async function enter(i: number, request = true) {
    const previous = entered.mock.calls.length;
    const requests = loadCity.mock.calls.length;
    if (request) {
      frames.until(() => finishLoad !== undefined);
      expect(loadCity).toHaveBeenLastCalledWith(centre(i), expect.any(Function), expect.any(AbortSignal));
      await act(async () => { finishLoad!(); });
    }
    frames.until(() => entered.mock.calls.length > previous);
    expect(loadCity).toHaveBeenCalledTimes(requests + Number(request));
    expect(square().origin).toEqual(centre(i));
  }

  key("ArrowUp", true);
  await enter(1);
  expect(botsAlive()).toBe(2);
  key("ArrowUp", false);
  key("ArrowDown", true);
  await enter(0, false);
  expect(botsAlive()).toBe(0);
  key("ArrowDown", false);
  key("ArrowUp", true);
  await enter(1, false);
  expect(botsAlive()).toBe(0);
  for (let i = 2; i <= MAX_SQUARES_IN_MEMORY + 1; i += 1) await enter(i);

  key("ArrowUp", false);
  key("ArrowDown", true);
  for (let i = MAX_SQUARES_IN_MEMORY; i >= 2; i -= 1) await enter(i, false);
  await enter(1);
  expect(botsAlive()).toBe(0);
});

it("WRECK-T28: a wrecked car drives on in the same square and the drive still earns nothing", async () => {
  const frames = manualFrames();
  const place = { lat: 41.8819, lon: -87.6278 };
  const lattice = createCellLattice(place);
  const east = lattice.neighbourCell(1, 0);
  const beyond = lattice.neighbourCell(1, 1);
  if (!east.ok || !beyond.ok) throw new Error("Expected neighbouring squares in Chicago");
  let finishLoad: (() => void) | undefined;
  const loadCity = vi.fn(async (point: LatLon) => {
    if (point.lat === beyond.center.lat && point.lon === beyond.center.lon) return new Promise<LiveCityOutcome>((resolve) => {
      finishLoad = () => resolve(live(track(point)));
    });
    if (point.lon === east.center.lon) return live(track(point, [-155, 300], 0, 270));
    return live(track(point, [], 295, 270));
  });
  const before = createProgressStore().state().profile;
  render(<App loadCity={loadCity} createMap={async () => ({ show() {}, destroy() {} })} />);
  fireEvent.click(screen.getByRole("button", { name: "The Loop, Chicago" }));
  fireEvent.click(screen.getByRole("button", { name: /Rivet/ }));
  fireEvent.click(screen.getByRole("radio", { name: /^Hard/ }));
  fireEvent.click(screen.getByRole("button", { name: "World Drive" }));
  await screen.findByLabelText("Rendered city");
  fireEvent.click(screen.getByRole("switch", { name: "Sound" }));
  const loops = activeLoopCount();
  key("ArrowUp", true);
  frames.until(() => loadCity.mock.calls.length === 2);
  await act(async () => {});
  frames.until(() => handoffFor(match().playerMotion(), east.stepMetres)?.di === 1);
  expect(square().origin).toEqual(east.center);
  expect(match().snapshot().match).toMatchObject({ difficulty: "hard", botsAlive: 2 });

  key("ArrowUp", false);
  key("b", true);
  key(" ", true);
  // Soften the first bot with missiles as it approaches, then use Rivet's close-range shockwave.
  frames.until(() => {
    const [player, firstBot] = match().snapshot().vehicles;
    return firstBot!.x - player!.x < 95;
  });
  for (let missile = 0; missile < 4; missile += 1) {
    key("q", true);
    frames.run(1);
    key("q", false);
    frames.run(8);
  }
  frames.until(() => {
    const [player, firstBot] = match().snapshot().vehicles;
    return !firstBot!.alive || Math.hypot(firstBot!.x - player!.x, firstBot!.z - player!.z) <= 9;
  });
  key("e", true);
  frames.run(1);
  key("e", false);
  frames.until(() => botsAlive() < 2);
  expect(drawn.current!.bus.current.events.filter((event) => event.kind === "wrecked")).toContainEqual(expect.objectContaining({ byId: PLAYER_ID }));
  key(" ", false);
  key("b", false);
  expect(screen.getByText("Wrecked on this drive: 1")).toBeTruthy();
  key("ArrowUp", true);
  key("ArrowRight", true);
  frames.until(() => match().playerMotion().heading < 0.1);
  key("ArrowRight", false);
  frames.until(() => handoffFor(match().playerMotion(), east.stepMetres)?.dj === 1);
  key("ArrowUp", false);
  key("b", true);
  frames.until(() => !match().snapshot().vehicles[0]!.alive);
  expect(screen.getByText("Wrecked", { exact: true })).toBeTruthy();
  expect(handoffFor(match().playerMotion(), east.stepMetres)).toEqual({ di: 0, dj: 1 });
  expect(finishLoad).toBeDefined();
  await act(async () => { finishLoad!(); });
  frames.run(20);
  expect(square().origin).toEqual(east.center);

  const wreck = match();
  fireEvent.click(screen.getByRole("button", { name: "Drive on" }));
  const recovered = match().snapshot();
  expect(match()).not.toBe(wreck);
  expect(square().origin).toEqual(east.center);
  expect(recovered.vehicles).toMatchObject([{ alive: true, bot: false, ...square().spawns[0]! }]);
  expect(recovered.match).toMatchObject({ difficulty: "hard", botsAlive: 0, status: "running" });
  expect(screen.getByText("Wrecked on this drive: 1")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Drive on" })).toBeNull();
  expect(screen.getByText(OPENMAPTILES_ATTRIBUTION)).toBeTruthy();
  expect(screen.getByRole("switch", { name: "Sound" }).getAttribute("aria-checked")).toBe("false");
  expect(activeLoopCount()).toBe(loops);
  act(() => window.dispatchEvent(new Event("pagehide")));
  frames.run(3);
  expect(match().snapshot().tick).toBe(0);
  fireEvent.click(screen.getByRole("button", { name: /tap to resume/ }));
  frames.run(3);
  expect(match().snapshot().tick).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole("button", { name: "Leave" }));
  expect(screen.getByRole("region", { name: "Start screen" })).toBeTruthy();
  expect(createProgressStore().state().profile).toEqual(before);
});
