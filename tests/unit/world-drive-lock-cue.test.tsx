import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import midtown from "../../public/maps/midtown/city.json";
import WorldDrive from "../../src/game/WorldDrive";
import { VEHICLES, useDriverControls, type CityBattleProps } from "../../src/game/VehicleScene";
import type { LatLon } from "../../src/maps/city-cache";
import type { CityData } from "../../src/maps/city-compiler";
import { parseCity } from "../../src/maps/midtown";
import { limitToPlaySquare, type LiveCityOutcome } from "../../src/maps/tile-city";
import { createCellLattice, handoffFor } from "../../src/maps/world-cells";
import type { CityMatchAuthority } from "../../src/sim/combat";

const drawn = vi.hoisted(() => ({ current: null as CityBattleProps | null }));
vi.mock(import("../../src/game/VehicleScene"), async (original) => ({
  ...await original(),
  CityBattle: (props: CityBattleProps) => { drawn.current = props; return <canvas />; },
}));

const parameter = () => ({ value: 1, setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() });
const audioNode = () => ({ connect: vi.fn(), disconnect: vi.fn() });
const sourceNode = () => ({ ...audioNode(), start: vi.fn(), stop: vi.fn(), onended: null });

class FakeAudio {
  static instances: FakeAudio[] = [];
  state: AudioContextState = "suspended";
  currentTime = 10;
  sampleRate = 24000;
  destination = audioNode();
  resume = vi.fn(() => { this.state = "running"; });
  suspend = vi.fn(() => { this.state = "suspended"; });
  close = vi.fn(() => { this.state = "closed"; });
  createGain = vi.fn(() => ({ ...audioNode(), gain: parameter() }));
  createOscillator = vi.fn(() => ({ ...sourceNode(), frequency: parameter() }));
  createBuffer = vi.fn((_channels: number, length: number) => ({ getChannelData: () => new Float32Array(length) }));
  createBufferSource = vi.fn(sourceNode);

  constructor() { FakeAudio.instances.push(this); }
}

afterEach(() => {
  cleanup();
  drawn.current = null;
  vi.unstubAllGlobals();
  FakeAudio.instances.length = 0;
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
// The lock voice is the only one that starts a 960 Hz oscillator.
const lockTones = () => FakeAudio.instances.flatMap((audio) => audio.createOscillator.mock.results)
  .filter(({ value }) => value.frequency.setValueAtTime.mock.calls.some(([hz]: [number]) => hz === 960)).length;

// Turn the moving car until it points along `heading`, then hold the throttle straight.
function turnTo(heading: number, run: (ms?: number) => void) {
  for (let step = 0; step < 400; step += 1) {
    const gap = heading - player().heading;
    const error = Math.atan2(Math.sin(gap), Math.cos(gap));
    if (Math.abs(error) < 0.1) break;
    key("ArrowUp", true);
    // Steering left raises the heading. A half turn is ambiguous, so a car facing away from it always turns left.
    const left = error > 0 || Math.abs(error) > 2.5;
    key("ArrowLeft", left);
    key("ArrowRight", !left);
    run(50);
  }
  key("ArrowLeft", false);
  key("ArrowRight", false);
  expect(Math.cos(heading - player().heading)).toBeGreaterThan(0.9);
}

// Steer the moving car at the nearest bot until it holds a lock, then stop driving.
function driveToBot(run: (ms?: number) => void) {
  for (let step = 0; step < 1500 && player().lockId === null; step += 1) {
    const [car, ...bots] = match().snapshot().vehicles;
    const target = bots.filter((bot) => bot.alive).sort((a, b) => Math.hypot(a.x - car!.x, a.z - car!.z) - Math.hypot(b.x - car!.x, b.z - car!.z))[0]!;
    const gap = Math.atan2(target.x - car!.x, target.z - car!.z) - car!.heading;
    const error = Math.atan2(Math.sin(gap), Math.cos(gap));
    key("ArrowUp", true);
    key("ArrowLeft", error > 0.05);
    key("ArrowRight", error < -0.05);
    run(50);
  }
  for (const name of ["ArrowUp", "ArrowLeft", "ArrowRight"]) key(name, false);
  expect(player().lockId).not.toBeNull();
}

it("WRECK-T37: World Drive plays the lock tone once each time the car gains a lock", async () => {
  vi.stubGlobal("AudioContext", FakeAudio);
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
    const [muted, setMuted] = useState(false);
    return <WorldDrive place={place} city={initialCity} loadCity={loadCity} controls={controls}
      vehicle={VEHICLES[1]} difficulty="hard" muted={muted} onSoundChange={setMuted} onLeave={() => undefined} onEnterCity={entered} />;
  }
  render(<TestDrive />);

  // Tap to resume creates the audio output, as the first touch does on a phone.
  act(() => window.dispatchEvent(new Event("pagehide")));
  fireEvent.click(screen.getByRole("button", { name: /tap to resume/ }));
  expect(FakeAudio.instances[0]!.state).toBe("running");
  expect(lockTones()).toBe(0);

  key("ArrowUp", true);
  frames.until(() => pending.length > 0);
  frames.until(() => handoffFor(match().playerMotion(), first.stepMetres)?.di === -1);
  await finishLoad(track(west.center, [-120, -40]));
  expect(lockTones()).toBe(0);

  // Gaining a lock cues once, and holding it adds nothing.
  frames.until(() => player().lockId !== null);
  expect(lockTones()).toBe(1);
  const held = player().lockId;
  frames.run();
  frames.run();
  expect(player().lockId).toBe(held);
  expect(lockTones()).toBe(1);

  // Losing the lock and gaining it again cues once more.
  key("ArrowUp", false);
  key("ArrowLeft", true);
  frames.until(() => player().lockId === null);
  expect(lockTones()).toBe(1);
  key("ArrowLeft", false);
  key("ArrowRight", true);
  frames.until(() => player().lockId !== null);
  key("ArrowRight", false);
  expect(lockTones()).toBe(2);

  // A new square's match starts afresh, so its first lock cues again: turn the car round and drive east.
  turnTo(Math.PI / 2, frames.run);
  frames.until(() => entered.mock.calls.length === 2);
  expect(drawn.current!.city).toBe(initialCity);
  expect(lockTones()).toBe(2);
  frames.until(() => pending.length > 0);
  frames.until(() => handoffFor(match().playerMotion(), first.stepMetres)?.di === 1);
  await finishLoad(track(east.center, [120, 40]));
  expect(entered).toHaveBeenCalledTimes(3);
  expect(lockTones()).toBe(2);
  driveToBot(frames.run);
  expect(lockTones()).toBe(3);

  // The Sound switch silences a new lock.
  fireEvent.click(screen.getByRole("switch", { name: "Sound" }));
  expect(screen.getByRole("switch", { name: "Sound" }).getAttribute("aria-checked")).toBe("false");
  key("ArrowLeft", true);
  frames.until(() => player().lockId === null);
  key("ArrowLeft", false);
  key("ArrowRight", true);
  frames.until(() => player().lockId !== null);
  key("ArrowRight", false);
  expect(lockTones()).toBe(3);
}, 30_000);
