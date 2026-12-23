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
import {
  createCityMatch, ENCOUNTER_BOTS, MISSILE_MAX_AMMO, MISSILE_START_AMMO, PLAYER_ID, SPECIAL_COOLDOWN_TICKS,
  type CityMatchAuthority, type CombatOptions,
} from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_SECONDS, type CombatVehicleState } from "../../src/sim/contracts";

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
const start = { ...city.spawns[0]!, vx: 4, vz: 3 };
const encounter = { bots: ENCOUNTER_BOTS };
const conditionOf = ({ health, missiles, specialCooldown }: CombatVehicleState) => ({ health, missiles, specialCooldown });

function replay(freeDrive: NonNullable<CombatOptions["freeDrive"]>) {
  const match = createCityMatch(city, { seed: 34, freeDrive });
  const frames = [{ snapshot: match.snapshot(), events: match.drainEvents() }];
  for (let tick = 0; tick < 240; tick += 1) {
    match.submitInput({ v: CONTRACT_VERSION, tick, playerId: PLAYER_ID, steer: tick % 60 < 30 ? 0.2 : 0,
      throttle: tick < 180 ? 0.7 : 0, brake: tick >= 180, fire: true, missile: tick === 0, special: tick === 30 });
    match.advance(TICK_SECONDS);
    frames.push({ snapshot: match.snapshot(), events: match.drainEvents() });
  }
  return frames;
}

it("WRECK-T34: a free drive without a carried condition replays exactly as before", () => {
  for (const freeDrive of [{}, { start }, { encounter }, { start, encounter }]) {
    expect(replay({ ...freeDrive, condition: undefined })).toEqual(replay(freeDrive));
  }
});

it("WRECK-T34: a carried condition starts the car with its damage, missiles and special cooldown", () => {
  const options = { seed: 34, playerVehicle: "rivet", freeDrive: { start, encounter } } as const;
  const fresh = createCityMatch(city, options);
  const baseline = fresh.snapshot();
  const condition = { health: 37, missiles: 1, specialCooldown: 90 };
  const carried = createCityMatch(city, { ...options, freeDrive: { start, encounter, condition } });
  const [freshPlayer, ...bots] = baseline.vehicles;
  expect(bots).toHaveLength(ENCOUNTER_BOTS);
  expect(carried.snapshot()).toEqual({ ...baseline, vehicles: [{ ...freshPlayer, ...condition }, ...bots] });
  expect(carried.drainEvents()).toEqual(fresh.drainEvents());

  const cases = [
    [{ health: 0, missiles: -1, specialCooldown: -1 }, { health: 1, missiles: 0, specialCooldown: 0 }],
    [{ health: 200, missiles: 12, specialCooldown: 2000 },
      { health: freshPlayer!.maxHealth, missiles: MISSILE_MAX_AMMO, specialCooldown: SPECIAL_COOLDOWN_TICKS }],
    [{ health: 37.42, missiles: 1.6, specialCooldown: 90.6 }, { health: 37.42, missiles: 2, specialCooldown: 91 }],
    [{ health: NaN, missiles: Infinity, specialCooldown: -Infinity }, conditionOf(freshPlayer!)],
  ] as const;
  for (const [condition, expected] of cases) {
    const match = createCityMatch(city, { ...options, freeDrive: { start, encounter, condition } });
    const player = match.snapshot().vehicles[0]!;
    expect(conditionOf(player)).toEqual(expected);
    expect(player.alive).toBe(true);
  }
});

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

it("WRECK-T34: crossing into the next square keeps the car's damage and missiles, and Drive on starts a fresh car", async () => {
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
  async function finishLoad(square: CityData) {
    const job = pending.shift()!;
    expect(job.point).toEqual(square.origin);
    await act(async () => { job.resolve({ ok: true, city: square, from: "network", stats: null, notes: [] }); });
    frames.run(0);
    expect(drawn.current!.city).toBe(square);
  }
  function TestDrive() {
    const controls = useDriverControls();
    return <WorldDrive place={place} city={initialCity} loadCity={loadCity} controls={controls}
      vehicle={VEHICLES[1]} difficulty="hard" muted onSoundChange={() => undefined} onLeave={() => undefined} onEnterCity={entered} />;
  }
  render(<TestDrive />);
  expect(match().snapshot().match.botsAlive).toBe(0);

  // Take damage from an actual encounter, then carry it back into the already visited start square.
  key("ArrowUp", true);
  frames.until(() => pending.length > 0);
  frames.until(() => handoffFor(match().playerMotion(), first.stepMetres)?.di === -1);
  await finishLoad(track(west.center, [-120, -40]));
  key("ArrowUp", false);
  key("b", true);
  expect(match().snapshot().match.botsAlive).toBe(ENCOUNTER_BOTS);
  frames.until(() => player().alive && !Number.isInteger(player().health));
  key("q", true);
  key("e", true);
  frames.run();
  key("q", false);
  key("e", false);
  key("b", false);
  key("ArrowDown", true);
  const westMatch = match();
  frames.until(() => entered.mock.calls.length === 2);
  const beforeReturn = conditionOf(player(westMatch));
  expect(beforeReturn.health).toBeLessThan(player(westMatch).maxHealth);
  expect(beforeReturn.missiles).toBe(MISSILE_START_AMMO - 1);
  expect(beforeReturn.specialCooldown).toBeGreaterThan(0);
  expect(drawn.current!.city).toBe(initialCity);
  expect(match().snapshot().match.botsAlive).toBe(0);
  expect(conditionOf(player())).toEqual(beforeReturn);

  frames.until(() => handoffFor(match().playerMotion(), first.stepMetres)?.di === 1 && player().specialCooldown === 0);
  key("e", true);
  frames.run();
  key("e", false);
  key("ArrowDown", false);
  const beforeEast = conditionOf(player());
  expect(beforeEast.specialCooldown).toBeGreaterThan(0);
  await finishLoad(track(east.center, [120, 40]));
  expect(conditionOf(player())).toEqual(beforeEast);
  expect(match().snapshot().match.botsAlive).toBe(ENCOUNTER_BOTS);

  key("b", true);
  frames.until(() => !player().alive);
  key("b", false);
  fireEvent.click(screen.getByRole("button", { name: "Drive on" }));
  expect(drawn.current!.city.origin).toEqual(east.center);
  expect(player().alive).toBe(true);
  expect(conditionOf(player())).toEqual({ health: player().maxHealth, missiles: MISSILE_START_AMMO, specialCooldown: 0 });
});
