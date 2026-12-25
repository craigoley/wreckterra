import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import midtown from "../../public/maps/midtown/city.json";
import WorldDrive from "../../src/game/WorldDrive";
import { VEHICLES, useDriverControls, type CityBattleProps } from "../../src/game/VehicleScene";
import type { LatLon } from "../../src/maps/city-cache";
import type { CityData } from "../../src/maps/city-compiler";
import { parseCity } from "../../src/maps/midtown";
import { limitToPlaySquare, type LiveCityOutcome } from "../../src/maps/tile-city";
import { carryOver, createCellLattice } from "../../src/maps/world-cells";
import {
  createCityMatch, ENCOUNTER_BOTS, FOLLOW_RADIUS_M, MAX_BOTS, PLAYER_ID, SPECIAL_COOLDOWN_TICKS,
  type CityMatchAuthority, type CombatOptions, type Follower,
} from "../../src/sim/combat";
import {
  CONTRACT_VERSION, TICK_SECONDS, type CombatSnapshot, type CombatVehicleState, type SimEvent,
} from "../../src/sim/contracts";
import { difficultyRules } from "../../src/sim/difficulty";

const drawn = vi.hoisted(() => ({ current: null as CityBattleProps | null }));
vi.mock(import("../../src/game/VehicleScene"), async (original) => ({
  ...await original(),
  CityBattle: (props: CityBattleProps) => { drawn.current = props; return <canvas />; },
}));

/**
 * The tail test needs two bots a known distance behind the car at the moment it crosses a line, and the
 * real bots would have wandered off in the twenty seconds the car takes to get there. While `on`, a city
 * match reads its first two bots where the test puts them: `near` metres behind the car and `far` metres
 * behind it. Everything else, and every match while `on` is false, is the real simulation.
 */
const stage = vi.hoisted(() => ({ on: false, near: 30, far: 200, placed: [] as CombatVehicleState[] }));
vi.mock(import("../../src/sim/combat"), async (original) => {
  const real = await original();
  const put = (snapshot: CombatSnapshot): CombatSnapshot => {
    // Only the square with an encounter has two bots to move; the match it hands over to has fewer cars.
    if (!stage.on || snapshot.vehicles.length < 3) return snapshot;
    const [car, first, second] = snapshot.vehicles;
    const behind = (bot: CombatVehicleState, gap: number): CombatVehicleState =>
      ({ ...bot, alive: true, x: car!.x - gap, z: car!.z, heading: Math.PI / 2, speed: 0 });
    stage.placed = [
      { ...behind(first!, stage.near), health: 55, missiles: 2, specialCooldown: 123 },
      behind(second!, stage.far),
    ];
    // An undamaged car: the drive back must not depend on how the fight went so far.
    return { ...snapshot, vehicles: [{ ...car!, health: car!.maxHealth }, ...stage.placed] };
  };
  return {
    ...real,
    createCityMatch: (...args: Parameters<typeof real.createCityMatch>) => {
      const match = real.createCityMatch(...args);
      return new Proxy(match, {
        get(target, key) {
          if (key === "snapshot") return () => put(target.snapshot());
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
});

afterEach(() => {
  cleanup();
  drawn.current = null;
  stage.on = false;
  vi.unstubAllGlobals();
});

const city = parseCity(midtown);
const start = { ...city.spawns[0]!, vx: 4, vz: 3 };
const encounter = { bots: ENCOUNTER_BOTS };
const condition = { health: 37, missiles: 1, specialCooldown: 90 };
const follower: Follower = {
  kind: "rivet", x: start.x + 12, z: start.z + 6, heading: 1, speed: 4, condition: { health: 60, missiles: 2, specialCooldown: 30 },
};

function replay(options: CombatOptions) {
  const match = createCityMatch(city, options);
  const frames = [{ snapshot: match.snapshot(), events: match.drainEvents() }];
  for (let tick = 0; tick < 240; tick += 1) {
    match.submitInput({ v: CONTRACT_VERSION, tick, playerId: PLAYER_ID, steer: tick % 60 < 30 ? 0.2 : 0,
      throttle: tick < 180 ? 0.7 : 0, brake: tick >= 180, fire: true, missile: tick === 0, special: tick === 30 });
    match.advance(TICK_SECONDS);
    frames.push({ snapshot: match.snapshot(), events: match.drainEvents() });
  }
  return frames;
}

it("WRECK-T35: a free drive without followers replays exactly as before", () => {
  const drives = [{}, { start }, { encounter }, { start, encounter }, { start, encounter, condition }];
  for (const freeDrive of drives) {
    const baseline = replay({ seed: 35, freeDrive });
    expect(replay({ seed: 35, freeDrive: { ...freeDrive, followers: undefined } })).toEqual(baseline);
    expect(replay({ seed: 35, freeDrive: { ...freeDrive, followers: [] } })).toEqual(baseline);
  }
  // The comparison can tell: a follower in the same drive changes the replay.
  const withEncounter = replay({ seed: 35, freeDrive: { start, encounter } });
  expect(withEncounter[0]!.snapshot.vehicles).toHaveLength(1 + ENCOUNTER_BOTS);
  expect(replay({ seed: 35, freeDrive: { start, encounter, followers: [follower] } })).not.toEqual(withEncounter);

  // Outside a free drive there is nowhere for a follower to go: a skirmish and a training match replay as without.
  for (const mode of [{ seed: 35 }, { seed: 35, difficulty: "hard" as const }, { seed: 35, training: true }]) {
    const baseline = replay(mode);
    // A stray `followers` key beside the options, not inside a free drive, is never read.
    const stray: CombatOptions = Object.assign({ ...mode }, { followers: [follower] });
    expect(replay(stray)).toEqual(baseline);
    expect(replay({ ...mode, freeDrive: undefined })).toEqual(baseline);
  }
  const training = replay({ seed: 35, training: true, freeDrive: { start, encounter } });
  expect(replay({ seed: 35, training: true, freeDrive: { start, encounter, followers: [follower, follower] } })).toEqual(training);
}, 30_000);

function track(origin: LatLon, extraSpawns: number[] = [], firstX = 0): CityData {
  const road = { ...city.roads[0]!, points: [[-350, 0], [350, 0]] as [number, number][], nodeIds: [1, 2], width: 12 };
  const edge = { length: 700, roadId: road.id, width: road.width };
  return limitToPlaySquare({
    ...city, origin, buildings: [], parks: [], sidewalks: [], trees: [], lamps: [], roads: [road],
    graph: { nodes: [{ id: 1, x: -350, z: 0 }, { id: 2, x: 350, z: 0 }],
      edges: [{ from: 0, to: 1, ...edge }, { from: 1, to: 0, ...edge }] },
    spawns: [{ x: firstX, z: 0, heading: Math.PI / 2 }, ...extraSpawns.map((x) => ({ x, z: 0, heading: -Math.PI / 2 }))],
  });
}

it("WRECK-T35: followers start where they were, keep their condition and fire with no grace", () => {
  const square = track(city.origin, [150, 200]);
  const stand = { x: 0, z: 0, heading: Math.PI / 2, vx: 0, vz: 0 };
  const behind = { kind: "voltage", x: -25, z: 0, heading: Math.PI / 2, speed: 0, condition: { health: 40, missiles: 2, specialCooldown: 100 } } satisfies Follower;
  const ahead = {
    kind: "rivet", x: 20, z: 0, heading: -Math.PI / 2, speed: 0, condition: { health: 500, missiles: -3, specialCooldown: 99_999 },
  } satisfies Follower;
  const outside = { ...behind, x: 400 };
  const surplus = { ...behind, x: -60 };
  const options = { seed: 35, difficulty: "easy" } as const;
  const drive = { start: stand, encounter };

  const calm = createCityMatch(square, { ...options, freeDrive: drive });
  const joined = createCityMatch(square, { ...options, freeDrive: { ...drive, followers: [outside, behind, ahead, surplus] } });
  const base = calm.snapshot();
  const first = joined.snapshot();
  expect(base.vehicles).toHaveLength(1 + ENCOUNTER_BOTS);
  // The encounter starts exactly as without followers, then the followers at their given places.
  expect(first.vehicles.slice(0, 1 + ENCOUNTER_BOTS)).toEqual(base.vehicles);
  expect(first.vehicles).toHaveLength(1 + MAX_BOTS);
  expect(first.vehicles.slice(1 + ENCOUNTER_BOTS)).toMatchObject([
    { playerId: "bot-3", bot: true, alive: true, kind: "voltage", x: -25, z: 0, heading: Math.PI / 2, speed: 0, health: 40, missiles: 2, specialCooldown: 100 },
    { playerId: "bot-4", bot: true, alive: true, kind: "rivet", x: 20, z: 0, heading: -Math.PI / 2, speed: 0, health: 150, missiles: 0, specialCooldown: SPECIAL_COOLDOWN_TICKS },
  ]);
  expect(first.match.botsAlive).toBe(MAX_BOTS);
  const spawned = (playerId: string) => ({ v: CONTRACT_VERSION, tick: 0, kind: "spawned", playerId });
  expect(joined.drainEvents()).toEqual([...calm.drainEvents(), spawned("bot-3"), spawned("bot-4")]);

  // A met square has no encounter bots, so the followers are bot-1 onward, and the total is still capped.
  const met = createCityMatch(square, { ...options, freeDrive: { start: stand, followers: [outside, behind, ahead, surplus, behind, ahead] } });
  expect(met.snapshot().vehicles.map(({ playerId }) => playerId)).toEqual([PLAYER_ID, "bot-1", "bot-2", "bot-3", "bot-4"]);
  expect(met.snapshot().vehicles.slice(1, 3)).toMatchObject([{ kind: "voltage", x: -25 }, { kind: "rivet", x: 20 }]);

  // A follower was already in the fight: with the player in range and still, it fires inside the grace.
  const grace = difficultyRules("easy").botGraceTicks;
  const events: SimEvent[] = [];
  for (let tick = 0; tick < grace - 20; tick += 1) {
    joined.advance(TICK_SECONDS);
    events.push(...joined.drainEvents());
  }
  const shotBy = (ids: string[]) => events.filter((event) => event.kind === "shot" && ids.includes(event.playerId));
  expect(shotBy(["bot-3", "bot-4"]).length).toBeGreaterThan(0);
  expect(Math.max(...shotBy(["bot-3", "bot-4"]).map((event) => event.tick))).toBeLessThan(grace);
  expect(shotBy(["bot-1", "bot-2"])).toEqual([]);
}, 30_000);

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
    run: (count: number, ms = 100) => act(() => { for (let i = 0; i < count; i += 1) frame(ms); }),
    until: (done: () => boolean) => {
      let reached = false;
      act(() => { for (let i = 0; i <= 1800 && !(reached = done()); i += 1) frame(100); });
      expect(reached).toBe(true);
    },
  };
}

const live = (square: CityData): LiveCityOutcome => ({ ok: true, city: square, from: "network", stats: null, notes: [] });
const key = (name: string, down: boolean) => (down ? fireEvent.keyDown : fireEvent.keyUp)(window, { key: name });
const match = () => drawn.current!.match as CityMatchAuthority;
const square = () => drawn.current!.city;
const bots = () => match().snapshot().vehicles.filter((car) => car.bot);

it("WRECK-T35: a bot on the car's tail follows it into the next square, and Drive on starts calm", async () => {
  const frames = manualFrames();
  const place = { lat: 0, lon: 1, name: "Test drive" };
  const lattice = createCellLattice(place);
  const cell = (i: number) => {
    const result = lattice.neighbourCell(i, 0);
    if (!result.ok) throw new Error(result.reason);
    return result;
  };
  const [west, middle, east] = [cell(0), cell(1), cell(2)];
  // Square (1, 0) holds the encounter; the squares either side of it have no spare spawns.
  const makeSquare = (point: LatLon) => track(point, point.lon === middle.center.lon ? [125, 200] : []);
  const load: { finish?: () => void } = {};
  const loadCity = vi.fn((point: LatLon) => new Promise<LiveCityOutcome>((resolve) => {
    load.finish = () => { load.finish = undefined; resolve(live(makeSquare(point))); };
  }));
  const entered = vi.fn<(city: CityData) => void>();
  function TestDrive() {
    const controls = useDriverControls();
    return <WorldDrive place={place} city={makeSquare(west.center)} loadCity={loadCity} vehicle={VEHICLES[0]} controls={controls}
      muted onSoundChange={() => undefined} onLeave={() => undefined} onEnterCity={entered} />;
  }
  render(<TestDrive />);
  async function loaded() {
    frames.until(() => load.finish !== undefined);
    await act(async () => { load.finish!(); });
  }

  // Drive east into (1, 0) and meet its encounter.
  key("ArrowUp", true);
  await loaded();
  frames.until(() => entered.mock.calls.length === 1);
  expect(square().origin).toEqual(middle.center);
  expect(match().snapshot().match.botsAlive).toBe(ENCOUNTER_BOTS);

  // Hold the car at the wall of (2, 0) while it loads, then put a bot on its tail and one far behind it.
  frames.until(() => load.finish !== undefined);
  frames.until(() => match().playerMotion().x > 335);
  expect(entered).toHaveBeenCalledTimes(1);
  const before = match().playerMotion();
  stage.on = true;
  await act(async () => { load.finish!(); });
  frames.run(1, 0);
  stage.on = false;
  expect(entered).toHaveBeenCalledTimes(2);
  expect(square().origin).toEqual(east.center);
  const [near, far] = stage.placed as [CombatVehicleState, CombatVehicleState];
  const gap = (bot: CombatVehicleState) => Math.hypot(bot.x - before.x, bot.z - before.z);
  expect(gap(near)).toBeCloseTo(30, 5);
  expect(gap(far)).toBeGreaterThan(FOLLOW_RADIUS_M);

  // The near bot is in the new match with its health and missiles, where it really was; the far one is not.
  const arrived = match().snapshot();
  const carried = carryOver(near, middle.offset, east.offset);
  expect(bots()).toHaveLength(1);
  expect(bots()[0]).toMatchObject({ playerId: "bot-1", kind: near.kind, alive: true, health: 55, missiles: 2, specialCooldown: 123 });
  expect(Math.hypot(bots()[0]!.x - carried.x, bots()[0]!.z - carried.z)).toBeLessThan(1);
  expect(Math.abs(Math.hypot(bots()[0]!.x - arrived.vehicles[0]!.x, bots()[0]!.z - arrived.vehicles[0]!.z) - 30)).toBeLessThan(1);
  expect(arrived.match.botsAlive).toBe(1);

  // Drive back west into the met square: the bot on the tail comes again and no encounter is drawn.
  const requests = loadCity.mock.calls.length;
  key("ArrowUp", false);
  key("ArrowDown", true);
  frames.until(() => entered.mock.calls.length === 3);
  expect(square().origin).toEqual(middle.center);
  expect(loadCity).toHaveBeenCalledTimes(requests);
  expect(bots()).toMatchObject([{ playerId: "bot-1", kind: near.kind, alive: true }]);
  expect(match().snapshot().match.botsAlive).toBe(1);

  // A wreck, then Drive on: a fresh car with nobody on its tail.
  key("ArrowDown", false);
  key("b", true);
  frames.until(() => !match().snapshot().vehicles[0]!.alive);
  key("b", false);
  fireEvent.click(screen.getByRole("button", { name: "Drive on" }));
  expect(square().origin).toEqual(middle.center);
  expect(match().snapshot().vehicles).toMatchObject([{ alive: true, bot: false }]);
  expect(match().snapshot().match.botsAlive).toBe(0);
  expect(screen.getByText("Wrecked on this drive: 0")).toBeTruthy();
}, 30_000);
