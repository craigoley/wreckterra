import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRoot, extend } from "@react-three/fiber";
import { act, render } from "@testing-library/react";
import type { ReactNode } from "react";
import * as THREE from "three";
import { expect, it, vi } from "vitest";
import { CityScene, ROAD_Y } from "../../src/game/CityScene";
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
      const point: [number, number] = [position.getX(i), position.getZ(i)];
      const supported = city.roads.some((road) => road.points.slice(1).some((end, j) => {
        const distance = Math.hypot(...point.map((value, axis) => value - closestOnSegment(point, road.points[j]!, end)[axis]!));
        return distance <= road.width / 2 + 0.01;
      }));
      expect(supported, `rail vertex ${i} has no road beneath it`).toBe(true);
    }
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
  const road = (id: number, points: Vec2[]) => ({ ...loadMap("midtown").roads[0]!, id, points, width: 6.8 });
  const rail = { id: 1, points: [[0, 0], [0, 100]] as Vec2[], gauge: 1.067, cable: true };
  const roads = [road(1, [[0, -10], [0, 40]]), road(2, [[0, 60], [0, 110]])];
  const geometry = createStreetRailGeometry([rail], roads)!;
  const position = geometry.getAttribute("position");
  // Two rails and the slot on each side of the gap, not one set for every metre.
  expect(position.count).toBe(2 * 3 * 4);
  const ends = [...new Set(Array.from({ length: position.count }, (_, i) => Math.round(position.getZ(i))))].sort((a, b) => a - b);
  expect(ends[0]).toBe(0);
  expect(ends[3]).toBe(100);
  // A road's round end reaches a little past its last point, never more than half its width.
  expect(ends[1]).toBeGreaterThanOrEqual(40);
  expect(ends[1]).toBeLessThanOrEqual(43);
  expect(ends[2]).toBeGreaterThanOrEqual(57);
  expect(ends[2]).toBeLessThanOrEqual(60);
  geometry.dispose();
});

it("draws San Francisco's rails without a set of triangles for every metre of track", () => {
  const { streetRails, roads } = loadMap("sf-downtown");
  const trimmed = createStreetRailGeometry(streetRails!, roads)!;
  const whole = createStreetRailGeometry(streetRails!)!;
  expect(trimmed.getAttribute("position").count).toBeLessThanOrEqual(whole.getAttribute("position").count);
  trimmed.dispose();
  whole.dispose();
});
