// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CombatEffects } from "../../src/game/CombatEffects";
import type { createParticles } from "../../src/game/particles";
import { hasLanded, hasRelaunched, LANDING_PUFFS, LANDING_SHAKE, landingDust, landingShake } from "../../src/game/landing";
import { createMatchSound } from "../../src/game/sound";
import type { CityData } from "../../src/maps/city-compiler";
import { parseCity } from "../../src/maps/midtown";
import { createCityMatch, PLAYER_ID, type CityMatchAuthority } from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_SECONDS, type CombatSnapshot, type CombatVehicleState, type SimEvent } from "../../src/sim/contracts";

const stage = vi.hoisted(() => ({ frame: (_state: unknown, _delta: number) => {}, camera: { position: { x: 0, y: 5, z: 0 } } }));
vi.mock("@react-three/fiber", () => ({
  useFrame: (frame: typeof stage.frame) => { stage.frame = frame; },
  useThree: (pick: (state: unknown) => unknown) => pick(stage),
}));
const made = vi.hoisted(() => ({ particles: [] as unknown[] }));
vi.mock(import("../../src/game/particles"), async (original) => {
  const real = await original();
  return { ...real, createParticles: (count, kind) => { const layer = real.createParticles(count, kind); made.particles.push(layer); return layer; } };
});

const midtown = parseCity(JSON.parse(readFileSync("public/maps/midtown/city.json", "utf8")));

/** A straight street along x with no buildings (as tests/unit/city-ramps.test.tsx builds): the ramp lies ahead of the player. */
function street(player: { x: number; z: number; heading: number }, width = 80, half = 340): CityData {
  const road = { ...midtown.roads[0]!, points: [[-half, 0], [half, 0]] as [number, number][], nodeIds: [1, 2], width };
  return {
    ...midtown,
    bounds: { minX: -350, maxX: 350, minZ: -350, maxZ: 350 },
    buildings: [], parks: [], sidewalks: [], trees: [], lamps: [], roads: [road],
    graph: { nodes: [{ id: 1, x: -half, z: 0 }, { id: 2, x: half, z: 0 }], edges: [{ from: 0, to: 1, length: 2 * half, roadId: road.id, width }] },
    spawns: [player, ...[300, 310, 320, 330].map((x) => ({ x, z: 0, heading: -Math.PI / 2 }))],
  };
}

function step(match: CityMatchAuthority, throttle: number): SimEvent[] {
  match.submitInput({ v: CONTRACT_VERSION, playerId: PLAYER_ID, tick: match.snapshot().tick, steer: 0, throttle, brake: false });
  match.advance(TICK_SECONDS);
  return match.drainEvents();
}

const parameter = () => ({ value: 1, setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn(), setTargetAtTime: vi.fn() });
const audioNode = () => ({ connect: vi.fn(), disconnect: vi.fn() });
const sourceNode = () => ({ ...audioNode(), start: vi.fn(), stop: vi.fn(), onended: null });

class FakeAudio {
  state: AudioContextState = "running";
  currentTime = 10;
  sampleRate = 24000;
  destination = audioNode();
  createGain = vi.fn(() => ({ ...audioNode(), gain: parameter() }));
  createBiquadFilter = vi.fn(() => ({ ...audioNode(), frequency: parameter(), type: "lowpass" }));
  createOscillator = vi.fn(() => ({ ...sourceNode(), frequency: parameter() }));
  createBuffer = vi.fn((_channels: number, length: number) => ({ getChannelData: () => new Float32Array(length) }));
  createBufferSource = vi.fn(sourceNode);
}

beforeEach(() => {
  made.particles.length = 0;
  Object.assign(stage.camera.position, { x: 0, y: 5, z: 0 });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(console, "error").mockImplementation(() => {}); // React does not know the names of three's own elements
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "matchMedia");
  vi.restoreAllMocks();
});

/**
 * The renderer over a real opening snapshot: one car goes from airtime `before` to `after` on a frame that runs `ticks`
 * ticks (a regular two-tick frame can span a touchdown and the relaunch). Returns the dust it drew and whether the
 * camera moved.
 */
function landOnAFrame(who: "player" | "bot", calm: boolean, before: number, after: number, ticks: number) {
  Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: (query: string) => ({ matches: calm, media: query }) });
  const live = { current: structuredClone(createCityMatch(midtown, { seed: 3, playerVehicle: "switchback" }).snapshot()) as CombatSnapshot };
  const bus = { current: { events: [] as SimEvent[] } };
  render(<CombatEffects live={live} bus={bus} />);
  const dust = (made.particles.slice(-2) as ReturnType<typeof createParticles>[])[0]!;
  const drawn = () => (dust.mesh.visible ? (dust.mesh.geometry as unknown as { instanceCount: number }).instanceCount : 0);
  const car = live.current.vehicles[who === "player" ? 0 : 1]!;
  expect(car.playerId === PLAYER_ID).toBe(who === "player");
  const frame = (n: number) => { live.current.tick += n; stage.frame({}, 1 / 60); };
  frame(1);
  car.airborne = before;
  frame(1);
  expect(drawn()).toBe(0);
  const at = { ...stage.camera.position };
  car.airborne = after;
  frame(ticks);
  return { puffs: drawn(), jolted: stage.camera.position.x !== at.x || stage.camera.position.y !== at.y || stage.camera.position.z !== at.z };
}

it("WRECK-T63: a car is landed only on the frame its airtime runs out", () => {
  expect(hasLanded(5, { alive: true, airborne: 0 })).toBe(true);
  expect(hasLanded(5, { alive: true, airborne: 4 })).toBe(false);
  expect(hasLanded(0, { alive: true, airborne: 0 })).toBe(false);
  expect(hasLanded(undefined, { alive: true, airborne: 0 })).toBe(false);
  expect(hasLanded(5, { alive: false, airborne: 0 })).toBe(false);
  // A touchdown and the next launch inside one frame: airtime went up while the car was in the air.
  expect(hasRelaunched(1, { alive: true, airborne: 39 })).toBe(true);
  expect(hasRelaunched(5, { alive: true, airborne: 4 })).toBe(false);
  expect(hasRelaunched(0, { alive: true, airborne: 40 })).toBe(false);
  expect(hasRelaunched(undefined, { alive: true, airborne: 40 })).toBe(false);
  expect(hasRelaunched(1, { alive: false, airborne: 39 })).toBe(false);
});

it("WRECK-T63: a real jump in a city match ends in exactly one landing", () => {
  const match = createCityMatch(street({ x: -60, z: 0, heading: Math.PI / 2 }), { seed: 62 });
  let before: CombatVehicleState = match.snapshot().vehicles[0]!;
  let launchedAt: number | null = null;
  const landings: number[] = [];
  for (let t = 0; t < 600; t += 1) {
    const events = step(match, 1);
    const tick = match.snapshot().tick;
    if (launchedAt === null && events.some((e) => e.kind === "launch" && e.playerId === PLAYER_ID)) launchedAt = tick;
    const car = match.snapshot().vehicles[0]!;
    if (hasLanded(before.airborne, car)) landings.push(tick);
    before = car;
  }
  expect(launchedAt).not.toBeNull();
  expect(landings).toHaveLength(1);
  expect(landings[0]!).toBeGreaterThan(launchedAt!);
});

it("WRECK-T63: a landing is seen however many ticks a frame runs, even one that spans a touchdown and a relaunch", () => {
  // Every frame size the loop can run (1 to MAX_STEPS_PER_ADVANCE ticks): each real touchdown is seen once, on the
  // frame it falls in, whether the snapshot shows the car on the ground or already in the air again.
  for (const perFrame of [1, 2, 3, 4, 5]) {
    const match = createCityMatch(street({ x: -60, z: 0, heading: Math.PI / 2 }), { seed: 62 });
    let before: CombatVehicleState = match.snapshot().vehicles[0]!;
    let grounded = 0;
    let seen = 0;
    let truth = 0;
    let previous = before.airborne;
    for (let t = 0; t < 600; t += 1) {
      step(match, 1);
      const now = match.snapshot().vehicles[0]!;
      if (previous > 0 && now.airborne === 0) truth += 1;
      previous = now.airborne;
      if ((t + 1) % perFrame !== 0) continue;
      if (hasLanded(before.airborne, now)) grounded += 1;
      if (hasLanded(before.airborne, now) || hasRelaunched(before.airborne, now)) seen += 1;
      before = now;
    }
    expect(truth).toBe(1);
    expect(seen).toBe(truth);
    expect(grounded).toBeLessThanOrEqual(seen);
  }
  // A touchdown on the last tick of the airtime and the relaunch on the next, seen as one frame: 1 then a fresh jump.
  const touchdown = (airborne: number[]) => airborne.slice(1).filter((now, i) => {
    const car = { alive: true, airborne: now };
    return hasLanded(airborne[i], car) || hasRelaunched(airborne[i], car);
  }).length;
  expect(touchdown([2, 1, 40, 38])).toBe(1);
  expect(touchdown([2, 1, 0, 0])).toBe(1);
  expect(touchdown([30, 28, 26])).toBe(0);
});

it("WRECK-T63: the player's landing plays one thud and the sound switch silences it", () => {
  const car = (airborne: number) => ({ kind: "switchback" as const, speed: 20, boost: 0, alive: true, airborne });
  const thuds = (muted: boolean) => {
    const audio = new FakeAudio();
    const sound = createMatchSound({ context: () => audio as unknown as AudioContext, muted });
    sound.engine(car(0));
    sound.engine(car(20));
    const before = audio.createBufferSource.mock.calls.length;
    sound.engine(car(1));
    expect(audio.createBufferSource).toHaveBeenCalledTimes(before);
    sound.engine(car(0));
    sound.engine(car(0));
    return { audio, sound, noise: audio.createBufferSource.mock.calls.length - before };
  };
  // The landed voice is the only voice with a noise burst here: one thud is one noise source.
  const loud = thuds(false);
  expect(loud.noise).toBe(1);
  expect(thuds(true).noise).toBe(0);
  expect(thuds(true).audio.createOscillator).not.toHaveBeenCalled();
  // After clear(), a car first seen on the ground does not thud.
  loud.sound.engine(car(20));
  loud.sound.clear();
  const noise = loud.audio.createBufferSource.mock.calls.length;
  loud.sound.engine(car(0));
  expect(loud.audio.createBufferSource).toHaveBeenCalledTimes(noise);
  // A broken engine note never silences the landing.
  const broken = new FakeAudio();
  broken.createBiquadFilter = vi.fn(() => { throw new Error("no filter"); });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const sound = createMatchSound({ context: () => broken as unknown as AudioContext, muted: false });
  sound.engine(car(20));
  sound.engine(car(0));
  expect(broken.createBufferSource).toHaveBeenCalledTimes(1);
  // A frame that spans the touchdown and the next launch (airtime 1, then a fresh 40) still thuds once; a car still
  // flying and counting down, and a muted sound, do not.
  const bounce = new FakeAudio();
  const sound2 = createMatchSound({ context: () => bounce as unknown as AudioContext, muted: false });
  sound2.engine(car(3));
  sound2.engine(car(1));
  expect(bounce.createBufferSource).not.toHaveBeenCalled();
  sound2.engine(car(40));
  expect(bounce.createBufferSource).toHaveBeenCalledTimes(1);
  sound2.engine(car(38));
  expect(bounce.createBufferSource).toHaveBeenCalledTimes(1);
  const hush = new FakeAudio();
  const quiet = createMatchSound({ context: () => hush as unknown as AudioContext, muted: true });
  quiet.engine(car(1));
  quiet.engine(car(40));
  expect(hush.createBufferSource).not.toHaveBeenCalled();
});

it("WRECK-T63: a landing raises dust round the car and jolts the camera only for the player and only without less motion", () => {
  const car = { x: 12, z: -7, heading: 0.8 };
  const puffs = landingDust(car);
  expect(puffs).toHaveLength(LANDING_PUFFS);
  expect(landingDust(car)).toEqual(puffs);
  for (const puff of puffs) {
    const dx = puff.x - car.x;
    const dz = puff.z - car.z;
    expect(Math.hypot(dx, dz)).toBeCloseTo(1.3, 6);
    const speed = Math.hypot(puff.vx, puff.vz);
    expect(speed).toBeGreaterThanOrEqual(3 - 1e-9);
    expect(speed).toBeLessThanOrEqual(4 + 1e-9);
    // Moving outward: along the way from the centre.
    expect(puff.vx * dx + puff.vz * dz).toBeGreaterThan(0);
  }
  // Spread evenly round the car: the puffs' average position is its centre.
  expect(puffs.reduce((sum, p) => sum + p.x, 0) / puffs.length).toBeCloseTo(car.x, 6);
  expect(puffs.reduce((sum, p) => sum + p.z, 0) / puffs.length).toBeCloseTo(car.z, 6);

  expect(landingShake({ playerId: PLAYER_ID }, PLAYER_ID, false)).toBe(LANDING_SHAKE);
  expect(landingShake({ playerId: "bot-1" }, PLAYER_ID, false)).toBe(0);
  expect(landingShake({ playerId: PLAYER_ID }, PLAYER_ID, true)).toBe(0);

  // The renderer: a touchdown the picture sees as airtime 1 then a fresh 40 (one two-tick frame), and a plain touchdown.
  for (const [after, ticks] of [[40, 2], [0, 1]] as const) {
    expect(landOnAFrame("player", false, 1, after, ticks)).toEqual({ puffs: LANDING_PUFFS, jolted: true });
    cleanup();
    made.particles.length = 0;
    // A bot's landing kicks up dust but never jolts the player's camera.
    expect(landOnAFrame("bot", false, 1, after, ticks)).toEqual({ puffs: LANDING_PUFFS, jolted: false });
    cleanup();
    made.particles.length = 0;
    // With less motion the dust still shows (it is not a flash) and the camera stays still.
    expect(landOnAFrame("player", true, 1, after, ticks)).toEqual({ puffs: LANDING_PUFFS, jolted: false });
    cleanup();
    made.particles.length = 0;
  }
  // A car still flying and counting down raises no dust and no jolt.
  expect(landOnAFrame("player", false, 30, 28, 2)).toEqual({ puffs: 0, jolted: false });
});
