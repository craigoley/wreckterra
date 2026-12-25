// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, MeshLambertMaterial, MeshStandardMaterial, Object3D, PerspectiveCamera, ShaderLib, Vector3, type BufferGeometry, type InstancedBufferGeometry } from "three";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCarGeometry, createCarModel, createWheelGeometry, WHEEL_SPOTS } from "../../src/game/carModel";
import { cameraReach, chaseShot } from "../../src/game/ChaseCamera";
import { buildCityGeometry, faceBar, fleetPaint, openUp } from "../../src/game/CityScene";
import { CombatEffects } from "../../src/game/CombatEffects";
import { createParticles, upClose } from "../../src/game/particles";
import { cloudInTheWay, hidesPlayer } from "../../src/game/sightline";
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

it("a car is drawn in three pieces: the body, the lamps and all four wheels", () => {
  for (const [kind, rammer] of [["switchback", false], ["rivet", true], ["voltage", false]] as const) {
    const model = createCarModel({ kind, color: "#e88b43", trim: "#35b6ff", rammer }, new MeshBasicMaterial(), new MeshBasicMaterial());
    const pieces: Mesh[] = [];
    model.car.traverse((part) => { if (part instanceof Mesh) pieces.push(part); });
    expect(pieces).toHaveLength(3);
    const wheels = pieces.find((part) => part instanceof InstancedMesh) as InstancedMesh;
    expect(wheels.count).toBe(4);
    const wheel = (i: number) => { const m = new Matrix4(); wheels.getMatrixAt(i, m); return m; };
    const forward = (i: number) => new Vector3(1, 0, 0).transformDirection(wheel(i));
    model.setWheels(1.3, 0.4, false);
    WHEEL_SPOTS.forEach(([x, z], i) => {
      const at = new Vector3().setFromMatrixPosition(wheel(i));
      expect([at.x, at.z]).toEqual([Math.fround(x), Math.fround(z)]);
      // The axle stays level while the wheel rolls. Only the front pair steers.
      expect(forward(i).y).toBeCloseTo(0, 5);
      expect(forward(i).z).toBeCloseTo(i < 2 ? -Math.sin(0.4) : 0, 5);
    });
    model.setWheels(1.3, 0.4, true);
    expect([0, 1, 2, 3].map((i) => Math.abs(wheel(i).determinant()) > 0.5)).toEqual([true, false, true, true]);
    model.dispose();
  }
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

it.each(["midtown", "chicago-loop", "sf-downtown", "shibuya"])("every crosswalk stripe faces up and lies wholly on the asphalt of one street: %s", (id) => {
  const town = parseCity(JSON.parse(readFileSync(`public/maps/${id}/city.json`, "utf8")));
  const { crossings } = buildCityGeometry(town);
  const position = crossings!.getAttribute("position");
  const normal = crossings!.getAttribute("normal");
  expect(position.count).toBeGreaterThan(200);
  // The street as it is drawn: one rectangle for each straight piece of road.
  const pieces = town.roads.flatMap((road) => road.points.slice(1).map((b, i) => {
    const a = road.points[i]!;
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return { a, length, ux: (b[0] - a[0]) / length, uz: (b[1] - a[1]) / length, half: road.width / 2 };
  }));
  const on = (piece: (typeof pieces)[number], x: number, z: number) => {
    const along = (x - piece.a[0]) * piece.ux + (z - piece.a[1]) * piece.uz;
    const across = Math.abs((x - piece.a[0]) * piece.uz - (z - piece.a[1]) * piece.ux);
    return along > -0.01 && along < piece.length + 0.01 && across < piece.half;
  };
  const off: number[] = [];
  for (let i = 0; i < position.count; i += 4) {
    const corners = [0, 1, 2, 3].map((k) => [position.getX(i + k), position.getZ(i + k)] as const);
    if (normal.getY(i) !== 1 || !pieces.some((piece) => corners.every(([x, z]) => on(piece, x, z)))) off.push(i / 4);
  }
  expect(off).toEqual([]);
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
  // One drawn frame, `ticks` of the simulation after the last. A fast screen also draws frames with no new tick.
  const frame = (ticks = 1) => { live.current.tick += ticks; stage.frame({}, 1 / 60); };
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
  fx.frame(0);
  expect([fx.smoke(), fx.fire(), fx.marks()]).toEqual([0, 0, 0]);
});

it.each([60, 120, 144])("a slide leaves rubber on the road and straight driving does not, on a screen of %i Hz", (rate) => {
  const fx = effects();
  let shown = 0;
  const drive = (sideways: number, frames: number) => {
    for (let i = 0; i < frames; i += 1) {
      fx.me.x += (Math.sin(fx.me.heading) + Math.cos(fx.me.heading) * sideways) * 0.3;
      fx.me.z += (Math.cos(fx.me.heading) - Math.sin(fx.me.heading) * sideways) * 0.3;
      fx.frame();
      // The frames a fast screen draws before the next tick show the same cars again.
      for (shown += rate / 60 - 1; shown >= 1; shown -= 1) fx.frame(0);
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
  // Fired into a wall right ahead, a missile is gone in the tick it was launched, and no hit names it.
  fx.bus.current.events.push({ v: CONTRACT_VERSION, kind: "missile-launched", tick: 1, playerId: PLAYER_ID, targetId: null });
  fx.frame();
  expect(fx.marks()).toBe(2);
  // One that flies on bursts only where it ends.
  fx.bus.current.events.push({ v: CONTRACT_VERSION, kind: "missile-launched", tick: 1, playerId: PLAYER_ID, targetId: null });
  fx.live.current.missiles = [{ id: 2, ownerId: PLAYER_ID, x: fx.me.x + 2, z: fx.me.z, heading: 0, targetId: null }];
  fx.frame();
  expect(fx.marks()).toBe(2);
  fx.live.current.missiles = [];
  fx.live.current.tick = -1; fx.frame(0);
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

it("a player who asked for less motion gets no flash and no camera jolt, and still sees the shot and the wreck", () => {
  // A car that is wrecked by gunfire: the simulation sends the shot, the hit and the wreck together.
  const wreck = () => {
    made.particles.length = 0;
    made.marks.length = 0;
    const fx = effects();
    const before = { ...stage.camera.position };
    const at = { v: CONTRACT_VERSION, tick: 1, x: fx.me.x, z: fx.me.z } as const;
    fx.bus.current.events.push({ ...at, kind: "shot", playerId: "bot-1", toX: at.x + 9, toZ: at.z });
    fx.frame();
    const shot = fx.fire();
    fx.bus.current.events.push({ ...at, kind: "wrecked", playerId: PLAYER_ID, byId: "bot-1" });
    fx.frame();
    const seen = { shot, fire: fx.fire(), marks: fx.marks(), jolted: stage.camera.position.x !== before.x };
    cleanup();
    return seen;
  };
  const usual = wreck();
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("prefers-reduced-motion") }));
  try {
    const calm = wreck();
    expect(usual.jolted).toBe(true);
    // Without the flash at the gun, and then without the flash of the blast as well.
    expect(calm).toEqual({ shot: usual.shot - 1, fire: usual.fire - 2, marks: 1, jolted: false });
    expect(calm.shot).toBeGreaterThan(0);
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

it("a wreck that lies on the player's car turns see-through, and one that touches it side by side does not", () => {
  const camera = { x: 0, z: -9 };
  const me = { x: 0, z: 0 };
  for (const [x, z] of [[0.9, -1.2], [0, -0.3], [-1.6, -1]] as const) expect(hidesPlayer(camera, me, { x, z }, true)).toBe(true);
  for (const [x, z] of [[2.3, -0.4], [2.3, 0.4], [0, 4]] as const) expect(hidesPlayer(camera, me, { x, z }, true)).toBe(false);
  // Nose to nose too, with its fire. A rival that still drives stays whole there: the player is fighting it.
  for (const [x, z] of [[0.2, 2.36], [1.5, 1.8]] as const) {
    expect(hidesPlayer(camera, me, { x, z }, true)).toBe(true);
    expect(cloudInTheWay(camera, me, { x, z, size: 1 })).toBe(1);
    expect(hidesPlayer(camera, me, { x, z })).toBe(false);
  }
});

it("leaves open up between the camera and the car, and so do trunks and lamp posts, and the shaders three ships still have the places we add to", () => {
  const reach = { value: 9 };
  for (const [material, { vertexShader, fragmentShader }] of [[new MeshLambertMaterial(), ShaderLib.lambert], [new MeshStandardMaterial(), ShaderLib.standard]] as const) {
    const shader = { uniforms: {} as Record<string, { value: unknown }>, vertexShader, fragmentShader };
    openUp(material, reach).onBeforeCompile(shader as never, null as never);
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
  }
});

it("fire and smoke in front of the player's car or right on it thin out, and a fire beside or past it does not", () => {
  const camera = { x: 0, z: -9 };
  const me = { x: 0, z: 0 };
  const cloud = (x: number, z: number) => cloudInTheWay(camera, me, { x, z, size: 1 });
  expect(cloud(0.5, -5)).toBe(1);
  for (const [x, z] of [[5, -4], [3.5, 0], [0, 3.5], [0, 6], [0, -12]] as const) expect(cloud(x, z)).toBe(0);
  // The flames of a wreck that lies against the car stand over it.
  for (const [x, z] of [[0, 0], [1, -1], [-1, 0.3]] as const) expect(cloud(x, z)).toBe(1);
  // Smoke from the player's own car is news on the car, and in the way once the car has driven ahead of it.
  expect(cloudInTheWay(camera, me, { x: 0, z: 1.4, size: 1 }, true)).toBe(0);
  expect(cloudInTheWay(camera, me, { x: 0, z: -3, size: 1 }, true)).toBe(1);
  // A blast close behind the car hides it just as well.
  expect(cloud(0.5, -2)).toBe(1);
  // It gives way step by step at the edge, never all at once.
  const edge = [3, 2.7, 2.4, 2.1, 1.8].map((x) => cloud(x, -5));
  expect(edge).toEqual([...edge].sort((a, b) => a - b));
  for (let i = 1; i < edge.length; i += 1) expect(edge[i]! - edge[i - 1]!).toBeLessThan(0.4);
  // What reaches the screen follows the rule, for fire and for smoke.
  for (const kind of ["fire", "smoke"] as const) {
    const opacity = (z: number) => {
      const layer = createParticles(1, kind);
      layer.spawn({ life: 1, x: 0, y: 1, z, size: 0.4 });
      layer.update(0.3, { x: 0, y: 5, z: -30 }, me);
      const shown = (layer.mesh.geometry as InstancedBufferGeometry).getAttribute("tint").getW(0);
      layer.dispose();
      return shown;
    };
    expect(opacity(-10)).toBeLessThan(opacity(5) * 0.1);
  }
});

it("a wreck that lies on the player's car burns see-through and throws small debris there, and a hit on that car still flashes", () => {
  const home = { ...stage.camera.position };
  const debris = vi.spyOn(InstancedMesh.prototype, "setMatrixAt");
  // The fire of the first moment, how large the torn metal is, and the smoke a fifth of a second later.
  const blast = (off: number, event: (at: { x: number; z: number }) => object) => {
    made.particles.length = 0;
    const fx = effects();
    Object.assign(stage.camera.position, { x: fx.me.x - Math.sin(fx.me.heading) * 10, y: 5, z: fx.me.z - Math.cos(fx.me.heading) * 10 });
    fx.bus.current.events.push({ v: CONTRACT_VERSION, tick: 1, ...event({ x: fx.me.x + Math.cos(fx.me.heading) * off, z: fx.me.z - Math.sin(fx.me.heading) * off }) } as SimEvent);
    fx.frame();
    const [smoke, fire] = made.particles as ReturnType<typeof createParticles>[];
    const shown = ({ mesh }: ReturnType<typeof createParticles>) => {
      const tint = mesh.geometry.getAttribute("tint");
      return Array.from({ length: drawn(mesh) }, (_, i) => tint.getW(i)).reduce((sum, opacity) => sum + opacity, 0);
    };
    // The flash and its glow are the only fire that is smooth and does not fly.
    const { tint, look, along } = fire!.mesh.geometry.attributes as Record<string, { getX(i: number): number; getY(i: number): number; getW(i: number): number }>;
    const flash = Array.from({ length: drawn(fire!.mesh) }, (_, i) => (look!.getY(i) === 1 && along!.getX(i) === 0 ? tint!.getW(i) : 0)).reduce((sum, opacity) => sum + opacity, 0);
    debris.mockClear();
    fx.frame();
    const metal = Math.max(...debris.mock.calls.map(([, matrix]) => new Vector3().setFromMatrixScale(matrix).x));
    for (let i = 0; i < 10; i += 1) fx.frame();
    const cover = shown(smoke!);
    cleanup();
    return { flash, metal, cover };
  };
  try {
    const wreck = (at: object) => ({ kind: "wrecked", playerId: "bot-1", byId: PLAYER_ID, ...at });
    const [onCar, away] = [blast(0.6, wreck), blast(12, wreck)];
    expect(onCar.cover).toBeLessThan(away.cover * 0.35);
    expect(onCar.metal).toBeLessThan(away.metal * 0.3);
    // The driver must see that they were struck: the flash is whole, and what follows gives way.
    const hit = (targetId: string) => (at: object) => ({ kind: "hit", weapon: "missile", playerId: "bot-1", targetId, damage: 20, ...at });
    const [mine, theirs] = [blast(0, hit(PLAYER_ID)), blast(0, hit("bot-1"))];
    expect(mine.flash).toBeGreaterThan(theirs.flash * 5);
  } finally { Object.assign(stage.camera.position, home); }
});

it("a rival's health bar never takes more than a fifth of the view", () => {
  let shown = 0;
  for (const aspect of [390 / 844, 844 / 390, 16 / 9]) {
    for (const speed of [0, 30]) {
      const shot = chaseShot({ x: 0, z: 0, heading: 0, speed }, 0, 30, cameraReach(aspect));
      const camera = new PerspectiveCamera(shot.fov, aspect, 0.5, 1100);
      camera.position.set(...shot.position);
      camera.lookAt(...shot.look);
      camera.rotateZ(0.09);
      camera.updateMatrixWorld();
      const forward = camera.getWorldDirection(new Vector3());
      // Every spot a rival can take around the player's car, also right beside the camera.
      for (let x = -16; x <= 16; x += 0.5) {
        for (let z = -20; z <= 40; z += 0.5) {
          const bar = new Object3D();
          bar.position.set(x, 3.9, z);
          if (!faceBar(bar, new Vector3(x, 0, z), camera)) continue;
          bar.updateMatrixWorld();
          // A hard hit pushes the camera after the bars are sized, so the ends are measured from there.
          const jolted = camera.clone();
          jolted.position.addScaledVector(forward, 0.45);
          jolted.updateMatrixWorld();
          const [left, right] = [-1.25, 1.25].map((end) => new Vector3(end, 0, 0).applyMatrix4(bar.matrixWorld).project(jolted));
          shown += 1;
          expect(Math.abs(right!.x - left!.x) / 2, `a rival at ${x}, ${z}`).toBeLessThanOrEqual(0.2);
        }
      }
      // Far away it keeps its real size.
      const far = new Object3D();
      expect(faceBar(far, new Vector3(0, 0, 200), camera)).toBe(true);
      expect(far.scale.x).toBe(1);
    }
  }
  expect(shown).toBeGreaterThan(1000);
});
