// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { Mesh, ShaderLib, type BufferGeometry, type InstancedBufferGeometry } from "three";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCarGeometry, createWheelGeometry } from "../../src/game/carModel";
import { cameraReach, chaseShot } from "../../src/game/ChaseCamera";
import { buildCityGeometry, createLeaves, fleetPaint, hidesPlayer } from "../../src/game/CityScene";
import { CombatEffects } from "../../src/game/CombatEffects";
import { createParticles, upClose } from "../../src/game/particles";
import { createStreetMarks } from "../../src/game/streetMarks";
import { parseCity } from "../../src/maps/midtown";
import { createCityMatch, PLAYER_ID } from "../../src/sim/combat";
import { CONTRACT_VERSION, type CombatSnapshot, type SimEvent } from "../../src/sim/contracts";

const stage = vi.hoisted(() => ({ frame: (_state: unknown, _delta: number) => {}, camera: { position: { x: 0, y: 5, z: 0 } } }));
vi.mock("@react-three/fiber", () => ({
  useFrame: (frame: typeof stage.frame) => { stage.frame = frame; },
  useThree: (pick: (state: unknown) => unknown) => pick(stage),
}));
const made = vi.hoisted(() => ({ particles: [] as unknown[], marks: [] as unknown[] }));
vi.mock(import("../../src/game/particles"), async (original) => {
  const real = await original();
  return { ...real, createParticles: (count, kind) => { const layer = real.createParticles(count, kind); made.particles.push(layer); return layer; } };
});
vi.mock(import("../../src/game/streetMarks"), async (original) => {
  const real = await original();
  return { ...real, createStreetMarks: (count) => { const marks = real.createStreetMarks(count); made.marks.push(marks); return marks; } };
});

const city = parseCity(JSON.parse(readFileSync("public/maps/midtown/city.json", "utf8")));
beforeEach(() => {
  made.particles.length = 0;
  made.marks.length = 0;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(console, "error").mockImplementation(() => {}); // React does not know the names of three's own elements
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const drawn = (mesh: Mesh) => (mesh.visible ? (mesh.geometry as InstancedBufferGeometry).instanceCount : 0);
const marked = (mesh: Mesh) => (mesh.visible && Number.isFinite(mesh.geometry.drawRange.count) ? mesh.geometry.drawRange.count / 6 : 0);

it("a car is three merged shapes, whatever it is built from, and each build has its own outline", () => {
  const outline = (geometry: BufferGeometry) => { geometry.computeBoundingBox(); return geometry.boundingBox!; };
  const sizes = ["switchback", "rivet", "voltage"].map((kind) => {
    const car = createCarGeometry(kind, "#e88b43", "#35b6ff");
    for (const part of [car.body, car.lamps]) {
      expect(part.getAttribute("color").count).toBe(part.getAttribute("position").count);
      expect([...part.getAttribute("position").array].every(Number.isFinite)).toBe(true);
    }
    // Cheap enough to draw six times, twice over for the shadows.
    expect(car.body.getAttribute("position").count / 3).toBeLessThan(1500);
    const box = outline(car.body);
    expect(box.max.x).toBeCloseTo(-box.min.x, 5);
    expect(box.min.y).toBeGreaterThan(0);
    car.dispose();
    return box.max.z;
  });
  expect(sizes[1]).toBeGreaterThan(sizes[0]!);
  const ram = createCarGeometry("rivet", "#9dad88", "#e0442f", true);
  expect(outline(ram.body).max.x).toBeGreaterThan(1.4);
  expect(createWheelGeometry().getAttribute("position").count / 3).toBeLessThan(400);
});

it("only live particles are drawn, a full layer reuses the oldest, and they die on time", () => {
  const layer = createParticles(4, "smoke");
  expect(drawn(layer.mesh)).toBe(0);
  for (let i = 0; i < 6; i += 1) layer.spawn({ life: 1, x: i, y: 1, z: 0, size: 1 });
  layer.update(0.1);
  expect(drawn(layer.mesh)).toBe(4);
  const place = layer.mesh.geometry.getAttribute("place");
  expect([0, 1, 2, 3].map((i) => place.getX(i)).sort()).toEqual([2, 3, 4, 5]);
  layer.spawn({ life: 1, delay: 0.5, x: 9, y: 1, z: 0, size: 1 });
  layer.update(0.1);
  expect(drawn(layer.mesh)).toBe(3);
  layer.update(1);
  expect(layer.mesh.visible).toBe(false);
  layer.clear();
  layer.streak({ life: 1, x: 0, y: 2, z: 0, toX: 10, toY: 2, toZ: 0, size: 0.1, r: 1, g: 1, b: 1 });
  layer.update(0.01);
  expect(layer.mesh.geometry.getAttribute("along").getX(0)).toBe(10);
  expect(layer.mesh.geometry.getAttribute("place").getX(0)).toBe(5);
  layer.clear();
  expect(layer.mesh.visible).toBe(false);
  layer.dispose();
});

it("marks stay on the street until the oldest makes room", () => {
  const marks = createStreetMarks(3);
  marks.skid(0, 0, 0, 0.01);
  marks.update();
  expect(marked(marks.mesh)).toBe(0);
  marks.skid(0, 0, 0, 2);
  marks.scorch(5, 5, 3, 0);
  marks.update();
  expect(marked(marks.mesh)).toBe(2);
  for (let i = 0; i < 5; i += 1) marks.scorch(i, 0, 3, 1);
  marks.update();
  expect(marked(marks.mesh)).toBe(3);
  marks.clear();
  expect(marks.mesh.visible).toBe(false);
  marks.dispose();
});

it("every crosswalk stripe faces up and lies on a street", () => {
  const { crossings } = buildCityGeometry(city);
  const position = crossings!.getAttribute("position");
  expect(position.count).toBeGreaterThan(400);
  const toRoad = (x: number, z: number) => Math.min(...city.roads.flatMap((road) => road.points.slice(1).map((b, i) => {
    const a = road.points[i]!;
    const [dx, dz] = [b[0] - a[0], b[1] - a[1]];
    const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / (dx * dx + dz * dz || 1)));
    return Math.hypot(x - a[0] - t * dx, z - a[1] - t * dz) - road.width / 2;
  })));
  for (let i = 0; i < position.count; i += 1) {
    expect(crossings!.getAttribute("normal").getY(i)).toBe(1);
    expect(toRoad(position.getX(i), position.getZ(i))).toBeLessThan(0.5);
  }
});

it("an upright phone sees the car from further back and a wide screen as before", () => {
  expect(cameraReach(16 / 9)).toBe(1);
  expect(cameraReach(1)).toBe(1);
  const reach = cameraReach(390 / 844);
  expect(reach).toBeGreaterThan(1.3);
  const car = { x: 0, z: 0, heading: 0, speed: 0 };
  expect(chaseShot(car, 0, 30, reach).position[2]).toBeCloseTo(chaseShot(car, 0, 30).position[2] * reach, 5);
});

/** The effects over a real opening snapshot, driven one frame at a time. */
function effects() {
  const live = { current: structuredClone(createCityMatch(city, { seed: 3, playerVehicle: "switchback" }).snapshot()) as CombatSnapshot };
  const bus = { current: { events: [] as SimEvent[] } };
  render(<CombatEffects live={live} bus={bus} />);
  const [smoke, fire] = made.particles.slice(-2) as ReturnType<typeof createParticles>[];
  const street = made.marks.at(-1) as ReturnType<typeof createStreetMarks>;
  const frame = (dt = 1 / 60) => stage.frame({}, dt);
  frame();
  return { live, bus, frame, me: live.current.vehicles[0]!, smoke: () => drawn(smoke!.mesh), fire: () => drawn(fire!.mesh), marks: () => marked(street.mesh) };
}

it("a wreck throws fire and smoke, scorches the street and jolts the player's camera, and a restart clears it", () => {
  const fx = effects();
  expect([fx.smoke(), fx.fire(), fx.marks()]).toEqual([0, 0, 0]);
  const at = { x: fx.me.x, z: fx.me.z };
  fx.bus.current.events.push({ v: CONTRACT_VERSION, kind: "wrecked", tick: 1, playerId: PLAYER_ID, byId: null, ...at });
  Object.assign(fx.me, { alive: false, health: 0, wreckedTick: 1 });
  fx.live.current.tick = 2;
  const before = { ...stage.camera.position };
  for (let i = 0; i < 12; i += 1) fx.frame();
  expect(fx.bus.current.events).toEqual([]);
  expect(fx.fire()).toBeGreaterThan(20);
  expect(fx.smoke()).toBeGreaterThan(10);
  expect(fx.marks()).toBe(1);
  expect(stage.camera.position).not.toEqual(before);
  Object.assign(fx.me, { alive: true, health: fx.me.maxHealth, wreckedTick: null });
  fx.live.current.tick = 0;
  fx.frame();
  expect([fx.smoke(), fx.fire(), fx.marks()]).toEqual([0, 0, 0]);
});

it("a slide leaves rubber on the road and straight driving does not", () => {
  const fx = effects();
  const drive = (sideways: number, frames: number) => {
    for (let i = 0; i < frames; i += 1) {
      fx.me.x += (Math.sin(fx.me.heading) + Math.cos(fx.me.heading) * sideways) * 0.3;
      fx.me.z += (Math.cos(fx.me.heading) - Math.sin(fx.me.heading) * sideways) * 0.3;
      fx.frame();
    }
  };
  drive(0, 30);
  expect(fx.marks()).toBe(0);
  drive(0.6, 30);
  expect(fx.marks()).toBeGreaterThan(6);
  // A World Drive that moves the world under the car keeps none of the old square's marks.
  fx.me.x += 500;
  fx.frame();
  expect(fx.marks()).toBe(0);
});

it("a missile that ends without a hit still bursts, and hurt or boosting cars show it", () => {
  const fx = effects();
  fx.live.current.missiles = [{ id: 1, ownerId: PLAYER_ID, x: fx.me.x + 30, z: fx.me.z, heading: 0, targetId: null }];
  fx.frame();
  expect(fx.fire()).toBe(1);
  fx.live.current.missiles = [];
  fx.frame();
  expect(fx.marks()).toBe(1);
  fx.live.current.tick = -1; fx.frame();
  Object.assign(fx.me, { health: fx.me.maxHealth * 0.1, boost: 30 });
  for (let i = 0; i < 6; i += 1) fx.frame();
  expect(fx.fire()).toBeGreaterThan(2);
  expect(fx.smoke()).toBeGreaterThan(0);
  fx.bus.current.events.push(
    { v: CONTRACT_VERSION, kind: "shot", tick: 1, playerId: PLAYER_ID, x: 0, z: 0, toX: 9, toZ: 0 },
    { v: CONTRACT_VERSION, kind: "hit", tick: 1, playerId: PLAYER_ID, targetId: "bot-1", weapon: "gun", damage: 1, x: 9, z: 0 });
  const before = fx.fire();
  fx.frame();
  expect(fx.fire()).toBeGreaterThan(before + 8);
});

it("a blast close to the camera loses its glare and one far away keeps it", () => {
  const far = upClose("fire", false, 2, 2.1, 60);
  expect(far).toEqual({ size: 2, dim: 1, thin: 1, big: 0 });
  const near = upClose("fire", false, 2, 2.1, 6);
  // No brighter than plain orange, and it covers the fire behind it instead of adding to it.
  expect(near.dim * 2.1).toBeCloseTo(1, 5);
  expect(near.big).toBe(1);
  expect(near.thin).toBeLessThan(1);
  // The first flash is a light: from any distance it spans no more than a fixed part of the view.
  for (const away of [2, 6, 12]) expect(upClose("fire", true, 9.75, 3.2, away).size / away).toBeLessThanOrEqual(0.22);
  // What reaches the screen follows the rule: the same fire, near and far.
  const strength = (eye: number) => {
    const layer = createParticles(1, "fire");
    layer.spawn({ life: 1, x: 0, y: 1, z: 0, size: 2, r: 2.1, g: 1, b: 0.2 });
    layer.update(0.3, { x: 0, y: 1, z: eye });
    const tint = (layer.mesh.geometry as InstancedBufferGeometry).getAttribute("tint");
    layer.dispose();
    return tint.getX(0);
  };
  expect(strength(100)).toBeCloseTo(2.1, 5);
  expect(strength(6)).toBeCloseTo(1, 5);
});

it("a player who asked for less motion gets no flash and no camera jolt, and still sees the wreck", () => {
  const wreck = () => {
    made.particles.length = 0;
    made.marks.length = 0;
    const fx = effects();
    const before = { ...stage.camera.position };
    fx.bus.current.events.push({ v: CONTRACT_VERSION, kind: "wrecked", tick: 1, playerId: PLAYER_ID, byId: null, x: fx.me.x, z: fx.me.z });
    fx.frame();
    const seen = { fire: fx.fire(), marks: fx.marks(), jolted: stage.camera.position.x !== before.x };
    cleanup();
    return seen;
  };
  const usual = wreck();
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("prefers-reduced-motion") }));
  try {
    const calm = wreck();
    expect(usual.jolted).toBe(true);
    expect(calm).toEqual({ fire: usual.fire - 1, marks: 1, jolted: false });
  } finally { vi.unstubAllGlobals(); }
});

it("no rival wears the player's paint, whatever car the player picks", () => {
  const colors = { switchback: "#e88b43", rivet: "#9dad88", voltage: "#b2cfde" };
  for (const playerVehicle of ["switchback", "rivet", "voltage"] as const) {
    for (const seed of [1, 7, 23]) {
      const fleet = createCityMatch(city, { seed, playerVehicle }).snapshot().vehicles.map((car) => ({ id: car.playerId, kind: car.kind, bot: car.bot }));
      const paints = fleetPaint(fleet, colors);
      expect(paints[PLAYER_ID]).toBe(colors[playerVehicle]);
      expect(fleet.filter((entry) => entry.bot && paints[entry.id] === paints[PLAYER_ID])).toEqual([]);
    }
  }
});

it("a car between the camera and the player turns see-through, and a car beside or ahead does not", () => {
  const camera = { x: 0, z: -9 };
  const me = { x: 0, z: 0 };
  expect(hidesPlayer(camera, me, { x: 0.5, z: -5 })).toBe(true);
  expect(hidesPlayer(camera, me, { x: 0, z: -10 })).toBe(true);
  expect(hidesPlayer(camera, me, { x: 3.2, z: -4 })).toBe(false);
  expect(hidesPlayer(camera, me, { x: 2, z: 0 })).toBe(false);
  expect(hidesPlayer(camera, me, { x: 0, z: 6 })).toBe(false);
  expect(hidesPlayer(camera, me, { x: 0, z: -15 })).toBe(false);
});

it("leaves open up between the camera and the car, and the shader three ships still has the places we add to", () => {
  const { material, reach } = createLeaves();
  const { vertexShader, fragmentShader } = ShaderLib.lambert;
  const shader = { uniforms: {} as Record<string, { value: unknown }>, vertexShader, fragmentShader };
  material.onBeforeCompile(shader as never, null as never);
  // The same object: the scene writes the car's distance into it every frame.
  expect(shader.uniforms.reach).toBe(reach);
  expect(shader.fragmentShader).toContain("uniform float reach;");
  const rule = /smoothstep\(reach \* ([\d.]+), reach \* ([\d.]+), vViewPosition\.z\) <= dots\) discard;/.exec(shader.fragmentShader);
  expect(rule).not.toBeNull();
  // Gone up to half way to the car, whole again before a tree that stands beside it.
  expect(Number(rule![1])).toBeGreaterThan(0.3);
  expect(Number(rule![2])).toBeLessThan(1);
  expect(shader.fragmentShader.indexOf("discard;")).toBeGreaterThan(shader.fragmentShader.indexOf("void main()"));
  material.dispose();
});
