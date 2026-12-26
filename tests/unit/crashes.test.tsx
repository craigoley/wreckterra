// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CombatEffects } from "../../src/game/CombatEffects";
import { CRASH_THROWS, crashCues, type Crash } from "../../src/game/crashes";
import type { createParticles } from "../../src/game/particles";
import { createMatchSound } from "../../src/game/sound";
import { createStreetThings } from "../../src/game/streetThings";
import type { StreetThing } from "../../src/maps/scenery";
import { PLAYER_ID } from "../../src/sim/combat";
import type { CombatSnapshot, SimEvent } from "../../src/sim/contracts";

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

const parameter = () => ({ value: 1, setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() });
const audioNode = () => ({ connect: vi.fn(), disconnect: vi.fn() });
const sourceNode = () => ({ ...audioNode(), start: vi.fn(), stop: vi.fn(), onended: null });
class FakeAudio {
  state: AudioContextState = "running";
  currentTime = 10;
  sampleRate = 24000;
  destination = audioNode();
  createGain = vi.fn(() => ({ ...audioNode(), gain: parameter() }));
  createOscillator = vi.fn(() => ({ ...sourceNode(), frequency: parameter() }));
  createBuffer = vi.fn((_channels: number, length: number) => ({ getChannelData: () => new Float32Array(length) }));
  createBufferSource = vi.fn(() => ({ ...sourceNode(), playbackRate: { value: 1 } }));
}
const heard = (audio: FakeAudio): number => audio.createBufferSource.mock.calls.length;

const crash = (more: Partial<Crash> = {}): Crash => ({ kind: "boards", x: 0, z: 10, turn: 0, long: 2.6, height: 1.3, fallX: 0, fallZ: 1, carX: 0, carZ: 7, goX: 0, goZ: 1, speed: 20, playerId: PLAYER_ID, ...more });
const me = { playerId: PLAYER_ID, x: 0, z: 0 };

beforeEach(() => {
  made.particles.length = 0;
  stage.camera.position.x = 0;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(console, "error").mockImplementation(() => {}); // React does not know the names of three's own elements
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "matchMedia");
  vi.restoreAllMocks();
});

describe("the crunch of what a car knocks over", () => {
  it("is noted once for each piece, with the car that hit it", () => {
    const things: StreetThing[] = [{ kind: "hedge", x: 0, z: 10, turn: 0, long: 2.6, height: 1.1 }, { kind: "bench", x: 40, z: 10, turn: 0 }];
    const crashes: Crash[] = [];
    const pieces = createStreetThings(things);
    const car = { kind: "switchback", playerId: "bot-1", x: 0, z: 8, heading: 0, speed: -12, airborne: 0 } as const;
    for (let i = 0; i < 40; i += 1) pieces.update([car], 1 / 60, false, crashes);
    expect(crashes).toHaveLength(1);
    expect(crashes[0]).toMatchObject({ kind: "hedge", x: 0, z: 10, long: 2.6, height: 1.1, speed: 12, goZ: -1, playerId: "bot-1" });
    pieces.dispose();
  });

  it("is louder for the player's own car, softer farther away, and silent for a car that only leans on it", () => {
    const volume = (more: Partial<Crash>): number => crashCues([crash(more)], me)[0]?.volume ?? 0;
    expect(volume({ speed: 1 })).toBe(0);
    expect(volume({ speed: 20 })).toBeGreaterThan(volume({ speed: 5 }));
    // Barely moving, it is still louder than the hardest crash of a rival at the same spot, and is the one that is kept.
    expect(volume({ speed: 1.5 })).toBeGreaterThan(volume({ speed: 60, playerId: "bot-1", z: 0 }));
    const both = crashCues([crash({ speed: 60, playerId: "bot-1", z: 0 }), crash({ speed: 1.5 })], me);
    expect(both).toEqual(crashCues([crash({ speed: 1.5 })], me));
    expect(volume({ playerId: "bot-1", z: 5 })).toBeGreaterThan(volume({ playerId: "bot-1", z: 30 }));
    expect(volume({ playerId: "bot-1", z: 200 })).toBe(0);
    // Every kind has a sound, and at most two are heard at once.
    const kinds = ["fence", "boards", "wall", "hedge", "bench", "stop", "shelter"] as const;
    expect(new Set(kinds.map((kind) => crashCues([crash({ kind })], me)[0]!.material))).toEqual(new Set(Object.keys(CRASH_THROWS)));
    expect(crashCues(kinds.map((kind) => crash({ kind })), me)).toHaveLength(2);
  });

  it("follows the sound switch, and waits for a tap like every other sound", () => {
    const audio = new FakeAudio();
    const sound = createMatchSound({ context: () => audio as unknown as AudioContext, muted: true });
    sound.crash([crash()], me);
    expect(heard(audio)).toBe(0);
    sound.setMuted(false);
    audio.state = "suspended";
    sound.crash([crash()], me);
    expect(heard(audio)).toBe(0);
    audio.state = "running";
    sound.crash([crash()], me);
    expect(heard(audio)).toBeGreaterThan(0);
    const before = heard(audio);
    audio.currentTime += 1;
    sound.setMuted(true);
    sound.crash([crash()], me);
    expect(heard(audio)).toBe(before);
  });

  it("does not rattle when a car goes through a whole fence", () => {
    const audio = new FakeAudio();
    const sound = createMatchSound({ context: () => audio as unknown as AudioContext, muted: false });
    sound.crash([crash({ playerId: "bot-1", z: 20 })], me);
    const one = heard(audio);
    // The player's own is louder, so it is heard over it at once.
    sound.crash([crash()], me);
    expect(heard(audio)).toBe(2 * one);
    // 200 pieces in one second.
    for (let i = 0; i < 200; i += 1) { audio.currentTime += 1 / 200; sound.crash([crash()], me); }
    expect(heard(audio)).toBeLessThanOrEqual(17 * one);
    expect(heard(audio)).toBeGreaterThan(10 * one);
    // Speeding up through short panels, each crash a little louder than the one before.
    audio.currentTime += 1;
    const before = heard(audio);
    for (let i = 0; i < 5; i += 1) { audio.currentTime += 0.055; sound.crash([crash({ speed: 6 + i * 3 })], me); }
    expect(heard(audio) - before).toBeLessThanOrEqual(3 * one);
  });
});

describe("the dust of what a car knocks over", () => {
  function open(calm = false) {
    Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: (query: string) => ({ matches: calm, media: query }) });
    const live = { current: { tick: 0, vehicles: [], missiles: [], match: { status: "running" } } as unknown as CombatSnapshot };
    const crashes = { current: [] as Crash[] };
    const onCrash = vi.fn();
    render(<CombatEffects live={live} bus={{ current: { events: [] as SimEvent[] } }} crashes={crashes} onCrash={onCrash} />);
    const layers = made.particles.slice(-2) as ReturnType<typeof createParticles>[];
    const drawn = () => layers.reduce((sum, { mesh }) => sum + (mesh.visible ? (mesh.geometry as unknown as { instanceCount: number }).instanceCount : 0), 0);
    const frame = () => { live.current = { ...live.current, tick: live.current.tick + 1 }; stage.frame({}, 1 / 60); };
    return { live, crashes, onCrash, drawn, frame, dust: layers[0]!.mesh.geometry };
  }

  it("rises where the piece fell, is heard, and is gone soon after", () => {
    for (const kind of ["fence", "boards", "wall", "hedge", "bench", "stop", "shelter"] as const) {
      const { crashes, onCrash, drawn, frame } = open();
      frame();
      expect(drawn()).toBe(0);
      crashes.current.push(crash({ kind }));
      frame();
      expect(drawn()).toBeGreaterThanOrEqual(2);
      expect(onCrash).toHaveBeenCalledTimes(1);
      expect(crashes.current).toHaveLength(0);
      for (let i = 0; i < 120; i += 1) frame();
      expect(drawn()).toBe(0);
      expect(onCrash).toHaveBeenCalledTimes(1);
      cleanup();
    }
  });

  it("rolls out beside the car, whatever way it goes, and never behind it where it would hide it", () => {
    for (const [goX, goZ] of [[0, 1], [1, 0], [-0.6, -0.8]] as const) {
      const { crashes, frame, dust } = open(true);
      crashes.current.push(crash({ kind: "wall", x: goX * 3, z: goZ * 3, turn: Math.atan2(goX, goZ), fallX: goX, fallZ: goZ, carX: 0, carZ: 0, goX, goZ }));
      const place = dust.getAttribute("place");
      for (let n = 0; n < 20; n += 1) {
        frame();
        const count = (dust as unknown as { instanceCount: number }).instanceCount;
        expect(count).toBe(CRASH_THROWS.stone.dust);
        const aside = Array.from({ length: count }, (_, i) => place.getX(i) * goZ - place.getZ(i) * goX);
        for (const d of aside) expect(Math.abs(d)).toBeGreaterThan(1.5);
        expect(Math.min(...aside)).toBeLessThan(0);
        expect(Math.max(...aside)).toBeGreaterThan(0);
      }
      cleanup();
    }
  });

  it("stays beside a car that drives along a tall wall, which falls into its way", () => {
    for (const side of [-1, 1]) {
      const { crashes, frame, dust } = open();
      // The car goes along z; the wall runs along z beside it and falls towards it.
      for (let n = 0; n < 6; n += 1) crashes.current.push(crash({ kind: "wall", height: 1.8, x: side * 1.2, z: n * 2.6, turn: Math.PI / 2, fallX: -side, fallZ: 0, carX: 0, carZ: n * 2.6 }));
      const place = dust.getAttribute("place");
      let most = 0;
      for (let n = 0; n < 60; n += 1) {
        frame();
        const count = (dust as unknown as { instanceCount: number }).instanceCount;
        most = Math.max(most, count);
        for (let i = 0; i < count; i += 1) expect(Math.abs(place.getX(i))).toBeGreaterThan(1.5);
      }
      expect(most).toBeGreaterThan(20);
      cleanup();
    }
  });

  it("stays away for a car that only leans on a piece, and for one far off", () => {
    const { crashes, drawn, frame } = open();
    crashes.current.push(crash({ speed: 0.5 }), crash({ z: 400 }));
    frame();
    expect(drawn()).toBe(0);
  });

  it("costs no more when many pieces fall at once, for a long time", () => {
    const { crashes, drawn, frame } = open();
    let most = 0;
    for (let i = 0; i < 300; i += 1) {
      for (let n = 0; n < 40; n += 1) crashes.current.push(crash({ kind: "wall", x: n }));
      frame();
      most = Math.max(most, drawn());
    }
    expect(most).toBeGreaterThan(40);
    expect(most).toBeLessThanOrEqual(240);
  });

  it("always leaves enough for the player's own, however much the other cars mow down", () => {
    const { crashes, drawn, frame, dust } = open(true);
    for (let i = 0; i < 100; i += 1) {
      for (let n = 0; n < 20; n += 1) crashes.current.push(crash({ kind: "wall", x: 60, carX: 60, playerId: "bot-1" }));
      frame();
    }
    const before = drawn();
    crashes.current.push(crash({ kind: "wall" }));
    frame();
    const place = dust.getAttribute("place");
    const near = Array.from({ length: (dust as unknown as { instanceCount: number }).instanceCount }, (_, i) => place.getX(i)).filter((x) => Math.abs(x) < 10);
    expect(before).toBeGreaterThan(20);
    expect(near).toHaveLength(CRASH_THROWS.stone.dust);
  });

  it("shows for every piece of a long wall, however fast the player goes along it", () => {
    const { crashes, frame, dust } = open(true);
    const place = dust.getAttribute("place");
    const step = 2.6 / 45;
    let next = 0;
    for (let i = 0; i < 300; i += 1) {
      const fell = i / 60 >= next;
      const x = 1000 * i;
      if (fell) { next += step; stage.camera.position.x = x; crashes.current.push(crash({ kind: "wall", x, carX: x })); }
      frame();
      if (!fell) continue;
      const near = Array.from({ length: (dust as unknown as { instanceCount: number }).instanceCount }, (_, n) => place.getX(n)).filter((at) => Math.abs(at - x) < 10);
      expect(near.length).toBeGreaterThan(1);
    }
  });

  it("is gone after Restart", () => {
    const { live, crashes, drawn, frame } = open();
    live.current = { ...live.current, tick: 500 };
    crashes.current.push(crash({ kind: "wall" }));
    frame();
    expect(drawn()).toBeGreaterThan(0);
    live.current = { ...live.current, tick: -1 };
    frame();
    expect(drawn()).toBe(0);
  });
});
