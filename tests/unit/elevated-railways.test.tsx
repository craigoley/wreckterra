import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRoot, extend } from "@react-three/fiber";
import { act, render } from "@testing-library/react";
import type { ReactNode } from "react";
import * as THREE from "three";
import { expect, it, vi } from "vitest";
import { cameraReach, chaseShot } from "../../src/game/ChaseCamera";
import { CityScene } from "../../src/game/CityScene";
import { closestOnSegment, compileCity, DECK_CLEARANCE_M, serializeCity, type CityData, type OsmNode, type OsmSnapshot, type OsmWay } from "../../src/maps/city-compiler";
import { parseCity } from "../../src/maps/midtown";
import { loadPinnedCity, PINNED_CITIES } from "../../src/maps/pinned-cities";
import { limitToPlaySquare } from "../../src/maps/tile-city";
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
const track: OsmWay = { type: "way", id: 12, nodes: [1, 2, 3], tags: { railway: "subway", bridge: "viaduct", layer: "2" } };
const nodes = [node(1, 0, -60), node(2, 0, -15), node(3, 0, 60), node(4, -20, 0), node(5, 20, 0)];
const fixture: OsmSnapshot = {
  wreckterra: { ...loadMap("midtown").source, origin: { lat: 0, lon: 0 } },
  elements: [
    ...nodes,
    { type: "way", id: 10, nodes: [1, 3], tags: { highway: "residential", lanes: "2" } },
    { type: "way", id: 11, nodes: [4, 5], tags: { highway: "residential", lanes: "2" } },
  ],
};

it("WRECK-T72: an elevated railway on the map becomes a deck on columns at the kerbs", () => {
  const city = compileCity(fixture, { railways: [...nodes, track] });
  expect(city.railways).toHaveLength(1);
  const rail = city.railways![0]!;
  expect(rail).toMatchObject({ id: 12, clearance: DECK_CLEARANCE_M, width: 3.4, points: [[0, -60], [0, -15], [0, 60]] });
  expect(rail.columns).toHaveLength(14);
  expect(rail.columns.some(([x]) => x < 0)).toBe(true);
  expect(rail.columns.some(([x]) => x > 0)).toBe(true);
  for (const [x, z] of rail.columns) {
    expect(Math.abs(x)).toBeCloseTo(city.roads[0]!.width / 2 + 0.4);
    expect(Math.abs(z)).toBeGreaterThanOrEqual(city.roads[1]!.width / 2);
  }
  expect(serializeCity(compileCity(fixture, { railways: [track, ...nodes].reverse() }))).toBe(serializeCity(city));
  expect(compileCity(fixture)).not.toHaveProperty("railways");
  expect(compileCity(fixture, { railways: [] }).railways).toEqual([]);
  for (const tags of [
    { ...track.tags, tunnel: "yes" }, { ...track.tags, layer: "-1" }, { railway: "subway" },
    { ...track.tags, railway: "platform" }, { ...track.tags, railway: "abandoned" },
  ]) expect(compileCity(fixture, { railways: [...nodes, { ...track, tags }] }).railways).toEqual([]);
  expect(compileCity(fixture, { railways: [...nodes, { ...track, tags: { railway: "rail", layer: "1" } }] }).railways).toHaveLength(1);
  expect(compileCity(fixture, { railways: [...nodes, { ...track, id: 13 }, track] }).railways?.[1]?.columns).toEqual([]);
  expect(parseCity(city).railways).toEqual(city.railways);
  expect(() => parseCity({ ...city, railways: [{ ...rail, points: [[NaN, 0], [1, 1]] }] })).toThrow(/railway 0 is malformed/);
  expect(loadMap("midtown").railways).toEqual([]);
  expect(loadMap("sf-downtown").railways).toEqual([]);
});

it("WRECK-T72: The Loop and Shibuya carry their real elevated railways", async () => {
  for (const id of ["chicago-loop", "sf-downtown", "shibuya"]) {
    const snapshot = JSON.parse(readMap(id, "source.osm.json")) as OsmSnapshot;
    const { heights } = JSON.parse(readMap(id, "heights.json"));
    const options = { invalid: "skip" as const, heights };
    const committed = readMap(id, "city.json");
    const notice = readMap(id, "NOTICE.txt");
    expect(snapshot.wreckterra.kind, id).toBe("openstreetmap");
    expect(createHash("sha256").update(JSON.stringify(snapshot.elements)).digest("hex"), id).toBe(snapshot.wreckterra.sha256);
    expect(notice).toContain(snapshot.wreckterra.sha256);
    const base = serializeCity(limitToPlaySquare(compileCity(snapshot, options)));

    const { elements, wreckterra } = JSON.parse(readMap(id, "railways.osm.json")) as OsmSnapshot;
    expect(wreckterra.kind).toBe("openstreetmap");
    expect(wreckterra.bbox).toEqual(snapshot.wreckterra.bbox);
    expect(wreckterra.origin).toEqual(snapshot.wreckterra.origin);
    expect(createHash("sha256").update(JSON.stringify(elements)).digest("hex")).toBe(wreckterra.sha256);
    expect(notice).toContain(wreckterra.sha256);
    const { railways: _railways, streetRails: _streetRails, ...baseCity } = JSON.parse(committed) as CityData;
    expect(serializeCity(limitToPlaySquare(compileCity(snapshot, { ...options, railways: elements }))), id).toBe(committed);
    expect(serializeCity(baseCity), id).toBe(base);
    // San Francisco's railways run in the street (WRECK-T73), so it has no elevated one to load.
    if (id === "sf-downtown") continue;
    const entry = PINNED_CITIES.find((city) => city.id === id)!;
    const loaded = await loadPinnedCity(entry, async (request) => {
      const path = String(request).replace(/^\//, "public/");
      return new Response(readFileSync(path, "utf8"));
    });
    const renderedIds = new Set(loaded.railways!.map(({ id: wayId }) => wayId));
    expect(renderedIds.size).toBeGreaterThan(0);
    if (id === "shibuya") {
      const names = (elements as Array<OsmNode | OsmWay>)
        .filter((element): element is OsmWay => element.type === "way" && renderedIds.has(element.id))
        .map(({ tags }) => tags?.["name:en"]);
      expect(names).toEqual(expect.arrayContaining(["Tokyo Metro Ginza Line", "Yamanote Line"]));
    }
  }
  const chicago = loadMap("chicago-loop");
  const wabash = chicago.roads.filter(({ name }) => name?.endsWith("Wabash Avenue"));
  expect(chicago.railways!.some(({ points }) => points.slice(1).some((b, i) => {
    const a = points[i]!;
    return wabash.some(({ points: street }) => street.slice(1).some((end, j) => {
      const start = street[j]!;
      const near = [a, b].every(([x, z]) => {
        const [sx, sz] = closestOnSegment([x, z], start, end);
        return Math.hypot(x - sx, z - sz) <= 15;
      });
      const dot = (b[0] - a[0]) * (end[0] - start[0]) + (b[1] - a[1]) * (end[1] - start[1]);
      return near && Math.abs(dot) > 0.9 * Math.hypot(b[0] - a[0], b[1] - a[1]) * Math.hypot(end[0] - start[0], end[1] - start[1]);
    }));
  }))).toBe(true);
  const { railways: _railways, ...withoutRailways } = chicago;
  function replay(city: CityData) {
    const match = createCityMatch(city, { seed: 72 });
    for (let frame = 0; frame < 240; frame += 1) match.advance(1 / 60);
    return match.snapshot();
  }
  expect(replay(chicago)).toEqual(replay(withoutRailways));
});

async function checkRailwayScene(city: CityData) {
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
  const props = { match: createCityMatch(loadMap("midtown"), { seed: 72, bots: 0 }), bus: { current: { events: [] } }, colors: {}, maxSpeed: 40 };
  const view = render(<CityScene city={city} {...props} />);
  const railwayMeshes = () => {
    const meshes: THREE.Mesh[] = [];
    scene.traverse((mesh) => { if (mesh instanceof Mesh && mesh.name.startsWith("railway-")) meshes.push(mesh); });
    return meshes;
  };
  try {
    await act(async () => { root.render(stage.cityLayers); });
    const meshes = railwayMeshes();
    expect(meshes).toHaveLength(2);
    const [deck, columns] = meshes;
    expect(deck).not.toBeInstanceOf(InstancedMesh);
    expect(deck!.geometry.groups).toHaveLength(0);
    expect(columns).toBeInstanceOf(InstancedMesh);
    expect((columns as THREE.InstancedMesh).count).toBe(city.railways!.reduce((sum, rail) => sum + rail.columns.length, 0));
    expect(deck!.material).toBe(columns!.material);
    expect(deck!.material).toMatchObject({ vertexColors: true });
    deck!.geometry.computeBoundingBox();
    expect(deck!.geometry.boundingBox!.min.y).toBeGreaterThanOrEqual(DECK_CLEARANCE_M);
    // The camera stands higher on an upright screen: the real shot, at top speed, on every shape down to a sliver.
    for (const aspect of [16 / 9, 1, 390 / 844, 9 / 21, 0.001]) {
      const { position } = chaseShot({ x: 0, z: 0, heading: 0, speed: 40 }, 0, 40, cameraReach(aspect));
      expect(deck!.geometry.boundingBox!.min.y, `aspect ${aspect}`).toBeGreaterThan(position[1] + 0.25);
    }

    view.rerender(<CityScene city={loadMap("midtown")} {...props} />);
    await act(async () => { root.render(stage.cityLayers); });
    expect(railwayMeshes()).toEqual([]);
  } finally {
    await act(async () => { root.unmount(); });
    view.unmount();
    canvasContext.mockRestore();
  }
}

it("WRECK-T72: the city scene draws The Loop's elevated railway in two draw calls above the camera", async () => {
  await checkRailwayScene(loadMap("chicago-loop"));
});

it("draws an elevated railway from the compiler and removes it on a handoff", async () => {
  await checkRailwayScene(compileCity(fixture, { railways: [...nodes, track] }));
});
