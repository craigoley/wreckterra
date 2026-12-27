import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRoot, extend } from "@react-three/fiber";
import { act, render } from "@testing-library/react";
import type { ReactNode } from "react";
import * as THREE from "three";
import { expect, it, vi } from "vitest";
import { asphaltOf, buildCityGeometry, CityScene, ROAD_Y } from "../../src/game/CityScene";
import { createStreetRailGeometry, STREET_RAIL_Y } from "../../src/game/streetRails";
import { closestOnSegment, compileCity, serializeCity, type CityData, type OsmNode, type OsmSnapshot, type OsmWay, type Vec2 } from "../../src/maps/city-compiler";
import { parseCity } from "../../src/maps/midtown";
import { createCityMatch } from "../../src/sim/combat";

const stage = vi.hoisted(() => ({ cityLayers: [] as ReactNode[] }));
vi.mock(import("@react-three/fiber"), async (original) => {
  const { Children, isValidElement } = await import("react");
  return {
    ...await original(),
    Canvas: ({ children }: { children?: ReactNode }) => {
      stage.cityLayers = Children.toArray(children).filter((child) => isValidElement<{ city?: unknown }>(child) && child.props.city);
      return <canvas />;
    },
  };
});

const readMap = (id: string, filename: string) => readFileSync(`public/maps/${id}/${filename}`, "utf8");
const loadMap = (id: string) => parseCity(JSON.parse(readMap(id, "city.json")));
const metresPerDegree = Math.PI * 6371008.8 / 180;
const node = (id: number, x: number, z: number): OsmNode => ({ type: "node", id, lat: -z / metresPerDegree, lon: x / metresPerDegree });
const nodes = [node(1, 0, -60), node(2, 0, -15), node(3, 0, 60)];
const fixture: OsmSnapshot = {
  wreckterra: { ...loadMap("midtown").source, origin: { lat: 0, lon: 0 } },
  elements: [...nodes, { type: "way", id: 10, nodes: [1, 3], tags: { highway: "residential", lanes: "2" } }],
};
const tram: OsmWay = { type: "way", id: 20, nodes: [1, 2, 3], tags: { railway: "tram", cable_tram: "cable", gauge: "1067" } };
const streetRailsOf = (way: OsmWay) => compileCity(fixture, { railways: [...nodes, way] }).streetRails;

it("WRECK-T73: a tram line in the street becomes rails flush with the road", () => {
  const city = compileCity(fixture, { railways: [...nodes, tram] });
  expect(city.streetRails).toEqual([{ id: 20, points: [[0, -60], [0, -15], [0, 60]], gauge: 1.067, cable: true }]);
  expect(streetRailsOf({ ...tram, tags: { railway: "tram", cable_tram: "cable" } })?.[0]).toMatchObject({ gauge: 1.435, cable: true });
  expect(streetRailsOf({ ...tram, tags: { railway: "tram", cable_tram: "cable", gauge: "wide" } })?.[0]).toMatchObject({ gauge: 1.435 });
  expect(streetRailsOf({ ...tram, tags: { railway: "tram", gauge: "1435" } })?.[0]).toMatchObject({ gauge: 1.435, cable: false });
  for (const tags of [
    { ...tram.tags, bridge: "yes" }, { ...tram.tags, tunnel: "yes" }, { ...tram.tags, layer: "-1" },
    { ...tram.tags, railway: "subway" }, { ...tram.tags, railway: "platform" }, { ...tram.tags, railway: "abandoned" },
  ]) expect(streetRailsOf({ ...tram, tags }), JSON.stringify(tags)).toBeUndefined();
  expect(streetRailsOf({ ...tram, tags: { ...tram.tags, layer: "0" } })).toHaveLength(1);
  const viaduct = compileCity(fixture, { railways: [...nodes, { ...tram, tags: { railway: "subway", bridge: "viaduct", layer: "2" } }] });
  expect(viaduct.railways).toHaveLength(1);
  expect(viaduct).not.toHaveProperty("streetRails");
  expect(compileCity(fixture)).not.toHaveProperty("streetRails");
  expect(compileCity(fixture, { railways: [] })).not.toHaveProperty("streetRails");
  expect(serializeCity(compileCity(fixture, { railways: [tram, ...nodes].reverse() }))).toBe(serializeCity(city));
  expect(() => compileCity(fixture, { railways: [nodes[0]!, tram] })).toThrow(/way 20/);
  expect(compileCity(fixture, { railways: [nodes[0]!, tram], invalid: "skip" }).rejected).toHaveLength(1);

  const parsed = parseCity(JSON.parse(serializeCity(city)));
  expect(parsed.streetRails).toEqual(city.streetRails);
  expect(parseCity(JSON.parse(serializeCity(compileCity(fixture)))).streetRails).toEqual([]);
  const rail = city.streetRails![0]!;
  expect(() => parseCity({ ...city, streetRails: [{ ...rail, points: [[NaN, 0], [1, 1]] }] })).toThrow(/street rail 0 is malformed/);
  expect(() => parseCity({ ...city, streetRails: [{ ...rail, points: [[0, 0]] }] })).toThrow(/street rail 0 is malformed/);
  expect(() => parseCity({ ...city, streetRails: [{ ...rail, gauge: 0 }] })).toThrow(/street rail 0 is malformed/);
  expect(() => parseCity({ ...city, streetRails: [rail, { ...rail, cable: "yes" }] })).toThrow(/street rail 1 is malformed/);
  for (const id of ["midtown", "chicago-loop", "shibuya"]) expect(loadMap(id).streetRails, id).toEqual([]);
});

it("lays two steel strips and a cable slot in one flat geometry lying on the road", () => {
  expect(createStreetRailGeometry([])).toBeNull();
  expect(STREET_RAIL_Y).toBeCloseTo(ROAD_Y + 0.012);
  const rail = { id: 1, points: [[0, 0], [0, 10]] as [number, number][], gauge: 1, cable: true };
  const cable = createStreetRailGeometry([rail])!;
  const plain = createStreetRailGeometry([{ ...rail, cable: false }])!;
  expect(cable.getAttribute("position").count).toBe(12);
  expect(plain.getAttribute("position").count).toBe(8);
  for (const geometry of [cable, plain]) {
    geometry.computeBoundingBox();
    expect(geometry.boundingBox!.min.y).toBeGreaterThanOrEqual(ROAD_Y);
    expect(geometry.boundingBox!.max.y).toBeLessThanOrEqual(ROAD_Y + 0.05);
    expect(geometry.boundingBox!.min.x).toBeCloseTo(-0.545);
    expect(geometry.boundingBox!.max.x).toBeCloseTo(0.545);
    const normals = geometry.getAttribute("normal");
    for (let i = 0; i < normals.count; i += 1) expect(normals.getY(i)).toBe(1);
    // Every triangle faces up.
    const position = geometry.getAttribute("position");
    const index = geometry.getIndex()!;
    for (let t = 0; t < index.count; t += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => new THREE.Vector3().fromBufferAttribute(position, index.getX(t + k)));
      expect(new THREE.Vector3().subVectors(b!, a!).cross(new THREE.Vector3().subVectors(c!, a!)).y).toBeGreaterThan(0);
    }
  }
});

/** The last snapshot of a short seeded match in this city. */
function replay(city: CityData) {
  const match = createCityMatch(city, { seed: 73 });
  for (let frame = 0; frame < 120; frame += 1) match.advance(1 / 60);
  return match.snapshot();
}

it("WRECK-T73: Downtown San Francisco carries its real cable-car tracks along Powell Street", () => {
  // Exercise the compile producer too: street rails are data in the city, but the CLI's
  // established summary reports only elevated railways and must not grow a new count.
  const compile = spawnSync(process.execPath, ["scripts/acquire-city.mjs", "sf-downtown", "--compile-only"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 60_000,
  });
  expect(compile.status, compile.stderr).toBe(0);
  expect(compile.stdout).toMatch(/^compiled .* buildings, .* roads, .* spawns(?:, .* elevated railways)?; rejected .*$/m);
  expect(compile.stdout).not.toContain("street rails");

  const { elements, wreckterra } = JSON.parse(readMap("sf-downtown", "railways.osm.json")) as OsmSnapshot;
  expect(wreckterra.kind).toBe("openstreetmap");
  expect(createHash("sha256").update(JSON.stringify(elements)).digest("hex")).toBe(wreckterra.sha256);
  expect(readMap("sf-downtown", "NOTICE.txt")).toContain(wreckterra.sha256);

  const city = loadMap("sf-downtown");
  const cable = city.streetRails!.filter((rail) => rail.cable);
  expect(cable.length).toBeGreaterThanOrEqual(2);
  const powell = city.roads.filter(({ name }) => name === "Powell Street");
  expect(powell.length).toBeGreaterThan(0);
  // One stretch of rail runs along the street: both its ends within 8 m of one stretch of road, and within 20 degrees of it.
  const alongPowell = cable.filter(({ points }) => points.slice(1).some((b, i) => {
    const a = points[i]!;
    return powell.some(({ points: street }) => street.slice(1).some((end, j) => {
      const start = street[j]!;
      const near = [a, b].every(([x, z]) => {
        const [sx, sz] = closestOnSegment([x, z], start, end);
        return Math.hypot(x - sx, z - sz) <= 8;
      });
      const dot = (b[0] - a[0]) * (end[0] - start[0]) + (b[1] - a[1]) * (end[1] - start[1]);
      const lengths = Math.hypot(b[0] - a[0], b[1] - a[1]) * Math.hypot(end[0] - start[0], end[1] - start[1]);
      return near && lengths > 0 && Math.abs(dot) >= Math.cos(20 * Math.PI / 180) * lengths;
    }));
  }));
  expect(alongPowell.length).toBeGreaterThan(0);
  for (const id of ["midtown", "chicago-loop", "shibuya"]) expect(loadMap(id).streetRails, id).toEqual([]);

  const { streetRails: _streetRails, ...without } = city;
  expect(replay(city)).toEqual(replay(without));
});

it("the seeded match is the same with and without street rails", () => {
  const city = compileCity(fixture, { railways: [...nodes, tram] });
  const { streetRails: _streetRails, ...without } = city;
  expect(replay(parseCity(JSON.parse(serializeCity(city))))).toEqual(replay(parseCity(JSON.parse(serializeCity(without as CityData)))));
});

/** Points of the rails, a quarter of a metre apart along both edges and the middle of each strip, with no drawn road or junction under them. */
function offTheAsphalt(rails: THREE.BufferGeometry, city: CityData): string[] {
  const drawn = buildCityGeometry(city);
  const triangles = asphaltOf(drawn).flatMap((geometry) => {
    const [position, index] = [geometry.getAttribute("position"), geometry.getIndex()!];
    return Array.from({ length: index.count / 3 }, (_, i) => [0, 1, 2].map((k): Vec2 => [position.getX(index.getX(3 * i + k)), position.getZ(index.getX(3 * i + k))]));
  });
  drawn.dispose();
  // Two millimetres of play: the corners of both meshes are 32-bit floats, up to a few hundred metres out.
  const holds = ([x, z]: Vec2, triangle: Vec2[]) => {
    const sides = triangle.map((a, i) => { const b = triangle[(i + 1) % 3]!; return ((b[0] - a[0]) * (z - a[1]) - (b[1] - a[1]) * (x - a[0])) / Math.hypot(b[0] - a[0], b[1] - a[1]); });
    return sides.every((side) => side >= -0.002) || sides.every((side) => side <= 0.002);
  };
  const position = rails.getAttribute("position");
  const off: string[] = [];
  for (let i = 0; i < position.count; i += 4) {
    // A strip's corners: near start, near end, far end, far start.
    const [a, b, c, d] = [0, 1, 2, 3].map((k): Vec2 => [position.getX(i + k), position.getZ(i + k)]) as [Vec2, Vec2, Vec2, Vec2];
    const near = triangles.filter((t) => ([0, 1] as const).every((axis) =>
      Math.min(...t.map((p) => p[axis])) <= Math.max(a[axis], b[axis], c[axis], d[axis]) + 0.01 && Math.max(...t.map((p) => p[axis])) >= Math.min(a[axis], b[axis], c[axis], d[axis]) - 0.01));
    const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.25));
    const mix = (p: Vec2, q: Vec2, t: number): Vec2 => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
    for (let step = 0; step <= steps; step += 1) for (const t of [0, 0.5, 1]) {
      const point = mix(mix(a, b, step / steps), mix(d, c, step / steps), t);
      if (!near.some((triangle) => holds(point, triangle))) off.push(point.map((v) => v.toFixed(2)).join(", "));
    }
  }
  return off;
}

/** Draw the city, then a new square of it, then two cities that have no street rails. */
async function checkStreetRailScene(city: CityData) {
  const { BoxGeometry, CylinderGeometry, Group, InstancedMesh, Mesh, MeshStandardMaterial, PlaneGeometry } = THREE;
  extend({ BoxGeometry, CylinderGeometry, Group, InstancedMesh, Mesh, MeshStandardMaterial, PlaneGeometry });
  const gradient = () => ({ addColorStop: () => {} });
  const context = new Proxy({}, { get: (_, name) => name === "createLinearGradient" || name === "createRadialGradient" ? gradient : () => {} });
  const canvasContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as CanvasRenderingContext2D);
  const scene = new THREE.Scene();
  const root = createRoot(document.createElement("canvas"));
  await root.configure({
    gl: { render: () => {}, setSize: () => {}, setPixelRatio: () => {} } as unknown as THREE.WebGLRenderer,
    dpr: 1, frameloop: "never", scene,
  });
  const props = { match: createCityMatch(loadMap("midtown"), { seed: 73, bots: 0 }), bus: { current: { events: [] } }, colors: {}, maxSpeed: 40 };
  const view = render(<CityScene city={city} {...props} />);
  const railMeshes = () => {
    const meshes: THREE.Mesh[] = [];
    scene.traverse((mesh) => { if (mesh instanceof Mesh && mesh.name === "street-rails") meshes.push(mesh); });
    return meshes;
  };
  try {
    await act(async () => { root.render(stage.cityLayers); });
    const [mesh, ...others] = railMeshes();
    expect(others).toEqual([]);
    expect(mesh).toBeDefined();
    expect(mesh!.material).toMatchObject({ vertexColors: true, polygonOffset: true });
    const position = mesh!.geometry.getAttribute("position");
    expect(position.count).toBeGreaterThan(0);
    for (let i = 0; i < position.count; i += 1) {
      expect(position.getY(i)).toBeGreaterThanOrEqual(ROAD_Y);
      expect(position.getY(i)).toBeLessThanOrEqual(ROAD_Y + 0.05);
    }
    expect(offTheAsphalt(mesh!.geometry, city)).toEqual([]);
    const material = mesh!.material;

    // A new square keeps the one material.
    view.rerender(<CityScene city={{ ...city, streetRails: [...city.streetRails!] }} {...props} />);
    await act(async () => { root.render(stage.cityLayers); });
    expect(railMeshes()[0]!.material).toBe(material);

    for (const id of ["midtown", "chicago-loop"]) {
      view.rerender(<CityScene city={loadMap(id)} {...props} />);
      await act(async () => { root.render(stage.cityLayers); });
      expect(railMeshes(), id).toEqual([]);
    }
  } finally {
    await act(async () => { root.unmount(); });
    view.unmount();
    canvasContext.mockRestore();
  }
}

it("WRECK-T73: the city scene draws San Francisco's street rails in one draw call on the road", async () => {
  await checkStreetRailScene(loadMap("sf-downtown"));
});

it("draws street rails from the compiler as one mesh and none for a city without", async () => {
  await checkStreetRailScene(compileCity(fixture, { railways: [...nodes, tram] }));
});

it("keeps a long rail a few triangles and still cuts it where the road stops", () => {
  const town = loadMap("midtown");
  const road = (id: number, points: Vec2[]) => ({ ...town.roads[0]!, id, points, nodeIds: [2 * id, 2 * id + 1], width: 6.8 });
  const city = { ...town, buildings: [], sidewalks: [], roads: [road(1, [[0, -10], [0, 40]]), road(2, [[0, 60], [0, 110]])] };
  const drawn = buildCityGeometry(city);
  const geometry = createStreetRailGeometry([{ id: 1, points: [[0, 0], [0, 100]], gauge: 1.067, cable: true }], asphaltOf(drawn))!;
  const position = geometry.getAttribute("position");
  // Two rails and the slot on each side of the gap, not one set for every metre.
  expect(position.count).toBe(2 * 3 * 4);
  // The asphalt has square ends, so the steel stops at the road's last point.
  const ends = [...new Set(Array.from({ length: position.count }, (_, i) => Number(position.getZ(i).toFixed(2))))].sort((a, b) => a - b);
  expect(ends).toEqual([0, 40, 60, 100]);
  geometry.dispose();
  drawn.dispose();
});

it("draws San Francisco's rails without a set of triangles for every metre of track", () => {
  const city = loadMap("sf-downtown");
  const drawn = buildCityGeometry(city);
  const trimmed = createStreetRailGeometry(city.streetRails!, asphaltOf(drawn))!;
  const whole = createStreetRailGeometry(city.streetRails!)!;
  expect(trimmed.getAttribute("position").count).toBeLessThanOrEqual(whole.getAttribute("position").count);
  for (const geometry of [trimmed, whole, drawn]) geometry.dispose();
});
