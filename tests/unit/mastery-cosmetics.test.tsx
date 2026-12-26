import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Children, createElement, isValidElement, type ReactNode } from "react";
import { BufferGeometry, Color, MeshBasicMaterial, type Mesh } from "three";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import cityFile from "../../public/maps/midtown/city.json";
import App from "../../src/App";
import { createCarGeometry, createCarModel, DECAL_COLOUR, GOLD_TRIM_COLOUR } from "../../src/game/carModel";
import { CityScene } from "../../src/game/CityScene";
import type { CityBattleProps } from "../../src/game/VehicleScene";
import { parseCity } from "../../src/maps/midtown";
import { limitToPlaySquare, type LiveCityOutcome } from "../../src/maps/tile-city";
import { encodeProfile, PROFILE_KEY, type MatchRecord } from "../../src/progress/profile";
import { carCosmetics, GOLD_TRIM, ROAD_WORN_DECAL } from "../../src/progress/rewards";
import { createCityMatch, MATCH_TICKS } from "../../src/sim/combat";
import type { CarModel } from "../../src/game/carModel";

const shown = vi.hoisted(() => ({ current: null as CityBattleProps | null, models: [] as { shape: { trim: string; cosmetics?: readonly string[] }; body: BufferGeometry }[] }));

vi.mock("@react-three/fiber", () => ({
  // Only the cars are drawn: the rest of the scene needs a real renderer.
  Canvas: ({ children }: { children: ReactNode }) => <>{Children.toArray(children).filter((node) => isValidElement(node) && typeof node.type === "function" && node.type.name === "Fighter")}</>,
  useThree: () => null,
  useFrame: () => undefined,
}));
vi.mock(import("../../src/game/cityMaterials"), async (original) => ({
  ...await original(),
  // jsdom has no 2D context for the actual texture painter.
  createCityMaterials: () => ({ dispose: () => undefined }) as never,
}));
vi.mock(import("../../src/game/carModel"), async (original) => {
  const real = await original();
  return {
    ...real,
    createCarModel: (shape, paint, tyre): CarModel => {
      const model = real.createCarModel(shape, paint, tyre);
      shown.models.push({ shape, body: (model.sprung.children[0] as Mesh).geometry });
      return model;
    },
  };
});
vi.mock(import("../../src/game/VehicleScene"), async (original) => ({
  ...await original(),
  CityBattle: (props: CityBattleProps) => { shown.current = props; return <canvas aria-label="Rendered city" />; },
}));

const city = parseCity(cityFile);

beforeEach(() => {
  localStorage.clear();
  shown.models.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => {}); // React does not know the names of three's own elements
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
afterEach(() => { cleanup(); shown.current = null; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** The vertices of a body that are painted this colour. */
function painted(geometry: BufferGeometry, hex: string): { x: number; y: number; z: number }[] {
  const want = new Color(hex);
  const colour = geometry.getAttribute("color");
  const position = geometry.getAttribute("position");
  const found: { x: number; y: number; z: number }[] = [];
  for (let i = 0; i < colour.count; i += 1) {
    if (Math.abs(colour.getX(i) - want.r) < 1e-4 && Math.abs(colour.getY(i) - want.g) < 1e-4 && Math.abs(colour.getZ(i) - want.b) < 1e-4) {
      found.push({ x: position.getX(i), y: position.getY(i), z: position.getZ(i) });
    }
  }
  return found;
}
const STEEL = "#9aa4ac";
const ACCENT = "#35b6ff";
const box = (geometry: BufferGeometry) => { geometry.computeBoundingBox(); return geometry.boundingBox!; };

it("WRECK-T75: earned cosmetics are drawn on the car inside its outline", () => {
  for (const [kind, rammer] of [["switchback", false], ["rivet", false], ["voltage", false], ["rivet", true]] as const) {
    const plain = createCarGeometry(kind, "#e88b43", ACCENT, rammer);
    expect(painted(plain.body, GOLD_TRIM_COLOUR)).toHaveLength(0);
    expect(painted(plain.body, DECAL_COLOUR)).toHaveLength(0);
    expect(painted(plain.body, STEEL).length).toBeGreaterThan(0);
    // No cosmetics given and an empty list build the same car.
    const empty = createCarGeometry(kind, "#e88b43", ACCENT, rammer, []);
    expect([...empty.body.getAttribute("position").array]).toEqual([...plain.body.getAttribute("position").array]);

    const gold = createCarGeometry(kind, "#e88b43", ACCENT, rammer, [GOLD_TRIM]);
    expect(painted(gold.body, GOLD_TRIM_COLOUR).length).toBeGreaterThan(0);
    expect(painted(gold.body, STEEL)).toHaveLength(0);
    expect(painted(gold.body, ACCENT).length).toBeGreaterThan(0);
    expect(painted(gold.body, DECAL_COLOUR)).toHaveLength(0);

    const decal = createCarGeometry(kind, "#e88b43", ACCENT, rammer, [ROAD_WORN_DECAL]);
    const marks = painted(decal.body, DECAL_COLOUR);
    expect(marks.some((p) => p.x < 0)).toBe(true);
    expect(marks.some((p) => p.x > 0)).toBe(true);
    expect(painted(decal.body, GOLD_TRIM_COLOUR)).toHaveLength(0);
    expect(painted(decal.body, STEEL).length).toBe(painted(plain.body, STEEL).length);
    // The decal lies on the door plate, not out in the street.
    for (const p of marks) expect(Math.abs(p.x)).toBeGreaterThan(0.95);
    // The door plate is 0.34 m tall and 1.35 m long, centred at height 0.8 and 0.05 m behind the middle.
    // The roundel and its slash stay inside that footprint, so nothing hangs over its edges.
    const slash = painted(decal.body, "#2a2522").filter((p) => Math.abs(p.x) > 0.95 && Math.abs(p.x) < 1.1 && p.y > 0.6 && p.y < 1.0);
    expect(slash.length).toBeGreaterThan(0);
    for (const p of [...marks, ...slash]) {
      expect(Math.abs(p.y - 0.8)).toBeLessThanOrEqual(0.17);
      expect(p.z).toBeGreaterThanOrEqual(-0.05 - 0.675);
      expect(p.z).toBeLessThanOrEqual(-0.05 + 0.675);
    }

    const both = createCarGeometry(kind, "#e88b43", ACCENT, rammer, [ROAD_WORN_DECAL, GOLD_TRIM]);
    const [outer, inner] = [box(both.body), box(plain.body)];
    for (const axis of ["x", "y", "z"] as const) {
      expect(outer.min[axis]).toBeCloseTo(inner.min[axis], 2);
      expect(outer.max[axis]).toBeCloseTo(inner.max[axis], 2);
    }
    expect(both.body.getAttribute("position").count / 3).toBeLessThan(1500);
    expect([...both.lamps.getAttribute("position").array]).toEqual([...plain.lamps.getAttribute("position").array]);
    expect(painted(both.body, ACCENT).length).toBeGreaterThan(0);

    const model = createCarModel({ kind, color: "#e88b43", trim: ACCENT, rammer, cosmetics: [ROAD_WORN_DECAL, GOLD_TRIM] }, new MeshBasicMaterial(), new MeshBasicMaterial());
    const meshes: string[] = [];
    model.car.traverse((node) => { if ((node as Mesh).isMesh) meshes.push(node.type); });
    expect(meshes).toHaveLength(3);
    model.dispose();
    for (const car of [plain, empty, gold, decal, both]) car.dispose();
  }
});

const record = (n: number, over: Partial<MatchRecord> = {}): MatchRecord => ({
  id: `m${n}`, vehicle: "switchback", outcome: "won", reason: "last-car-running", ticks: 600, difficulty: null, passport: null, testDrive: false, verified: false, ...over,
});
const save = (matches: MatchRecord[]) => localStorage.setItem(PROFILE_KEY, encodeProfile({ matches }));

it("WRECK-T75: a player's car wears the cosmetics its mastery has earned, and no bot does", () => {
  const profile = (matches: MatchRecord[]) => ({ matches });
  expect(carCosmetics(profile([]), "switchback")).toEqual([]);
  // A won match is three points and a lost one is one.
  expect(carCosmetics(profile([record(1, { outcome: "lost" }), record(2, { outcome: "lost" })]), "switchback")).toEqual([]);
  expect(carCosmetics(profile([record(1)]), "switchback")).toEqual([ROAD_WORN_DECAL]);
  expect(carCosmetics(profile([1, 2, 3, 4].map((n) => record(n))), "switchback")).toEqual([ROAD_WORN_DECAL, GOLD_TRIM]);
  // Mastery belongs to the car that earned it, and a test drive earns none.
  expect(carCosmetics(profile([1, 2, 3, 4].map((n) => record(n))), "rivet")).toEqual([]);
  expect(carCosmetics(profile([1, 2, 3, 4].map((n) => record(n, { testDrive: true }))), "switchback")).toEqual([]);

  // A seeded match where a bot drives the player's own car.
  let seed = 1;
  const rival = (n: number) => createCityMatch(city, { seed: n, playerVehicle: "switchback" }).snapshot().vehicles.some((car) => car.bot && car.kind === "switchback");
  while (!rival(seed)) seed += 1;
  const match = createCityMatch(city, { seed, playerVehicle: "switchback" });
  const props = { bus: { current: { events: [] } }, colors: { switchback: "#e88b43", rivet: "#9dad88", voltage: "#b2cfde" }, maxSpeed: 40, city, match };
  const both = [ROAD_WORN_DECAL, GOLD_TRIM];
  const view = render(<CityScene {...props} playerCosmetics={both} />);
  const fleet = match.snapshot().vehicles;
  expect(shown.models).toHaveLength(fleet.length);
  const mine = shown.models.filter(({ shape }) => shape.trim === ACCENT);
  const bots = shown.models.filter(({ shape }) => shape.trim !== ACCENT);
  expect(mine).toHaveLength(1);
  expect(bots).toHaveLength(fleet.filter((car) => car.bot).length);
  expect(fleet.filter((car) => car.bot && car.kind === "switchback").length).toBeGreaterThan(0);
  expect(painted(mine[0]!.body, GOLD_TRIM_COLOUR).length).toBeGreaterThan(0);
  expect(painted(mine[0]!.body, DECAL_COLOUR).length).toBeGreaterThan(0);
  for (const { shape, body } of bots) {
    expect(shape.cosmetics ?? []).toEqual([]);
    expect(painted(body, GOLD_TRIM_COLOUR)).toHaveLength(0);
    expect(painted(body, DECAL_COLOUR)).toHaveLength(0);
  }

  // A re-render with equal cosmetics builds no new car.
  const built = shown.models.length;
  view.rerender(<CityScene {...props} playerCosmetics={[...both]} />);
  expect(shown.models).toHaveLength(built);
  view.unmount();

  shown.models.length = 0;
  render(<CityScene {...props} match={createCityMatch(city, { seed, playerVehicle: "switchback" })} />);
  for (const { body } of shown.models) {
    expect(painted(body, GOLD_TRIM_COLOUR)).toHaveLength(0);
    expect(painted(body, DECAL_COLOUR)).toHaveLength(0);
  }
});

/** Animation frames under the test's hand, so a match moves only when it says so. */
function handFrames() {
  let now = 0;
  let next = 1;
  const waiting = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { waiting.set(next, callback); return next++; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { waiting.delete(id); });
  vi.spyOn(performance, "now").mockImplementation(() => now);
  return (count: number) => act(() => {
    for (let i = 0; i < count; i += 1) {
      now += 1000 / 60;
      const due = [...waiting.values()];
      waiting.clear();
      for (const callback of due) callback(now);
    }
  });
}

const createMap = async () => ({ show: () => undefined, destroy: () => undefined });
async function openApp(loadCity: (...args: never[]) => Promise<unknown> = async () => ({ ok: true, city })) {
  render(createElement(App, { loadCity: loadCity as never, createMap }));
}
const names = () => shown.current!.cosmetics;

it("WRECK-T75: a match and a World Drive start with the car's earned cosmetics", async () => {
  const frames = handFrames();

  // Four wins with the Switchback are mastery 12.
  save([1, 2, 3, 4].map((n) => record(n)));
  await openApp();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Play" })); });
  frames(5);
  expect(names()).toEqual([ROAD_WORN_DECAL, GOLD_TRIM]);
  cleanup();
  shown.current = null;

  // Nothing earned, nothing worn.
  localStorage.clear();
  await openApp();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Play" })); });
  frames(5);
  expect(names() ?? []).toEqual([]);
  cleanup();
  shown.current = null;

  // Mastery 2: a saved result that reaches mastery 3 does not restart the running match, and Restart then wears it.
  save([record(1, { outcome: "lost" }), record(2, { outcome: "lost" })]);
  await openApp();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Play" })); });
  frames(5);
  const first = shown.current!.match;
  expect(names() ?? []).toEqual([]);
  for (let i = 0; i < MATCH_TICKS / 30 + 10 && first.snapshot().match.status === "running"; i += 1) frames(30);
  expect(first.snapshot().match.status).not.toBe("running");
  await act(async () => undefined);
  expect(JSON.parse(localStorage.getItem(PROFILE_KEY)!).matches).toHaveLength(3);
  expect(shown.current!.match).toBe(first);
  expect(names() ?? []).toEqual([]);
  fireEvent.click(screen.getAllByRole("button", { name: "Restart" })[0]!);
  frames(2);
  expect(shown.current!.match).toBe(first);
  expect(first.snapshot().match.status).toBe("running");
  expect(names()).toEqual([ROAD_WORN_DECAL]);
  cleanup();
  shown.current = null;

  // World Drive, from the first square to the next.
  localStorage.clear();
  save([1, 2, 3, 4].map((n) => record(n)));
  const track = (lat: number, lon: number) => limitToPlaySquare({
    ...city, origin: { lat, lon }, buildings: [], parks: [], sidewalks: [], trees: [], lamps: [],
    roads: [{ ...city.roads[0]!, points: [[-350, 0], [350, 0]], width: 12 }],
    spawns: [{ x: 0, z: 0, heading: Math.PI / 2 }],
  });
  const loadCity = vi.fn(async (point: { lat: number; lon: number }): Promise<LiveCityOutcome> =>
    ({ ok: true, city: track(point.lat, point.lon), from: "network", stats: null, notes: [] }));
  await openApp(loadCity as never);
  fireEvent.click(screen.getByRole("button", { name: "The Loop, Chicago" }));
  fireEvent.click(screen.getByRole("button", { name: "World Drive" }));
  await screen.findByLabelText("Rendered city");
  expect(names()).toEqual([ROAD_WORN_DECAL, GOLD_TRIM]);
  const firstSquare = shown.current!.city.origin;
  fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp" });
  for (let i = 0; i < 400 && shown.current!.city.origin === firstSquare; i += 1) {
    frames(30);
    await act(async () => undefined);
  }
  expect(shown.current!.city.origin).not.toEqual(firstSquare);
  expect(names()).toEqual([ROAD_WORN_DECAL, GOLD_TRIM]);
  cleanup();
  shown.current = null;

  // A result another tab saves during a drive shows from the next drive, not from the next square.
  localStorage.clear();
  save([record(1, { outcome: "lost" })]);
  await openApp(loadCity as never);
  fireEvent.click(screen.getByRole("button", { name: "The Loop, Chicago" }));
  fireEvent.click(screen.getByRole("button", { name: "World Drive" }));
  await screen.findByLabelText("Rendered city");
  expect(names()).toEqual([]);
  const opened = shown.current!.city.origin;
  save([1, 2, 3, 4].map((n) => record(n)));
  // Leaving the page saves, which reads the other tab's result; the drive is held until the player returns.
  act(() => window.dispatchEvent(new Event("pagehide")));
  fireEvent.click(screen.getByRole("button", { name: /tap to resume/ }));
  fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp" });
  for (let i = 0; i < 400 && shown.current!.city.origin === opened; i += 1) {
    frames(30);
    await act(async () => undefined);
  }
  expect(shown.current!.city.origin).not.toEqual(opened);
  expect(names()).toEqual([]);
}, 120_000);
