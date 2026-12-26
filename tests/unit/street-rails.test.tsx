import { readFileSync } from "node:fs";
import { createRoot, extend } from "@react-three/fiber";
import { act, render } from "@testing-library/react";
import type { ReactNode } from "react";
import * as THREE from "three";
import { expect, it, vi } from "vitest";
import { CityScene, ROAD_Y } from "../../src/game/CityScene";
import { createStreetRailGeometry } from "../../src/game/streetRails";
import { compileCity, serializeCity, type CityData, type OsmNode, type OsmSnapshot, type OsmWay } from "../../src/maps/city-compiler";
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
const line: OsmWay = { type: "way", id: 20, nodes: [1, 2, 3], tags: { railway: "tram", cable_tram: "cable", gauge: "1067" } };
const nodes = [node(1, 0, -60), node(2, 0, -15), node(3, 0, 60), node(4, -20, 0), node(5, 20, 0)];
const fixture: OsmSnapshot = {
  wreckterra: { ...loadMap("midtown").source, origin: { lat: 0, lon: 0 } },
  elements: [
    ...nodes,
    { type: "way", id: 10, nodes: [1, 3], tags: { highway: "residential", lanes: "2" } },
    { type: "way", id: 11, nodes: [4, 5], tags: { highway: "residential", lanes: "2" } },
  ],
};
const withTram = (tags: Record<string, string>, id = 20) => compileCity(fixture, { railways: [...nodes, { ...line, id, tags }] });

it("WRECK-T73: a tram line in the street becomes rails flush with the road", () => {
  const city = compileCity(fixture, { railways: [...nodes, line] });
  expect(city.streetRails).toEqual([{ id: 20, points: [[0, -60], [0, -15], [0, 60]], gauge: 1.067, cable: true }]);
  expect(city.railways).toEqual([]);
  expect(withTram({ railway: "tram", cable_tram: "cable" }).streetRails).toMatchObject([{ gauge: 1.435, cable: true }]);
  expect(withTram({ railway: "tram", gauge: "1067" }).streetRails).toMatchObject([{ gauge: 1.067, cable: false }]);
  expect(withTram({ railway: "tram", gauge: "wide" }).streetRails).toMatchObject([{ gauge: 1.435 }]);
  for (const tags of [
    { ...line.tags, bridge: "yes" }, { ...line.tags, tunnel: "yes" }, { ...line.tags, layer: "-1" },
    { ...line.tags, railway: "subway" }, { ...line.tags, railway: "platform" }, { ...line.tags, railway: "abandoned" },
  ]) expect(withTram(tags), JSON.stringify(tags)).not.toHaveProperty("streetRails");
  expect(withTram({ ...line.tags!, layer: "0" }).streetRails).toHaveLength(1);
  // An elevated subway way is still one Railway and no street rail.
  const elevated = withTram({ railway: "subway", bridge: "viaduct", layer: "2" }, 12);
  expect(elevated.railways).toHaveLength(1);
  expect(elevated).not.toHaveProperty("streetRails");
  // Street rails come in way-id order whatever the order of the elements.
  const both = compileCity(fixture, { railways: [...nodes, { ...line, id: 30 }, line] });
  expect(both.streetRails!.map(({ id }) => id)).toEqual([20, 30]);
  expect(() => compileCity(fixture, { railways: [...nodes.slice(0, 2), line] })).toThrow(/tram way/);
  expect(compileCity(fixture, { railways: [...nodes.slice(0, 2), line], invalid: "skip" }).rejected).toHaveLength(1);
  expect(compileCity(fixture)).not.toHaveProperty("streetRails");
  expect(compileCity(fixture, { railways: [] })).not.toHaveProperty("streetRails");
  expect(compileCity(fixture, { railways: [...nodes] })).not.toHaveProperty("streetRails");
  expect(serializeCity(compileCity(fixture, { railways: [line, ...nodes].reverse() }))).toBe(serializeCity(city));
  expect(parseCity(city).streetRails).toEqual(city.streetRails);
  expect(parseCity(compileCity(fixture)).streetRails).toEqual([]);
  const [rail] = city.streetRails!;
  for (const bad of [
    { ...rail!, points: [[NaN, 0], [1, 1]] }, { ...rail!, points: [[0, 0]] }, { ...rail!, gauge: 0 }, { ...rail!, gauge: NaN }, { ...rail!, cable: "yes" },
  ]) expect(() => parseCity({ ...city, streetRails: [bad as never] })).toThrow(/street rail 0 is malformed/);
  for (const id of ["midtown", "chicago-loop", "shibuya"]) expect(loadMap(id).streetRails, id).toEqual([]);
  expect(readMap("midtown", "city.json")).not.toContain("streetRails");
});

it("WRECK-T73: street rails are one flat geometry on the road, with a slot between the rails of a cable line", () => {
  expect(createStreetRailGeometry([])).toBeNull();
  const geometry = createStreetRailGeometry([
    { id: 1, points: [[0, 0], [0, 10]], gauge: 1.067, cable: true },
    { id: 2, points: [[5, 0], [5, 10]], gauge: 1.435, cable: false },
  ])!;
  // Three strips on the cable line and two on the plain one, four corners each.
  expect(geometry.getAttribute("position").count).toBe(5 * 4);
  geometry.computeBoundingBox();
  expect(geometry.boundingBox!.min.y).toBeGreaterThan(ROAD_Y);
  expect(geometry.boundingBox!.max.y).toBeLessThan(ROAD_Y + 0.05);
  const normals = geometry.getAttribute("normal");
  for (let i = 0; i < normals.count; i += 1) expect(normals.getY(i)).toBe(1);
  const colours = geometry.getAttribute("color");
  expect(colours.count).toBe(20);
  // The cable slot is the darkest strip and lies on the line, between the rails.
  const xs = new Set<number>();
  for (let i = 0; i < 12; i += 1) xs.add(Math.round(geometry.getAttribute("position").getX(i) * 1000) / 1000);
  expect([...xs].some((x) => Math.abs(x - 0.5335) < 0.05)).toBe(true);
  expect([...xs].some((x) => Math.abs(x + 0.5335) < 0.05)).toBe(true);
  expect([...xs].some((x) => Math.abs(x - 0.02) < 1e-6)).toBe(true);
});

async function drawnRails(city: CityData, then?: (rails: THREE.Mesh[], redraw: (next: CityData) => Promise<THREE.Mesh[]>) => Promise<void>) {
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
  const found = () => {
    const meshes: THREE.Mesh[] = [];
    scene.traverse((mesh) => { if (mesh instanceof Mesh && mesh.name === "street-rails") meshes.push(mesh); });
    return meshes;
  };
  const redraw = async (next: CityData) => {
    view.rerender(<CityScene city={next} {...props} />);
    await act(async () => { root.render(stage.cityLayers); });
    return found();
  };
  try {
    await act(async () => { root.render(stage.cityLayers); });
    await then?.(found(), redraw);
  } finally {
    await act(async () => { root.unmount(); });
    view.unmount();
    canvasContext.mockRestore();
  }
}

it("WRECK-T73: the city scene draws a city's street rails in one draw call on the road", async () => {
  const city = compileCity(fixture, { railways: [...nodes, line, { ...line, id: 21, nodes: [4, 5] }] });
  expect(city.streetRails).toHaveLength(2);
  await drawnRails(city, async (rails, redraw) => {
    expect(rails).toHaveLength(1);
    const [mesh] = rails;
    expect(mesh!.geometry.groups).toHaveLength(0);
    expect(mesh!.material).toMatchObject({ vertexColors: true, polygonOffset: true });
    mesh!.geometry.computeBoundingBox();
    expect(mesh!.geometry.boundingBox!.min.y).toBeGreaterThanOrEqual(ROAD_Y);
    expect(mesh!.geometry.boundingBox!.max.y).toBeLessThanOrEqual(ROAD_Y + 0.05);
    // A World Drive handoff to a square with the same rails builds no new material.
    const material = mesh!.material;
    const next = await redraw({ ...city, streetRails: city.streetRails!.slice(0, 1) });
    expect(next).toHaveLength(1);
    expect(next[0]!.material).toBe(material);
    expect(await redraw(loadMap("midtown"))).toEqual([]);
  });
  await drawnRails(loadMap("midtown"), async (rails) => { expect(rails).toEqual([]); });
  await drawnRails(loadMap("chicago-loop"), async (rails) => { expect(rails).toEqual([]); });
});
