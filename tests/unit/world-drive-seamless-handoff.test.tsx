import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { isValidElement, useEffect, type Context, type ReactNode } from "react";
import { PerspectiveCamera } from "three";
import { afterEach, expect, it, vi } from "vitest";
import midtown from "../../public/maps/midtown/city.json";
import { ChaseCamera, chaseShot } from "../../src/game/ChaseCamera";
import { RUNNING } from "../../src/game/lifecycle";
import { VEHICLES, useDriverControls, type CityBattleProps } from "../../src/game/VehicleScene";
import WorldDrive from "../../src/game/WorldDrive";
import type { LatLon } from "../../src/maps/city-cache";
import type { CityData } from "../../src/maps/city-compiler";
import { parseCity } from "../../src/maps/midtown";
import { limitToPlaySquare, type LiveCityOutcome } from "../../src/maps/tile-city";
import { createCellLattice, handoffFor } from "../../src/maps/world-cells";
import { createCityMatch, type CityMatchAuthority } from "../../src/sim/combat";

type Shift = { x: number; z: number };
type DrawnBattle = CityBattleProps & { shift?: Shift | null };
type Frame = (state: unknown, delta: number) => void;
const view = vi.hoisted(() => ({
  battle: null as DrawnBattle | null,
  battleMounts: 0,
  battleUnmounts: 0,
  canvasMounts: 0,
  surface: null as Surface | null,
  dpr: 0,
  materials: vi.fn(() => ({ dispose: vi.fn() })),
}));

vi.mock(import("../../src/game/VehicleScene"), async (original) => ({
  ...await original(),
  CityBattle: (props: DrawnBattle) => {
    view.battle = props;
    useEffect(() => {
      view.battleMounts += 1;
      return () => { view.battleUnmounts += 1; };
    }, []);
    return <canvas aria-label="World Drive view" />;
  },
}));

const fiber = vi.hoisted(() => ({ Scope: null as unknown as Context<Surface> }));
interface Surface { camera: PerspectiveCamera; frames: Map<Frame, number> }

vi.mock("@react-three/fiber", async () => {
  const { Children, createContext, useContext, useLayoutEffect, useState } = await import("react");
  fiber.Scope = createContext<Surface>(null!);
  return {
    Canvas: ({ camera, dpr, children }: { camera: { fov: number }; dpr: number; children: ReactNode[] }) => {
      view.dpr = dpr;
      const [surface] = useState<Surface>(() => ({ camera: new PerspectiveCamera(camera.fov), frames: new Map() }));
      view.surface = surface;
      useEffect(() => { view.canvasMounts += 1; }, []);
      return <fiber.Scope.Provider value={surface}>
        <canvas aria-label="City canvas" />
        {Children.toArray(children).filter((node) => isValidElement(node) && typeof node.type === "function"
          && ["Hub", "ChaseCamera", "QualityGovernor"].includes(node.type.name))}
      </fiber.Scope.Provider>;
    },
    useThree: (select: (state: Surface) => unknown) => select(useContext(fiber.Scope)),
    useFrame: (frame: Frame, priority = 0) => {
      const { frames } = useContext(fiber.Scope);
      useLayoutEffect(() => {
        frames.set(frame, priority);
        return () => { frames.delete(frame); };
      }, [frame, frames, priority]);
    },
  };
});

vi.mock("../../src/game/cityMaterials", async (original) => ({
  ...await original<typeof import("../../src/game/cityMaterials")>(),
  // jsdom has no 2D context for the actual texture painter.
  createCityMaterials: view.materials,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  view.battle = null;
  view.battleMounts = 0;
  view.battleUnmounts = 0;
  view.canvasMounts = 0;
  view.surface = null;
  view.materials.mockClear();
});

const source = parseCity(midtown);
const place = { lat: 0, lon: 1, name: "Equatorial drive" };
function track(origin: LatLon, startX = 0, opponents: number[] = []): CityData {
  const road = { ...source.roads[0]!, points: [[-350, 0], [350, 0]] as [number, number][], nodeIds: [1, 2], width: 12 };
  return limitToPlaySquare({
    ...source, origin, buildings: [], parks: [], sidewalks: [], trees: [], lamps: [], roads: [road],
    graph: {
      nodes: [{ id: 1, x: -350, z: 0 }, { id: 2, x: 350, z: 0 }],
      edges: [{ from: 0, to: 1, roadId: road.id, width: 12, length: 700 }],
    },
    spawns: [{ x: startX, z: 0, heading: Math.PI / 2 }, ...opponents.map((x) => ({ x, z: 0, heading: -Math.PI / 2 }))],
  });
}

function driveFrames() {
  let now = 0;
  let id = 0;
  const queued = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => { queued.set(++id, frame); return id; });
  vi.stubGlobal("cancelAnimationFrame", (key: number) => queued.delete(key));
  function frame(ms: number) {
    now += ms;
    for (const [key, draw] of [...queued]) {
      queued.delete(key);
      draw(now);
    }
  }
  return {
    step: (ms: number) => act(() => frame(ms)),
    until(done: () => boolean) {
      act(() => { for (let i = 0; i < 1800 && !done(); i += 1) frame(100); });
      expect(done()).toBe(true);
    },
  };
}

const match = () => view.battle!.match as CityMatchAuthority;

it("WRECK-T33: a World Drive keeps one 3D view across square handoffs and Drive on", async () => {
  const initialCity = track(place, 200);
  const lattice = createCellLattice(place);
  let finishLoad: ((square: CityData) => void) | undefined;
  const loadCity = vi.fn((_point: LatLon) => new Promise<LiveCityOutcome>((resolve) => {
    finishLoad = (square) => {
      finishLoad = undefined;
      resolve({ ok: true, city: square, from: "network", stats: null, notes: [] });
    };
  }));
  const entered = vi.fn<(city: CityData) => void>();
  const frames = driveFrames();
  function Drive() {
    const controls = useDriverControls();
    return <WorldDrive city={initialCity} place={place} loadCity={loadCity} vehicle={VEHICLES[0]} controls={controls}
      difficulty="hard" muted onSoundChange={() => undefined} onLeave={() => undefined} onEnterCity={entered} />;
  }
  render(<Drive />);
  const canvas = screen.getByLabelText("World Drive view");
  expect(view.battle!.city).toBe(initialCity);
  expect(view.battle!.shift).toBeNull();
  fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp" });

  for (const i of [1, 2]) {
    const previousCell = lattice.neighbourCell(i - 1, 0);
    const nextCell = lattice.neighbourCell(i, 0);
    if (!previousCell.ok || !nextCell.ok) throw new Error("Expected neighbouring squares");
    const previousMatch = match();
    frames.until(() => handoffFor(previousMatch.playerMotion(), previousCell.stepMetres)?.di === 1);
    expect(loadCity).toHaveBeenCalledTimes(i);
    expect(loadCity).toHaveBeenLastCalledWith(nextCell.center, expect.any(Function), expect.any(AbortSignal));
    const square = track(nextCell.center, 0, i === 2 ? [-145, -30] : []);
    await act(async () => { finishLoad!(square); });
    const before = previousMatch.playerMotion();
    frames.step(0);
    const after = match().playerMotion();
    expect(match()).not.toBe(previousMatch);
    expect(view.battle!.city).toBe(square);
    expect(entered).toHaveBeenNthCalledWith(i, square);
    expect(screen.getByLabelText("World Drive view")).toBe(canvas);
    expect(view.battle!.shift?.x).toBeCloseTo(after.x - before.x, 6);
    expect(view.battle!.shift?.z).toBeCloseTo(after.z - before.z, 6);
  }

  fireEvent.keyUp(window, { key: "ArrowUp", code: "ArrowUp" });
  fireEvent.keyDown(window, { key: "b", code: "KeyB" });
  frames.until(() => !match().snapshot().vehicles[0]!.alive);
  const wreck = match();
  const square = view.battle!.city;
  fireEvent.click(screen.getByRole("button", { name: "Drive on" }));
  expect(match()).not.toBe(wreck);
  expect(match().snapshot().vehicles[0]!.alive).toBe(true);
  expect(view.battle!.city).toBe(square);
  expect(view.battle!.shift).toBeNull();
  expect(screen.getByLabelText("World Drive view")).toBe(canvas);
  expect(view.battleMounts).toBe(1);
  expect(view.battleUnmounts).toBe(0);
});

function draw(surface: Surface, delta: number) {
  for (const [frame] of [...surface.frames].sort((a, b) => a[1] - b[1])) frame({}, delta);
}

it("WRECK-T33: a city scene given a new square keeps its canvas, materials and graphics level", async () => {
  const { CityBattle } = await vi.importActual<typeof import("../../src/game/VehicleScene")>("../../src/game/VehicleScene");
  await import("../../src/game/CityScene");
  vi.stubGlobal("WebGL2RenderingContext", class {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({ getExtension: () => null }) as unknown as WebGL2RenderingContext);
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(pointer: coarse)" }));
  vi.stubGlobal("devicePixelRatio", 3);
  const first = track(place, 310);
  const second = track({ ...place, lon: 1.0056 }, -310);
  const props = { bus: { current: { events: [] } }, vehicle: VEHICLES[0], page: RUNNING,
    onRendererFailed: vi.fn(), onRetry: vi.fn() };
  const initial = createCityMatch(first, { seed: 33, freeDrive: {} });
  const next = createCityMatch(second, { seed: 33, freeDrive: {} });
  const stage = render(<CityBattle {...props} city={first} match={initial} />);
  const canvas = await screen.findByLabelText("City canvas", {}, { timeout: 5_000 });
  act(() => {
    for (let i = 0; i < 150; i += 1) draw(view.surface!, 1 / 25);
  });
  expect(view.dpr).toBe(1.1);
  const camera = view.surface!.camera;
  const before = camera.position.clone();
  const handoff = { shift: { x: -620, z: 0 } };
  stage.rerender(<CityBattle {...props} {...handoff} city={second} match={next} />);
  act(() => draw(view.surface!, 0));
  expect(screen.getByLabelText("City canvas")).toBe(canvas);
  expect(view.canvasMounts).toBe(1);
  expect(view.materials).toHaveBeenCalledTimes(1);
  expect(view.dpr).toBe(1.1);
  expect(camera.position.x).toBeCloseTo(before.x - 620, 6);
  expect(camera.position.y).toBeCloseTo(before.y, 6);
  expect(camera.position.z).toBeCloseTo(before.z, 6);
}, 15_000);

it("WRECK-T33: the chase camera carries across a handoff and re-places after a cut", () => {
  const shifted = { camera: new PerspectiveCamera(62), frames: new Map<Frame, number>() };
  const reference = { camera: new PerspectiveCamera(62), frames: new Map<Frame, number>() };
  const east = { x: 310, z: 15, heading: Math.PI / 2, speed: 30 };
  const car = { current: east };
  const control = { current: east };
  const pending = { current: null as { shift: Shift | null; cut: boolean } | null };
  const props = { car, maxSpeed: 40, rebase: pending };
  render(<>
    <fiber.Scope.Provider value={shifted}><ChaseCamera {...props} /></fiber.Scope.Provider>
    <fiber.Scope.Provider value={reference}><ChaseCamera car={control} maxSpeed={props.maxSpeed} /></fiber.Scope.Provider>
  </>);
  for (let i = 0; i < 30; i += 1) {
    draw(shifted, 1 / 60);
    draw(reference, 1 / 60);
  }
  // Turn just before crossing so the comparison includes a lagging heading and a nonzero roll.
  control.current = { ...east, heading: east.heading - 0.5 };
  car.current = control.current;
  draw(shifted, 1 / 60);
  draw(reference, 1 / 60);
  car.current = { ...control.current, x: east.x - 620 };
  pending.current = { shift: { x: -620, z: 0 }, cut: false };
  for (let i = 0; i < 2; i += 1) {
    draw(shifted, 1 / 60);
    draw(reference, 1 / 60);
    expect(shifted.camera.position.x + 620).toBeCloseTo(reference.camera.position.x, 6);
    expect(shifted.camera.position.y).toBeCloseTo(reference.camera.position.y, 6);
    expect(shifted.camera.position.z).toBeCloseTo(reference.camera.position.z, 6);
    expect(shifted.camera.quaternion.angleTo(reference.camera.quaternion)).toBeLessThan(1e-6);
    expect(shifted.camera.fov).toBe(reference.camera.fov);
  }
  expect(pending.current).toBeNull();

  const north = { x: 10, z: 80, heading: Math.PI, speed: 0 };
  car.current = north;
  pending.current = { shift: null, cut: true };
  draw(shifted, 1 / 60);
  const shot = chaseShot(north, north.heading, props.maxSpeed);
  expect(shifted.camera.position.toArray()).toEqual(shot.position);
  const fresh = new PerspectiveCamera();
  fresh.position.set(...shot.position);
  fresh.lookAt(...shot.look);
  expect(shifted.camera.quaternion.angleTo(fresh.quaternion)).toBeLessThan(1e-6);
  expect(pending.current).toBeNull();
});
