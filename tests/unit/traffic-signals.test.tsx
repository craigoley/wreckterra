import { readFileSync } from "node:fs";
import { createRoot, extend } from "@react-three/fiber";
import { act, render } from "@testing-library/react";
import type { ReactNode } from "react";
import * as THREE from "three";
import { expect, it, vi } from "vitest";
import { CityScene } from "../../src/game/CityScene";
import { CITY_LOOKS, cityLook } from "../../src/game/cityLook";
import { signalLit } from "../../src/game/trafficSignals";
import { closestOnSegment, compileCity, serializeCity, type OsmNode, type OsmSnapshot, type OsmWay } from "../../src/maps/city-compiler";
import { parseCity } from "../../src/maps/midtown";
import { buildTileCity } from "../../src/maps/build-tile-city";
import { createCityMatch } from "../../src/sim/combat";

const stage = vi.hoisted(() => ({ street: null as ReactNode }));
vi.mock(import("@react-three/fiber"), async (original) => {
  const { Children, isValidElement } = await import("react");
  return {
    ...await original(),
    Canvas: ({ children }: { children?: ReactNode }) => {
      // Mount the city layer into a real Fiber scene below, with no WebGL context in jsdom.
      stage.street = Children.toArray(children).find((child) => isValidElement<{ city?: unknown }>(child) && child.props.city);
      return <canvas />;
    },
  };
});

const readMap = (city: string, file: string) => JSON.parse(readFileSync(`public/maps/${city}/${file}`, "utf8"));
const midtown = readMap("midtown", "city.json");
const metresPerDegree = Math.PI * 6371008.8 / 180;
const node = (id: number, x: number, z: number): OsmNode => ({ type: "node", id, lat: -z / metresPerDegree, lon: x / metresPerDegree });
const road: OsmWay = { type: "way", id: 10, nodes: [1, 2, 3], tags: { highway: "residential", lanes: "2" } };
const crosswalk = (crossing: string, nodes = [4, 2, 5], highway = "footway"): OsmWay => ({
  type: "way", id: 11, nodes, tags: { highway, crossing },
});

function crossingSnapshot(...ways: OsmWay[]): OsmSnapshot {
  return {
    wreckterra: { ...midtown.source, origin: { lat: 0, lon: 0 } },
    elements: [
      node(1, 0, -60), node(2, 0, 0), node(3, 0, 60),
      node(4, -3.5, 0), node(5, 4.5, 0), node(6, 5, 15), node(7, 8, 15), road, ...ways,
    ],
  };
}

it("WRECK-T71: a crossing the map marks as signalled gets one traffic light at its kerb facing the traffic", () => {
  const crossing = crosswalk("traffic_signals");
  const duplicate = { ...crossing, id: 12, nodes: [...crossing.nodes].reverse() };
  const snapshot = crossingSnapshot(duplicate, crossing);
  const city = compileCity(snapshot);
  expect(city.signals).toHaveLength(1);
  const [signal] = city.signals!;
  expect(Math.hypot(signal!.x - (-3.5), signal!.z)).toBeLessThan(1);
  expect(-signal!.x).toBeGreaterThanOrEqual(city.roads[0]!.width / 2 + 0.6);
  expect(signal!.heading).toBe(0);
  expect(signal!.reach).toBeGreaterThanOrEqual(1.5);
  expect(signal!.reach).toBeLessThanOrEqual(6);
  expect(compileCity(crossingSnapshot(crosswalk("traffic_signals", [4, 5], "path"))).signals).toEqual(city.signals);
  expect(serializeCity(compileCity({ ...snapshot, elements: [...snapshot.elements].reverse() }))).toBe(serializeCity(city));
  for (const other of [crosswalk("marked"), crosswalk("uncontrolled"), crosswalk("traffic_signals", [6, 7])]) {
    expect(compileCity(crossingSnapshot(other)).signals).toEqual([]);
  }
});

it("WRECK-T71: the pinned cities carry their real signalled crossings and live places carry none", () => {
  for (const id of ["midtown", "chicago-loop", "sf-downtown", "shibuya"]) {
    const city = parseCity(readMap(id, "city.json"));
    const elements = readMap(id, "source.osm.json").elements as (OsmNode | OsmWay)[];
    const crossings = elements.filter((e) => e.type === "way" && e.tags?.crossing === "traffic_signals");
    expect(city.signals!.length, id).toBeGreaterThan(0);
    expect(city.signals!.length, id).toBeLessThanOrEqual(crossings.length);
    for (const { x, z } of city.signals!) {
      expect(city.roads.some((street) => street.points.slice(1).some((end, i) => {
        const [roadX, roadZ] = closestOnSegment([x, z], street.points[i]!, end);
        return Math.hypot(x - roadX, z - roadZ) <= 15;
      })), id).toBe(true);
    }
  }

  // The transportation layer fixture used by tile-city.test.ts, a road through the picked point.
  const { lat, lon } = midtown.origin;
  const live = buildTileCity({
    tileVersion: "20261124_000000_pt",
    retrievedAt: "2026-11-24T00:00:00.000Z",
    tileUrl: "https://tiles.openfreemap.org/planet/20261124_000000_pt/{z}/{x}/{y}.pbf",
    features: [{ layer: "transportation", geometry: "LineString", parts: [[[lon - 0.002, lat], [lon + 0.002, lat]]], properties: { class: "tertiary" } }],
  }, midtown.origin);
  expect(live.ok && live.city.signals).toEqual([]);
  const { signals: _signals, ...olderCity } = midtown;
  expect(parseCity(olderCity).signals).toEqual([]);
  for (const signals of [null, [null], [{ x: 0, z: 0, heading: NaN, reach: 3 }]]) {
    expect(() => parseCity({ ...olderCity, signals })).toThrow(/signal 0 is malformed/);
  }
});

function litCentre(geometry: THREE.BufferGeometry, hex: string): THREE.Vector3 {
  const { position, color } = geometry.attributes;
  const rgb = new THREE.Color(hex);
  const centre = new THREE.Vector3();
  let count = 0;
  for (let i = 0; i < position!.count; i += 1) {
    if (Math.abs(color!.getX(i) - rgb.r) > 0.004 || Math.abs(color!.getY(i) - rgb.g) > 0.004 || Math.abs(color!.getZ(i) - rgb.b) > 0.004) continue;
    centre.add(new THREE.Vector3().fromBufferAttribute(position!, i));
    count += 1;
  }
  expect(count).toBeGreaterThan(0);
  return centre.divideScalar(count);
}

it("WRECK-T71: the city scene hangs Shibuya's lights sideways and the other cities' upright", async () => {
  const shibuya = parseCity(readMap("shibuya", "city.json"));
  const chicago = parseCity(readMap("chicago-loop", "city.json"));
  expect(cityLook(shibuya.origin).signal).toBe("horizontal");
  expect(CITY_LOOKS.filter((look) => look.signal === "vertical").map((look) => look.name))
    .toEqual(["Midtown Manhattan, New York", "The Loop, Chicago", "Downtown San Francisco"]);
  expect(signalLit(0)).toBe("green");
  expect(signalLit(Math.PI / 2)).toBe("red");

  const { BoxGeometry, CylinderGeometry, Group, InstancedMesh, Mesh, MeshStandardMaterial, PlaneGeometry } = THREE;
  extend({ BoxGeometry, CylinderGeometry, Group, InstancedMesh, Mesh, MeshStandardMaterial, PlaneGeometry });
  const gradient = () => ({ addColorStop: () => {} });
  const context = new Proxy({}, { get: (_, name) => {
    if (name === "createLinearGradient" || name === "createRadialGradient") return gradient;
    return () => {};
  } });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as CanvasRenderingContext2D);
  const scene = new THREE.Scene();
  const root = createRoot(document.createElement("canvas"));
  await root.configure({
    gl: { render: () => {}, setSize: () => {}, setPixelRatio: () => {} } as unknown as THREE.WebGLRenderer,
    dpr: 1, frameloop: "never", scene,
  });
  const props = { match: createCityMatch(compileCity(crossingSnapshot()), { seed: 71, bots: 0 }), bus: { current: { events: [] } }, colors: {}, maxSpeed: 40 };
  const view = render(<CityScene key="shibuya" city={shibuya} {...props} />);
  const instances = () => {
    const meshes: THREE.InstancedMesh[] = [];
    scene.traverse((mesh) => { if (mesh instanceof THREE.InstancedMesh) meshes.push(mesh); });
    return meshes;
  };
  try {
    for (const [city, style] of [[shibuya, "horizontal"], [chicago, "vertical"]] as const) {
      view.rerender(<CityScene key={style === "horizontal" ? "shibuya" : "chicago"} city={city} {...props} />);
      await act(async () => { root.render(stage.street); });
      const meshes = instances();
      // Four batches for existing trees and lamps, plus the post and two signal head batches.
      expect(meshes).toHaveLength(7);
      const [posts, red, green] = meshes.slice(-3) as [THREE.InstancedMesh, THREE.InstancedMesh, THREE.InstancedMesh];
      expect(posts.count).toBe(city.signals!.length);
      expect(red.count + green.count).toBe(city.signals!.length);
      expect(red.material).toBe(green.material);
      expect(red.material).toMatchObject({ vertexColors: true, toneMapped: false });
      expect(posts.material).toBe(meshes[2]!.material);
      const housing = new THREE.Box3().setFromBufferAttribute(red.geometry.getAttribute("position") as THREE.BufferAttribute);
      const size = housing.getSize(new THREE.Vector3());
      const redLens = litCentre(red.geometry, "#ff3b2f");
      const greenLens = litCentre(green.geometry, style === "horizontal" ? "#19d3b0" : "#2fe08a");
      if (style === "horizontal") {
        expect(size.x).toBeGreaterThan(size.y);
        expect(redLens.x).toBeGreaterThan(greenLens.x);
      } else {
        expect(size.y).toBeGreaterThan(size.x);
        expect(redLens.y).toBeGreaterThan(greenLens.y);
      }
      const signal = city.signals![0]!;
      const postMatrix = new THREE.Matrix4();
      posts.getMatrixAt(0, postMatrix);
      const tip = new THREE.Vector3(1, 0, 0).applyMatrix4(postMatrix);
      expect(tip.x).toBeCloseTo(signal.x + Math.cos(signal.heading) * signal.reach, 3);
      expect(tip.z).toBeCloseTo(signal.z - Math.sin(signal.heading) * signal.reach, 3);
      const headMatrix = new THREE.Matrix4();
      (signalLit(signal.heading) === "red" ? red : green).getMatrixAt(0, headMatrix);
      const headPosition = new THREE.Vector3().setFromMatrixPosition(headMatrix);
      const face = new THREE.Vector3(0, 0, 1).transformDirection(headMatrix);
      expect(headPosition.x).toBeCloseTo(tip.x, 3);
      expect(headPosition.z).toBeCloseTo(tip.z, 3);
      expect(headPosition.y).toBeCloseTo(5, 0);
      expect(face.x).toBeCloseTo(-Math.sin(signal.heading));
      expect(face.z).toBeCloseTo(-Math.cos(signal.heading));
    }

    const material = instances().at(-1)!.material as THREE.Material;
    const dispose = vi.spyOn(material, "dispose");
    view.rerender(<CityScene key="chicago" city={{ ...chicago, signals: [] }} {...props} />);
    await act(async () => { root.render(stage.street); });
    expect(instances()).toHaveLength(4);
    expect(dispose).not.toHaveBeenCalled();
  } finally {
    await act(async () => { root.unmount(); });
    view.unmount();
    vi.restoreAllMocks();
  }
});
