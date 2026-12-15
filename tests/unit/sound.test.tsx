import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import cityFile from "../../public/maps/midtown/city.json";
import App from "../../src/App";
import { bindPageLifecycle, createAudioPort } from "../../src/game/lifecycle";
import { createMatchSound, cuesFor, readSoundMuted, SOUND_KEY } from "../../src/game/sound";
import { parseCity } from "../../src/maps/midtown";
import { createCityMatch, PLAYER_ID } from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_SECONDS, type SimEvent } from "../../src/sim/contracts";
import type { MapFactory } from "../../src/ui/StartScreen";

vi.mock("../../src/game/CityScene", () => ({ CityScene: () => <canvas /> }));

const city = parseCity(cityFile);
const map: MapFactory = async () => ({ show: () => undefined, destroy: () => undefined });
const stamp = { v: CONTRACT_VERSION, tick: 1 };
const noLock = { before: null, after: null };
const shot: SimEvent = { ...stamp, kind: "shot", playerId: PLAYER_ID, x: 0, z: 0, toX: 0, toZ: 20 };
const hit: SimEvent = { ...stamp, kind: "hit", playerId: PLAYER_ID, targetId: "bot-1", weapon: "gun", damage: 10, x: 0, z: 20 };
const combat: SimEvent[] = [
  shot,
  hit,
  { ...stamp, kind: "wrecked", playerId: "bot-1", byId: PLAYER_ID, x: 0, z: 20 },
  { ...stamp, kind: "missile-launched", playerId: PLAYER_ID, targetId: "bot-1" },
  { ...stamp, kind: "pickup", playerId: PLAYER_ID, padId: "pad", pickup: "ammo" },
  { ...stamp, kind: "special", playerId: PLAYER_ID, special: "repair" },
  { ...stamp, kind: "launch", playerId: PLAYER_ID },
  { ...stamp, kind: "impact", playerId: PLAYER_ID, speed: 30 },
  { ...stamp, kind: "match-ended", status: "won", reason: "last-car-running" },
  { ...stamp, kind: "match-ended", status: "lost", reason: "wrecked" },
];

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

const hide = (hidden: boolean) => {
  vi.spyOn(document, "hidden", "get").mockReturnValue(hidden);
  fireEvent(document, new Event("visibilitychange"));
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  FakeAudio.instances.length = 0;
  localStorage.clear();
});

it("WRECK-T23: sound never changes the match", () => {
  vi.stubGlobal("AudioContext", FakeAudio);
  const port = createAudioPort();
  port.resume();
  const play = (sound: ReturnType<typeof createMatchSound>) => {
    const match = createCityMatch(city, { seed: 41, difficulty: "normal" });
    const events: SimEvent[] = [];
    let before: string | null = null;
    for (let tick = 0; tick < 120; tick += 1) {
      match.submitInput({ ...stamp, tick, playerId: PLAYER_ID, steer: 0.2, throttle: 1, brake: false, fire: true });
      match.advance(TICK_SECONDS);
      const snapshot = match.snapshot();
      const after = snapshot.vehicles.find((car) => car.playerId === PLAYER_ID)!.lockId;
      const frame = match.drainEvents();
      sound.playCues(cuesFor(frame, PLAYER_ID, { before, after }, snapshot));
      events.push(...frame);
      before = after;
    }
    const snapshot = match.snapshot();
    match.dispose();
    return { snapshot, events };
  };
  const audible = play(createMatchSound({ context: port.context, muted: false }));
  const audio = FakeAudio.instances[0]!;
  const oscillators = audio.createOscillator.mock.calls.length;
  const muted = play(createMatchSound({ context: port.context, muted: true }));
  const unavailable = play(createMatchSound({ context: () => null, muted: false }));
  expect(audible.events.some(({ kind }) => kind === "shot")).toBe(true);
  expect(oscillators).toBeGreaterThan(0);
  expect(audio.createOscillator).toHaveBeenCalledTimes(oscillators);
  expect(audible).toEqual(muted);
  expect(audible).toEqual(unavailable);
  port.close();
});

it("WRECK-T23: no sound before a tap and none queued while paused", () => {
  vi.stubGlobal("AudioContext", FakeAudio);
  const port = createAudioPort();
  const surface = document.createElement("div");
  const canvas = surface.appendChild(document.createElement("canvas"));
  const page = bindPageLifecycle({ loop: { pause: vi.fn(), resume: vi.fn() }, surface, audio: port });
  const sound = createMatchSound({ context: port.context, muted: false });
  const cues = cuesFor([shot], PLAYER_ID, noLock);
  sound.playCues(cues);
  expect(FakeAudio.instances).toHaveLength(0);
  expect(port.context()).toBeNull();

  expect(page.resume()).toBe(true);
  const audio = FakeAudio.instances[0]!;
  sound.playCues(cues);
  expect(audio.createOscillator).toHaveBeenCalledTimes(1);
  hide(true);
  expect(audio.state).toBe("suspended");
  sound.playCues(cues);
  hide(false);
  expect(audio.state).toBe("suspended");
  expect(page.resume()).toBe(true);
  expect(audio.createOscillator).toHaveBeenCalledTimes(1);
  fireEvent(canvas, new Event("webglcontextlost", { cancelable: true }));
  expect(audio.state).toBe("suspended");
  sound.playCues(cues);
  fireEvent(canvas, new Event("webglcontextrestored"));
  expect(audio.state).toBe("suspended");
  expect(page.resume()).toBe(true);
  expect(audio.createOscillator).toHaveBeenCalledTimes(1);
  sound.playCues(cues);
  expect(audio.createOscillator).toHaveBeenCalledTimes(2);
  page.dispose();
  port.close();
});

it("WRECK-T23: every combat event and a new lock get their own capped cue", () => {
  expect(combat.flatMap((event) => cuesFor([event], PLAYER_ID, noLock)).map(({ kind }) => kind)).toEqual([
    "shot", "hit", "wrecked", "missile-launched", "pickup", "special", "launch", "impact", "won", "lost",
  ]);
  const incoming = { ...hit, targetId: PLAYER_ID, playerId: "bot-1" };
  const [outgoingCue, incomingCue] = [hit, incoming].map((event) => cuesFor([event], PLAYER_ID, noLock)[0]!);
  expect(incomingCue.volume).toBeGreaterThan(outgoingCue.volume);
  expect(incomingCue.pitch).toBeLessThan(outgoingCue.pitch);

  expect(cuesFor([], PLAYER_ID, { before: null, after: "bot-1" }).map(({ kind }) => kind)).toEqual(["lock"]);
  expect(cuesFor([], PLAYER_ID, { before: "bot-1", after: "bot-1" })).toEqual([]);
  expect(cuesFor([
    { ...stamp, kind: "spawned", playerId: PLAYER_ID },
    { ...stamp, kind: "pickup-ready", padId: "pad" },
    { ...stamp, kind: "impact", playerId: PLAYER_ID, speed: 3 },
  ], PLAYER_ID, noLock)).toEqual([]);

  const snapshot = { vehicles: [{ playerId: PLAYER_ID, x: 0, z: 0 }], pickups: [] };
  const near = { ...shot, playerId: "bot-1", x: 10 };
  const far = { ...near, x: 200 };
  const [nearCue, farCue] = [near, far].map((event) => cuesFor([event], PLAYER_ID, noLock, snapshot)[0]!);
  expect(nearCue.volume).toBeGreaterThan(farCue.volume);
  const busy = cuesFor([...Array<SimEvent>(8).fill(far), ...combat.slice(0, 5)], PLAYER_ID, { before: null, after: "bot-1" }, snapshot);
  expect(busy).toHaveLength(6);
  expect(busy.map(({ kind }) => kind)).toEqual(expect.arrayContaining(["lock", "shot", "hit", "wrecked", "missile-launched", "pickup"]));
  expect(busy.find(({ kind }) => kind === "shot")!.volume).toBeGreaterThan(nearCue.volume);

  const audio = new FakeAudio();
  audio.resume();
  const sound = createMatchSound({ context: () => audio as unknown as AudioContext, muted: false });
  const all = [...combat.flatMap((event) => cuesFor([event], PLAYER_ID, noLock)), ...cuesFor([], PLAYER_ID, { before: null, after: "bot-1" })];
  const signatures = all.map((cue) => {
    audio.createOscillator.mockClear();
    audio.createBufferSource.mockClear();
    sound.playCues([cue]);
    const tones = audio.createOscillator.mock.results.map(({ value }) => value.frequency.setValueAtTime.mock.calls);
    const bursts = audio.createBufferSource.mock.results.map(({ value }) => value.stop.mock.calls);
    return JSON.stringify({ tones, bursts });
  });
  expect(new Set(signatures).size).toBe(all.length);
  expect(audio.createBuffer).toHaveBeenCalledTimes(1);
});

it("WRECK-T23: the sound switch is remembered and silences every cue", async () => {
  vi.stubGlobal("AudioContext", FakeAudio);
  vi.stubGlobal("WebGL2RenderingContext", class {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ getExtension: () => null } as never);
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  const loadCity = vi.fn(async () => ({ ok: true as const, city, from: "cache" as const, stats: null, notes: [] }));
  const app = <App loadCity={loadCity} createMap={map} />;
  const view = render(app);
  expect(screen.queryByRole("switch", { name: "Sound" })).toBeNull();
  expect(loadCity).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Play" })); });

  const soundSwitch = () => screen.getByRole("switch", { name: "Sound" });
  expect(soundSwitch().getAttribute("aria-checked")).toBe("true");
  fireEvent.click(soundSwitch());
  expect(soundSwitch().getAttribute("aria-checked")).toBe("false");
  expect(localStorage.getItem(SOUND_KEY)).toBe("off");
  view.rerender(<App loadCity={loadCity} createMap={map} />);
  expect(soundSwitch().getAttribute("aria-checked")).toBe("false");
  expect(FakeAudio.instances).toHaveLength(0);

  hide(true);
  hide(false);
  const resume = screen.getByRole("button", { name: /tap to resume/i });
  fireEvent.click(soundSwitch());
  expect(localStorage.getItem(SOUND_KEY)).toBe("on");
  expect(screen.getByRole("button", { name: /tap to resume/i })).toBe(resume);
  expect(FakeAudio.instances).toHaveLength(0);
  fireEvent.click(resume);

  const audio = FakeAudio.instances[0]!;
  fireEvent.keyDown(window, { key: "j" });
  act(() => { vi.advanceTimersByTime(100); });
  expect(audio.createOscillator).toHaveBeenCalled();
  const master = audio.createGain.mock.results[0]!.value;
  expect(master.gain.value).toBeGreaterThan(0);
  const starts = audio.createOscillator.mock.calls.length + audio.createBufferSource.mock.calls.length;
  fireEvent.click(soundSwitch());
  expect(master.gain.value).toBe(0);
  act(() => { vi.advanceTimersByTime(600); });
  expect(audio.createOscillator.mock.calls.length + audio.createBufferSource.mock.calls.length).toBe(starts);
  expect(audio.resume).toHaveBeenCalledTimes(1);
  expect(loadCity).toHaveBeenCalledTimes(1);

  const muted = createMatchSound({ context: () => audio as unknown as AudioContext, muted: true });
  const gains = audio.createGain.mock.calls.length;
  for (const event of combat) muted.playCues(cuesFor([event], PLAYER_ID, { before: null, after: "bot-1" }));
  expect(audio.createGain).toHaveBeenCalledTimes(gains);
  expect(audio.createOscillator.mock.calls.length + audio.createBufferSource.mock.calls.length).toBe(starts);

  view.unmount();
  const secondView = render(app);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Play" })); });
  expect(soundSwitch().getAttribute("aria-checked")).toBe("false");
  const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Blocked write"); });
  fireEvent.click(soundSwitch());
  expect(soundSwitch().getAttribute("aria-checked")).toBe("true");
  expect(localStorage.getItem(SOUND_KEY)).toBe("off");
  set.mockRestore();
  expect(FakeAudio.instances).toHaveLength(1);
  const stage = secondView.container.querySelector(".drive-stage")!;
  fireEvent.pointerDown(stage, { pointerType: "touch", button: 0 });
  expect(FakeAudio.instances).toHaveLength(1);
  fireEvent.pointerUp(stage, { pointerType: "touch", button: 0 });
  expect(FakeAudio.instances).toHaveLength(2);
  const secondAudio = FakeAudio.instances[1]!;
  fireEvent.keyDown(window, { key: "j" });
  act(() => { vi.advanceTimersByTime(100); });
  expect(secondAudio.createOscillator).toHaveBeenCalled();
  secondView.unmount();
  const getItem = Storage.prototype.getItem;
  const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key) {
    if (key === SOUND_KEY) throw new Error("Blocked read");
    return getItem.call(this, key);
  });
  expect(readSoundMuted()).toBe(false);
  render(app);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Play" })); });
  expect(soundSwitch().getAttribute("aria-checked")).toBe("true");
  get.mockRestore();
});
