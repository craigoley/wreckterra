// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import cityFile from "../../public/maps/midtown/city.json";
import App from "../../src/App";
import type { CitySceneProps } from "../../src/game/CityScene";
import type { Crash } from "../../src/game/crashes";
import { useDriverControls, VEHICLES } from "../../src/game/VehicleScene";
import WorldDrive from "../../src/game/WorldDrive";
import { parseCity } from "../../src/maps/midtown";
import { PLAYER_ID } from "../../src/sim/combat";
import type { MapFactory } from "../../src/ui/StartScreen";

const scene = vi.hoisted(() => ({ props: null as unknown }));
vi.mock("../../src/game/CityScene", () => ({ CityScene: (props: unknown) => { scene.props = props; return <canvas data-testid="view" />; } }));

const city = parseCity(cityFile);
const map: MapFactory = async () => ({ show: () => undefined, destroy: () => undefined });
const loadCity = async () => ({ ok: true as const, city, from: "cache" as const, stats: null, notes: [] });

const parameter = () => ({ value: 1, setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn(), setTargetAtTime: vi.fn() });
const audioNode = () => ({ connect: vi.fn(), disconnect: vi.fn() });
const sourceNode = () => ({ ...audioNode(), start: vi.fn(), stop: vi.fn(), onended: null });
class FakeAudio {
  static last: FakeAudio | null = null;
  state: AudioContextState = "suspended";
  currentTime = 10;
  sampleRate = 24000;
  destination = audioNode();
  resume = vi.fn(() => { this.state = "running"; });
  suspend = vi.fn(() => { this.state = "suspended"; });
  close = vi.fn(() => { this.state = "closed"; });
  createGain = vi.fn(() => ({ ...audioNode(), gain: parameter() }));
  createBiquadFilter = vi.fn(() => ({ ...audioNode(), frequency: parameter(), type: "lowpass" }));
  createOscillator = vi.fn(() => ({ ...sourceNode(), frequency: parameter() }));
  createBuffer = vi.fn((_channels: number, length: number) => ({ getChannelData: () => new Float32Array(length) }));
  createBufferSource = vi.fn(() => ({ ...sourceNode(), playbackRate: { value: 1 } }));
  constructor() { FakeAudio.last = this; }
}

beforeEach(() => {
  FakeAudio.last = null;
  vi.stubGlobal("AudioContext", FakeAudio);
  vi.stubGlobal("WebGL2RenderingContext", class {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ getExtension: () => null } as never);
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function Drive() {
  const controls = useDriverControls();
  return <WorldDrive place={{ lat: 40.7549, lon: -73.984, name: "Midtown" }} city={city} loadCity={loadCity} vehicle={VEHICLES[0]} controls={controls}
    muted={false} onSoundChange={() => {}} onLeave={() => {}} onEnterCity={() => {}} />;
}

/** What the scene reports is heard once the player has tapped, and not with the sound off. */
async function check() {
  const { onCrash, match } = scene.props as CitySceneProps;
  const car = match.snapshot().vehicles[0]!;
  const crash: Crash = { kind: "wall", x: car.x, z: car.z, turn: 0, long: 2.6, height: 1, fallX: 0, fallZ: 1, carX: car.x, carZ: car.z, goX: 0, goZ: 1, speed: 20, playerId: PLAYER_ID };
  act(() => onCrash!([crash]));
  expect(FakeAudio.last).toBeNull();
  fireEvent.pointerDown(screen.getByTestId("view"), { button: 0, pointerType: "mouse" });
  const audio = FakeAudio.last! as FakeAudio;
  expect(audio.state).toBe("running");
  const bursts = () => audio.createBufferSource.mock.calls.length;
  const before = bursts();
  act(() => onCrash!([crash]));
  expect(bursts()).toBeGreaterThan(before);
  fireEvent.click(screen.getByRole("switch", { name: "Sound" }));
  audio.currentTime += 1;
  const off = bursts();
  act(() => onCrash!([crash]));
  expect(bursts()).toBe(off);
}

it("a match lets the player hear what falls, and follows the sound switch", async () => {
  render(<App loadCity={loadCity} createMap={map} />);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Play" })); });
  await vi.waitFor(() => expect(screen.getByTestId("view")).toBeTruthy());
  await check();
});

it("so does a drive through the world", async () => {
  render(<Drive />);
  await vi.waitFor(() => expect(screen.getByTestId("view")).toBeTruthy());
  await check();
});
