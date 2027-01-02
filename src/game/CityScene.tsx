import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { BackSide, BufferGeometry, CanvasTexture, Color, DirectionalLight, Float32BufferAttribute, Group, IcosahedronGeometry, InstancedMesh, Mesh, MeshBasicMaterial, MeshLambertMaterial, MeshStandardMaterial, Object3D, PMREMGenerator, RepeatWrapping, Scene, SphereGeometry, SRGBColorSpace, Vector3, type Material, type PerspectiveCamera, type Texture } from "three";
import type { CityData, Road, TrafficSignal, Vec2 } from "../maps/city-compiler";
import type { StreetThing } from "../maps/scenery";
import { CITY_PAD_RADIUS, MAX_BOTS, MINE_MAX_LIVE, MINE_TRIGGER_RADIUS, RAMP_AIR_TICKS } from "../sim/combat";
import type { CombatAuthority, CombatSnapshot, Ramp, VehicleKind } from "../sim/contracts";
import type { EventBus } from "../sim/world";
import { CombatEffects, wantsCalm } from "./CombatEffects";
import { createCarModel, WHEEL_RADIUS } from "./carModel";
import { fleetLooks } from "./fight";
import { addBuilding, createBuildingBuilders } from "./buildingMesh";
import { regionStyle } from "./buildingStyle";
import { addScenery } from "./sceneryMesh";
import { angleDelta, ChaseCamera, type CameraRebase, type ChaseTarget, type FrameShift } from "./ChaseCamera";
import { cityLook, paintLook, type CityLook } from "./cityLook";
import { createCityMaterials, createSkyGeometry, ROAD_TILE_M, type CityMaterials } from "./cityMaterials";
import { MeshBuilder, type V2, type V3 } from "./meshBuilder";
import type { Crash } from "./crashes";
import { barScale, hidesPlayer } from "./sightline";
import { FRAME_WINDOW, nextQuality, QUALITY_LEVELS, renderPixelRatio, sustainedFrameTime, type QualityLevel } from "./quality";
import { createRailwayColumnGeometry, createRailwayDeckGeometry } from "./railways";
import { createSignalHeadGeometry, createSignalPostGeometry, signalLit, SIGNAL_POST_HEIGHT, type SignalStyle } from "./trafficSignals";
import { createStreetRailGeometry } from "./streetRails";
import { createStreetThings } from "./streetThings";
import type { Held } from "./TouchControls";

const clamp = (value: number, most: number): number => Math.max(-most, Math.min(most, value));

export interface RoadGroup { lanes: number; oneway: boolean; geometry: BufferGeometry }
export interface CityGeometry {
  upper: (BufferGeometry | null)[];
  ground: (BufferGeometry | null)[];
  roof: (BufferGeometry | null)[];
  roads: RoadGroup[];
  junctions: BufferGeometry | null;
  /** Crosswalk stripes where streets meet. */
  crossings: BufferGeometry | null;
  sidewalks: BufferGeometry | null;
  parks: BufferGeometry | null;
  water: BufferGeometry | null;
  /** Bridge decks over the water, under the streets. */
  decks: BufferGeometry | null;
  /** Sand, car parks and pitches, and the foam where the water meets a beach. */
  flats: BufferGeometry | null;
  foam: BufferGeometry | null;
  spray: BufferGeometry | null;
  dispose(): void;
}

export const ROAD_Y = 0.02;
const CURB_M = 0.16;
/** A mine lies this far above the road: clear of the top of a sidewalk slab, so a curbside mine is never hidden under one. */
export const MINE_DISC_Y = CURB_M + 0.05;

function addRoad(road: Road, builder: MeshBuilder): void {
  let along = 0;
  for (let i = 0; i + 1 < road.points.length; i += 1) {
    const a = road.points[i]!;
    const c = road.points[i + 1]!;
    const dx = c[0] - a[0];
    const dz = c[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 1e-6) continue;
    const nx = (dz / len) * (road.width / 2);
    const nz = (-dx / len) * (road.width / 2);
    const v0 = along / ROAD_TILE_M;
    const v1 = (along + len) / ROAD_TILE_M;
    builder.quad([[a[0] + nx, ROAD_Y, a[1] + nz], [c[0] + nx, ROAD_Y, c[1] + nz], [c[0] - nx, ROAD_Y, c[1] - nz], [a[0] - nx, ROAD_Y, a[1] - nz]], [[0, v0], [0, v1], [1, v1], [1, v0]], [0, 1, 0]);
    along += len;
  }
}

/** Plain asphalt over each junction so crossing lane markings do not run through it. */
function addJunctions(roads: readonly Road[], builder: MeshBuilder): void {
  const atNode = new Map<number, Road[]>();
  for (const road of roads) for (const id of new Set(road.nodeIds)) atNode.set(id, [...(atNode.get(id) ?? []), road]);
  for (const [nodeId, here] of [...atNode.entries()].sort((a, b) => a[0] - b[0])) {
    if (here.length < 2) continue;
    const owner = [...here].sort((a, b) => b.rank - a.rank || a.id - b.id)[0]!;
    const index = owner.nodeIds.indexOf(nodeId);
    const p = owner.points[index]!;
    const q = index + 1 < owner.points.length ? owner.points[index + 1]! : owner.points[index - 1]!;
    const dx = index + 1 < owner.points.length ? q[0] - p[0] : p[0] - q[0];
    const dz = index + 1 < owner.points.length ? q[1] - p[1] : p[1] - q[1];
    const len = Math.hypot(dx, dz);
    if (len < 1e-6) continue;
    const ux = dx / len, uz = dz / len;
    const along = Math.max(...here.filter((r) => r !== owner).map((r) => r.width)) / 2;
    const across = owner.width / 2;
    const corner = (s: number, t: number): V3 => [p[0] + ux * s * along + uz * t * across, ROAD_Y, p[1] + uz * s * along - ux * t * across];
    builder.quad([corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)], [[0, 0], [0, 0], [0, 0], [0, 0]], [0, 1, 0]);
  }
}

const STRIPE_M = 0.55;
const CROSSING_M = 2.6;
/** How much further from the junction than usual a crosswalk may lie to stay on a straight piece of street. */
const CROSSING_SLACK_M = 4;

/** Crosswalk stripes over each arm of a junction, one step back from where the streets overlap. */
function addCrossings(roads: readonly Road[], builder: MeshBuilder): void {
  const atNode = new Map<number, Road[]>();
  for (const road of roads) for (const id of new Set(road.nodeIds)) atNode.set(id, [...(atNode.get(id) ?? []), road]);
  for (const road of roads) {
    if (road.width < 7) continue;
    road.nodeIds.forEach((id, i) => {
      const crossed = (atNode.get(id) ?? []).filter((other) => other !== road && other.name !== road.name && other.width >= 7);
      if (crossed.length === 0) return;
      const clear = Math.max(...crossed.map((other) => other.width)) / 2 + 1.2;
      for (const step of [-1, 1]) {
        // Walk out along the arm. The paint goes on the first straight piece that holds all of it, so it never runs
        // off the asphalt where the street bends.
        let arm = 0;
        let spot: { from: Vec2; ux: number; uz: number; start: number } | null = null;
        for (let j = i; road.points[j + step]; j += step) {
          const a = road.points[j]!;
          const q = road.points[j + step]!;
          const len = Math.hypot(q[0] - a[0], q[1] - a[1]);
          if (len < 1e-6) continue;
          const start = Math.max(0, clear - arm);
          if (!spot && arm + start <= clear + CROSSING_SLACK_M && start + CROSSING_M <= len) spot = { from: a, ux: (q[0] - a[0]) / len, uz: (q[1] - a[1]) / len, start };
          arm += len;
        }
        // A stub has no room for a crosswalk.
        if (!spot || arm < clear + CROSSING_M + 6) continue;
        const { from: a, ux, uz, start } = spot;
        const at = (along: number, across: number): V3 => [a[0] + ux * (start + along) + uz * across, ROAD_Y, a[1] + uz * (start + along) - ux * across];
        const stripes = Math.floor((road.width - 1) / (STRIPE_M * 2));
        for (let k = 0; k < stripes; k += 1) {
          const from = (k - (stripes - 1) / 2) * STRIPE_M * 2 - STRIPE_M / 2;
          builder.quad([at(0, from), at(CROSSING_M, from), at(CROSSING_M, from + STRIPE_M), at(0, from + STRIPE_M)], [[0, 0], [0, 0], [0, 0], [0, 0]], [0, 1, 0]);
        }
      }
    });
  }
}

function addSidewalk(a: Vec2, c: Vec2, width: number, builder: MeshBuilder): void {
  const dx = c[0] - a[0];
  const dz = c[1] - a[1];
  const len = Math.hypot(dx, dz);
  if (len < 1e-6) return;
  const ux = dx / len, uz = dz / len;
  const nx = uz * (width / 2), nz = -ux * (width / 2);
  const left: V3 = [uz, 0, -ux];
  const right: V3 = [-uz, 0, ux];
  const top = (x: number, z: number): V3 => [x, CURB_M, z];
  const u1 = len / width;
  builder.quad([top(a[0] + nx, a[1] + nz), top(c[0] + nx, c[1] + nz), top(c[0] - nx, c[1] - nz), top(a[0] - nx, a[1] - nz)], [[0, 0], [u1, 0], [u1, 1], [0, 1]], [0, 1, 0]);
  builder.quad([[a[0] + nx, 0, a[1] + nz], [c[0] + nx, 0, c[1] + nz], [c[0] + nx, CURB_M, c[1] + nz], [a[0] + nx, CURB_M, a[1] + nz]], [[0, 0], [u1, 0], [u1, 0.05], [0, 0.05]], left);
  builder.quad([[a[0] - nx, 0, a[1] - nz], [c[0] - nx, 0, c[1] - nz], [c[0] - nx, CURB_M, c[1] - nz], [a[0] - nx, CURB_M, a[1] - nz]], [[0, 0], [u1, 0], [u1, 0.05], [0, 0.05]], right);
}

/** Merge the whole city into a handful of geometries: one per material, not one per building. */
export function buildCityGeometry(city: CityData, look: CityLook = cityLook(city.origin)): CityGeometry {
  const buildings = createBuildingBuilders();
  const region = regionStyle(city.origin);
  for (const b of city.buildings) addBuilding(b, look, region, buildings);
  // Banks, bridges and statues join the roofs: plain painted faces, so they cost no draw call of their own.
  const parks = new MeshBuilder();
  const { water, flats, foam, decks, spray } = addScenery(city, buildings.roof[0]!, parks);
  const { upper, ground, roof } = buildings;
  const roadBuilders = new Map<string, { lanes: number; oneway: boolean; builder: MeshBuilder }>();
  for (const road of city.roads) {
    const lanes = Math.max(1, Math.min(8, Math.round(road.width / 3.4)));
    const key = `${lanes}-${road.oneway ? 1 : 0}`;
    let group = roadBuilders.get(key);
    if (!group) { group = { lanes, oneway: road.oneway, builder: new MeshBuilder() }; roadBuilders.set(key, group); }
    addRoad(road, group.builder);
  }
  const junctions = new MeshBuilder();
  addJunctions(city.roads, junctions);
  const crossings = new MeshBuilder();
  addCrossings(city.roads, crossings);
  const sidewalks = new MeshBuilder();
  for (const s of city.sidewalks) addSidewalk(s.a, s.b, s.width, sidewalks);
  for (const p of city.parks) parks.polygon(p.ring, 0.012, 8);
  const made = (b: MeshBuilder) => (b.empty ? null : b.toGeometry());
  const result: CityGeometry = {
    upper: upper.map(made),
    ground: ground.map(made),
    roof: roof.map(made),
    roads: [...roadBuilders.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, g]) => ({ lanes: g.lanes, oneway: g.oneway, geometry: g.builder.toGeometry() })),
    junctions: made(junctions),
    crossings: made(crossings),
    sidewalks: made(sidewalks),
    parks: made(parks),
    water: made(water),
    flats: made(flats),
    foam: made(foam),
    decks: made(decks),
    spray: made(spray),
    dispose() {
      for (const g of [...result.upper, ...result.ground, ...result.roof, ...result.roads.map((r) => r.geometry), result.junctions, result.crossings, result.sidewalks, result.parks, result.water, result.flats, result.foam, result.decks, result.spray]) g?.dispose();
    },
  };
  return result;
}

/** The drawn street surface: every road and the plain asphalt over the junctions. */
export const asphaltOf = ({ roads, junctions }: CityGeometry): BufferGeometry[] => [...roads.map((road) => road.geometry), ...(junctions ? [junctions] : [])];

/* ---------------------------------------------------------------- instanced props */

function Instanced<T>({ points, build, children, shadows = true, name }: {
  points: readonly T[];
  build: (i: number, p: T, dummy: Object3D, color: Color) => void;
  children: React.ReactNode;
  shadows?: boolean;
  name?: string;
}) {
  const mesh = useRef<InstancedMesh>(null);
  useLayoutEffect(() => {
    const m = mesh.current;
    if (!m) return;
    const dummy = new Object3D();
    const color = new Color();
    points.forEach((p, i) => {
      dummy.position.set(0, 0, 0); dummy.rotation.set(0, 0, 0); dummy.scale.set(1, 1, 1);
      build(i, p, dummy, color);
      dummy.updateMatrix();
      m.setMatrixAt(i, dummy.matrix);
      m.setColorAt(i, color);
    });
    m.instanceMatrix.needsUpdate = true;
    if (m.instanceColor) m.instanceColor.needsUpdate = true;
    m.computeBoundingSphere();
  }, [points, build]);
  if (points.length === 0) return null;
  return <instancedMesh name={name} ref={mesh} args={[undefined, undefined, points.length]} castShadow={shadows} receiveShadow={shadows}>{children}</instancedMesh>;
}

const treeSize = (i: number): number => 0.8 + ((i * 37) % 11) / 18;
/** A trunk reaches into the crown of its own tree, whatever that tree's size. */
const placeTrunk = (i: number, p: Vec2, d: Object3D, c: Color) => { const s = treeSize(i); d.position.set(p[0], 1.35 * s, p[1]); d.scale.set(s, (2.7 * s) / 2.2, s); c.set("#5b4632"); };
const placeCanopy = (i: number, p: Vec2, d: Object3D, c: Color) => {
  const s = treeSize(i);
  d.position.set(p[0], 3.6 * s + 0.6, p[1]);
  d.scale.set(s, s * 0.9, s);
  c.setHSL(0.25 + (((i * 53) % 17) / 17) * 0.08, 0.45, 0.28 + (((i * 29) % 7) / 7) * 0.1);
};
const placePole = (_: number, p: Vec2, d: Object3D, c: Color) => { d.position.set(p[0], 3.4, p[1]); c.set("#66707a"); };
const placeLamp = (_: number, p: Vec2, d: Object3D, c: Color) => { d.position.set(p[0], 6.9, p[1]); c.set("#ffe7a8"); };
const placeSignalPost = (_: number, signal: TrafficSignal, post: Object3D, color: Color) => {
  post.position.set(signal.x, 0, signal.z);
  post.rotation.y = signal.heading;
  post.scale.x = signal.reach;
  color.set("#66707a");
};

/**
 * Trees and lamp posts open up between the camera and the player's car, so none of them ever fills the screen or
 * hides the car. They thin out in a fine dot pattern, which needs no sorting and costs nothing extra on a phone.
 * `reach` is how far away the car is.
 */
export function openUp<M extends Material>(material: M, reach: { value: number }): M {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.reach = reach;
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nuniform float reach;")
      .replace("#include <clipping_planes_fragment>", `#include <clipping_planes_fragment>
  // Interleaved gradient noise: an even spread of dots.
  float dots = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  if (smoothstep(reach * 0.5, reach * 0.9, vViewPosition.z) <= dots) discard;`);
  };
  return material;
}

/** A tree top of three clumps in one geometry. */
function createCanopyGeometry(): BufferGeometry {
  const positions: number[] = [];
  for (const [x, y, z, radius, detail] of [[0, 0.2, 0, 1.95, 1], [1.2, -0.45, 0.5, 1.35, 0], [-1.0, -0.35, -0.75, 1.45, 0]] as const) {
    const clump = new IcosahedronGeometry(radius, detail);
    clump.translate(x, y, z);
    positions.push(...clump.getAttribute("position").array);
    clump.dispose();
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}

/* ---------------------------------------------------------------- the city */

/**
 * Flat ground lies millimetres apart, which a depth buffer cannot tell on triangles hundreds of metres long. So these
 * layers do not write depth (cityMaterials.ts) and are drawn in this order, before everything that stands on them.
 */
const GROUND_LAYER = { base: -9, lawns: -8, paved: -7, water: -6, foam: -5 } as const;

type RailwayColumn = { point: Vec2; clearance: number };
const placeRailwayColumn = (_: number, { point: [x, z], clearance }: RailwayColumn, column: Object3D, color: Color) => {
  column.position.set(x, 0, z);
  column.scale.y = clearance;
  color.set("#ffffff");
};

/** The deck changes with the map square. The post geometry and steel material belong to the scene. */
const ElevatedRailways = memo(function ElevatedRailways({ city }: { city: CityData }) {
  const [steel] = useState(() => new MeshStandardMaterial({ vertexColors: true, roughness: 0.78 }));
  const [column] = useState(createRailwayColumnGeometry);
  const deck = useMemo(() => createRailwayDeckGeometry(city.railways ?? []), [city.railways]);
  const columns = useMemo(() => (city.railways ?? []).flatMap(({ columns, clearance }) => columns.map((point) => ({ point, clearance }))), [city.railways]);
  useEffect(() => () => { steel.dispose(); column.dispose(); }, [steel, column]);
  useEffect(() => () => deck?.dispose(), [deck]);
  if (!deck) return null;
  return <>
    <mesh name="railway-deck" geometry={deck} material={steel} receiveShadow dispose={null} />
    <Instanced name="railway-columns" points={columns} build={placeRailwayColumn} shadows={false}>
      <primitive object={column} attach="geometry" dispose={null} />
      <primitive object={steel} attach="material" dispose={null} />
    </Instanced>
  </>;
});

const CityMeshes = memo(function CityMeshes({ city, materials, pose, signalStyle }: {
  city: CityData; materials: CityMaterials; pose: RefObject<ChaseTarget>; signalStyle: SignalStyle;
}) {
  const geometry = useMemo(() => buildCityGeometry(city), [city]);
  useEffect(() => () => geometry.dispose(), [geometry]);
  const canopy = useMemo(createCanopyGeometry, []);
  useEffect(() => () => canopy.dispose(), [canopy]);
  const street = useMemo(() => {
    const reach = { value: 0 };
    return {
      reach,
      tree: openUp(new MeshLambertMaterial({ flatShading: true }), reach),
      post: openUp(new MeshStandardMaterial({ roughness: 0.6, metalness: 0.5 }), reach),
      // Rails lie a few millimetres above the road paint; the offset keeps them from flickering against it.
      rails: new MeshLambertMaterial({ vertexColors: true, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }),
    };
  }, []);
  useEffect(() => () => { street.tree.dispose(); street.post.dispose(); street.rails.dispose(); }, [street]);
  const streetRails = useMemo(() => createStreetRailGeometry(city.streetRails ?? [], asphaltOf(geometry)), [city.streetRails, geometry]);
  useEffect(() => () => streetRails?.dispose(), [streetRails]);
  const signalMeshes = useMemo(() => ({
    post: createSignalPostGeometry(),
    red: createSignalHeadGeometry(signalStyle, "red"),
    green: createSignalHeadGeometry(signalStyle, "green"),
    material: new MeshBasicMaterial({ vertexColors: true, toneMapped: false }),
  }), [signalStyle]);
  useEffect(() => () => {
    for (const resource of Object.values(signalMeshes)) resource.dispose();
  }, [signalMeshes]);
  const signals = useMemo(() => {
    const posts = city.signals ?? [];
    const heads: Record<"red" | "green", TrafficSignal[]> = { red: [], green: [] };
    for (const signal of posts) heads[signalLit(signal.heading)].push(signal);
    return { posts, heads };
  }, [city.signals]);
  const placeSignalHead = useMemo(() => (_: number, { x, z, heading, reach }: TrafficSignal, head: Object3D, color: Color) => {
    const y = SIGNAL_POST_HEIGHT - (signalStyle === "horizontal" ? 0.24 : 0.56);
    head.position.set(x + Math.cos(heading) * reach, y, z - Math.sin(heading) * reach);
    head.rotation.y = heading + Math.PI;
    color.set("#ffffff");
  }, [signalStyle]);
  const calm = useMemo(wantsCalm, []);
  useFrame(({ camera, clock }) => {
    const car = pose.current;
    if (!calm) {
      materials.water.map!.offset.set(Math.sin(clock.elapsedTime * 0.13) * 0.12, (clock.elapsedTime * 0.02) % 1);
      materials.spray.map!.offset.y = (clock.elapsedTime * 0.9) % 1;
    }
    if (car) street.reach.value = Math.hypot(camera.position.x - car.x, camera.position.y - 1, camera.position.z - car.z);
  });
  const { bounds } = city;
  const size = Math.max(bounds.maxX - bounds.minX, bounds.maxZ - bounds.minZ) + 1600;
  return (
    <group>
      <mesh rotation-x={-Math.PI / 2} position={[(bounds.minX + bounds.maxX) / 2, -0.1, (bounds.minZ + bounds.maxZ) / 2]} material={materials.base} renderOrder={GROUND_LAYER.base} receiveShadow dispose={null}>
        <planeGeometry args={[size, size]} />
      </mesh>
      {geometry.parks && <mesh geometry={geometry.parks} material={materials.grass} renderOrder={GROUND_LAYER.lawns} receiveShadow dispose={null} />}
      {geometry.decks && <mesh geometry={geometry.decks} material={materials.deck} renderOrder={GROUND_LAYER.paved} receiveShadow dispose={null} />}
      {geometry.flats && <mesh geometry={geometry.flats} material={materials.flat} renderOrder={GROUND_LAYER.paved} receiveShadow dispose={null} />}
      {geometry.foam && <mesh geometry={geometry.foam} material={materials.foam} renderOrder={GROUND_LAYER.foam} dispose={null} />}
      {geometry.water && <mesh geometry={geometry.water} material={materials.water} renderOrder={GROUND_LAYER.water} receiveShadow dispose={null} />}
      {geometry.spray && <mesh geometry={geometry.spray} material={materials.spray} dispose={null} />}
      {geometry.roads.map((g) => <mesh key={`${g.lanes}-${g.oneway}`} geometry={g.geometry} material={materials.road(g.lanes, g.oneway)} receiveShadow dispose={null} />)}
      {geometry.junctions && <mesh geometry={geometry.junctions} material={materials.junction} receiveShadow dispose={null} />}
      {geometry.crossings && <mesh geometry={geometry.crossings} material={materials.paint} receiveShadow dispose={null} />}
      {streetRails && <mesh name="street-rails" geometry={streetRails} material={street.rails} receiveShadow dispose={null} />}
      {geometry.sidewalks && <mesh geometry={geometry.sidewalks} material={materials.sidewalk} receiveShadow castShadow dispose={null} />}
      {geometry.upper.map((g, i) => g && <mesh key={`u${i}`} geometry={g} material={materials.upper[i]} castShadow receiveShadow dispose={null} />)}
      {geometry.ground.map((g, i) => g && <mesh key={`g${i}`} geometry={g} material={materials.ground[i]} castShadow receiveShadow dispose={null} />)}
      {geometry.roof.map((g, i) => g && <mesh key={`r${i}`} geometry={g} material={materials.roof[i]} castShadow receiveShadow dispose={null} />)}
      <Instanced points={city.trees} build={placeTrunk}><cylinderGeometry args={[0.22, 0.32, 2.2, 6]} /><primitive object={street.tree} attach="material" dispose={null} /></Instanced>
      <Instanced points={city.trees} build={placeCanopy}><primitive object={canopy} attach="geometry" dispose={null} /><primitive object={street.tree} attach="material" dispose={null} /></Instanced>
      <Instanced points={city.lamps} build={placePole}><cylinderGeometry args={[0.07, 0.1, 6.8, 6]} /><primitive object={street.post} attach="material" dispose={null} /></Instanced>
      <Instanced points={city.lamps} build={placeLamp}><boxGeometry args={[0.7, 0.18, 0.35]} /><meshStandardMaterial emissive="#ffd88a" emissiveIntensity={1.2} /></Instanced>
      <Instanced points={signals.posts} build={placeSignalPost} shadows={false}>
        <primitive object={signalMeshes.post} attach="geometry" dispose={null} />
        <primitive object={street.post} attach="material" dispose={null} />
      </Instanced>
      {(["red", "green"] as const).map((lit) => (
        <Instanced key={lit} points={signals.heads[lit]} build={placeSignalHead} shadows={false}>
          <primitive object={signalMeshes[lit]} attach="geometry" dispose={null} />
          <primitive object={signalMeshes.material} attach="material" dispose={null} />
        </Instanced>
      ))}
    </group>
  );
});

const NOTHING: readonly StreetThing[] = [];

/** Fences, walls, hedges, benches and bus stops. They fall over under any car and stand again in the next match. */
export function StreetThings({ things = NOTHING, match, live, shift, material, crashes }: {
  things?: readonly StreetThing[]; match: CombatAuthority; live: RefObject<CombatSnapshot>; shift?: FrameShift | null; material: Material;
  /** Where each piece that falls is noted, for its dust and its sound. */
  crashes?: RefObject<Crash[]>;
}) {
  const pieces = useMemo(() => createStreetThings(things), [things]);
  useEffect(() => () => pieces.dispose(), [pieces]);
  const calm = useMemo(wantsCalm, []);
  const before = useRef({ match, pieces });
  const tick = useRef(-1);
  useLayoutEffect(() => {
    const last = before.current;
    before.current = { match, pieces };
    if (last.match === match) return;
    // The next match has a clock of its own.
    tick.current = -1;
    // A drive goes on into the next square, where part of this one is seen again.
    if (shift) last.pieces.carryTo(pieces, shift);
    else pieces.stand();
  }, [match, pieces, shift]);
  useFrame((_, delta) => {
    const now = live.current;
    // A restart keeps the match and winds its clock back.
    if (now.tick < tick.current) pieces.stand();
    tick.current = now.tick;
    pieces.update(now.vehicles, Math.min(delta, 0.1), calm, crashes?.current);
  });
  if (!pieces.geometry) return null;
  return <mesh geometry={pieces.geometry} material={material} castShadow receiveShadow dispose={null} />;
}

/* ---------------------------------------------------------------- the cars */


/** Sky and street as bare colours, for the paint and metal of the cars to mirror. */
function Reflections({ skyTop, onReady }: { skyTop: string; onReady: (texture: Texture | null) => void }) {
  const gl = useThree((s) => s.gl);
  useEffect(() => {
    const maker = new PMREMGenerator(gl);
    const room = new Scene();
    const dome = new SphereGeometry(10, 16, 12);
    const position = dome.getAttribute("position");
    const [ground, horizon, top] = [new Color("#3a3a3d"), new Color("#ffe6c4").multiplyScalar(1.5), new Color(skyTop)];
    const colors: number[] = [];
    for (let i = 0; i < position.count; i += 1) {
      const y = position.getY(i) / 10;
      const c = y < 0 ? horizon.clone().lerp(ground, Math.min(1, -y * 8)) : horizon.clone().lerp(top, Math.min(1, y * 1.8));
      colors.push(c.r, c.g, c.b);
    }
    dome.setAttribute("color", new Float32BufferAttribute(colors, 3));
    const paint = new MeshBasicMaterial({ vertexColors: true, side: BackSide });
    room.add(new Mesh(dome, paint));
    const target = maker.fromScene(room, 0.02);
    dome.dispose();
    paint.dispose();
    maker.dispose();
    onReady(target.texture);
    return () => { onReady(null); target.dispose(); };
  }, [gl, skyTop, onReady]);
  return null;
}

/* ---------------------------------------------------------------- driving, light and quality */

export interface DriveControls { steer: number; throttle: number; brake: boolean }

/** Turn held buttons (and a gamepad, when no key is held) into drive input. */
export function readControls(held: Held, pad: { axes: readonly number[]; buttons: readonly { value?: number; pressed?: boolean }[] } | null | undefined): DriveControls {
  const keyed = (held.right ? 1 : 0) - (held.left ? 1 : 0);
  const drive = (held.gas ? 1 : 0) - (held.reverse ? 1 : 0);
  const steer = keyed !== 0 || !pad ? keyed : Math.abs(pad.axes[0] ?? 0) > 0.15 ? pad.axes[0]! : 0;
  const throttle = drive !== 0 || !pad ? drive : (pad.buttons[7]?.value ?? 0) - (pad.buttons[6]?.value ?? 0);
  return { steer: Math.max(-1, Math.min(1, steer)), throttle: Math.max(-1, Math.min(1, throttle)), brake: held.brake || Boolean(pad?.buttons[3]?.pressed) };
}

/** The newest simulation state, read once per frame so every part of the scene sees the same instant. */
function Hub({ match, live, pose, shift, rebase }: {
  match: CombatAuthority;
  live: RefObject<CombatSnapshot>;
  pose: RefObject<ChaseTarget>;
  shift?: FrameShift | null;
  rebase: RefObject<CameraRebase | null>;
}) {
  const previousMatch = useRef(match);
  function readMatch() {
    const snapshot = match.snapshot();
    live.current = snapshot;
    const car = snapshot.vehicles[0]!;
    pose.current = { x: car.x, z: car.z, heading: car.heading, speed: car.speed };
  }
  // The Canvas commits its own children. Rebase with the new meshes and frame callbacks.
  useLayoutEffect(() => {
    if (previousMatch.current === match) return;
    previousMatch.current = match;
    readMatch();
    if (shift !== undefined) rebase.current = { shift, cut: shift === null };
  }, [match, shift]);
  useFrame(readMatch, -3);
  return null;
}

export interface FleetEntry { id: string; kind: VehicleKind; bot: boolean; role?: "rammer" | "minelayer" }

/** Paint for a rival that drives the player's own kind of car. */
const RIVAL_PAINT = "#8a5cc4";

/** How much of its colour a twin gunner keeps, per channel: dark enough to tell from the first one across the street on a phone. */
const TWIN_SHADE = 0.55;

/** A "#rrggbb" colour with each channel multiplied by TWIN_SHADE. */
function darker(hex: string): string {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!match) return hex;
  return `#${[match[1]!, match[2]!, match[3]!].map((channel) => Math.floor(parseInt(channel, 16) * TWIN_SHADE).toString(16).padStart(2, "0")).join("")}`;
}

/** Every car's paint, from the same rule that names it (fleetLooks). A rival never wears the player's: in a fight you know your own car by its colour. */
export function fleetPaint(fleet: readonly FleetEntry[], colors: Record<string, string>): Record<string, string> {
  const looks = fleetLooks(fleet);
  return Object.fromEntries(fleet.map((entry) => {
    const shade = looks[entry.id]?.shade ?? "plain";
    const base = shade === "rival" || shade === "dark-rival" ? RIVAL_PAINT : colors[entry.kind] ?? "#cccccc";
    return [entry.id, shade === "dark" || shade === "dark-rival" ? darker(base) : base];
  }));
}

const SEE_THROUGH = 0.22;
/** A rival's health bar, in metres. */
const BAR_M = 2.5;
/** How high it hangs over the street. */
const BAR_UP_M = 3.9;
const sight = new Vector3();
const toBar = new Vector3();

/** Turns the bar over the car at `car` to the camera and fits it to the view. False when there is nothing left to see. */
export function faceBar(bar: Object3D, car: Vector3, camera: PerspectiveCamera): boolean {
  bar.quaternion.copy(camera.quaternion);
  const depth = toBar.set(car.x, BAR_UP_M, car.z).sub(camera.position).dot(sight.set(0, 0, -1).applyQuaternion(camera.quaternion));
  const scale = barScale(BAR_M, depth, camera.fov, camera.aspect);
  if (scale > 0) bar.scale.setScalar(scale);
  return scale > 0;
}

/** How often (per second) a Minelayer's beacon goes on and off: it blinks about twice a second. */
const BEACON_HZ = 2;
/** The Minelayer's amber: the mine discs on its rack and the beacon above them. */
const MINELAYER_AMBER = "#ffb000";
const RACK_DARK = "#23282e";
const RACK_STEEL = "#9aa4ac";

/**
 * A Minelayer's tall mine rack over its rear deck, loaded with amber discs, and the beacon on top that
 * blinks while the car lives and is dark on a wreck. It follows the car and turns with its heading.
 */
function MineRack({ minelayer, live, id, calm }: { minelayer: boolean; live: MutableRefObject<CombatSnapshot>; id: string; calm: boolean }) {
  const rack = useRef<Group>(null);
  const light = useRef<Mesh>(null);
  useFrame(({ clock }) => {
    const car = live.current.vehicles.find((v) => v.playerId === id);
    if (!rack.current || !car) return;
    rack.current.rotation.y = car.heading;
    if (light.current) light.current.visible = car.alive && (calm || Math.floor(clock.elapsedTime * BEACON_HZ * 2) % 2 === 0);
  });
  if (!minelayer) return null;
  return (
    <group ref={rack}>
      <group position={[0, 0, -1.95]}>
        <mesh position={[0, 1.3, 0]}><boxGeometry args={[1.7, 0.1, 0.8]} /><meshStandardMaterial color={RACK_DARK} /></mesh>
        {[-0.78, 0.78].flatMap((x) => [-0.35, 0.35].map((z) => (
          <mesh key={`${x}:${z}`} position={[x, 2.2, z]}><boxGeometry args={[0.08, 1.8, 0.08]} /><meshStandardMaterial color={RACK_STEEL} metalness={0.5} /></mesh>
        )))}
        <mesh position={[0, 3.1, 0]}><boxGeometry args={[1.7, 0.08, 0.8]} /><meshStandardMaterial color={RACK_DARK} /></mesh>
        {[1.5, 2.0, 2.5].map((y) => (
          <mesh key={y} position={[0, y, 0]}><cylinderGeometry args={[0.5, 0.5, 0.14, 12]} /><meshStandardMaterial color={MINELAYER_AMBER} /></mesh>
        ))}
        <mesh ref={light} position={[0, 3.4, 0]} renderOrder={2}><sphereGeometry args={[0.28, 10, 8]} /><meshBasicMaterial color={MINELAYER_AMBER} toneMapped={false} fog={false} /></mesh>
      </group>
    </group>
  );
}

/** How high a launched car is, and how far its nose is pitched (negative is up), from the airtime it has left. */
export const JUMP_PEAK_M = 1.4;
export const JUMP_PITCH = 0.12;
export function jumpLift(airborne: number): { lift: number; pitch: number } {
  if (!(airborne > 0)) return { lift: 0, pitch: 0 };
  const t = Math.max(0, Math.min(1, 1 - airborne / RAMP_AIR_TICKS));
  return { lift: 4 * JUMP_PEAK_M * t * (1 - t), pitch: -JUMP_PITCH + 2 * JUMP_PITCH * t };
}

const NO_COSMETICS: readonly string[] = [];

function Fighter({ live, entry, color, sheen, contact, cosmetics = NO_COSMETICS }: { live: MutableRefObject<CombatSnapshot>; entry: FleetEntry; color: string; sheen: Texture | null; contact: Material; cosmetics?: readonly string[] }) {
  const root = useRef<Group>(null);
  const bar = useRef<Group>(null);
  const fill = useRef<Mesh>(null);
  const motion = useRef({ x: 0, z: 0, heading: 0, speed: 0, roll: 0, pitch: 0, steer: 0, lift: 0, spin: 0 });
  const calm = useMemo(wantsCalm, []);
  // Only a rival can stand in the way, so only a rival's materials can turn see-through. They are made that way
  // from the start: switching it on during a fight would build a new shader and drop a frame.
  const paint = useMemo(() => new MeshStandardMaterial({ vertexColors: true, roughness: 0.42, metalness: 0.35, transparent: entry.bot }), [entry.bot]);
  const tyre = useMemo(() => new MeshLambertMaterial({ vertexColors: true, transparent: entry.bot }), [entry.bot]);
  useEffect(() => () => { paint.dispose(); tyre.dispose(); }, [paint, tyre]);
  // Only the player's own car wears what its mastery has earned; a re-render with equal cosmetics builds nothing new.
  const worn = entry.bot ? "" : cosmetics.join("|");
  const model = useMemo(
    () => createCarModel({ kind: entry.kind, color, trim: entry.bot ? "#e0442f" : "#35b6ff", rammer: entry.role === "rammer", cosmetics: worn === "" ? NO_COSMETICS : worn.split("|") }, paint, tyre),
    [entry.kind, entry.bot, entry.role, color, paint, tyre, worn],
  );
  useEffect(() => () => model.dispose(), [model]);
  useEffect(() => { paint.envMap = sheen; paint.envMapIntensity = 1; paint.needsUpdate = true; }, [paint, sheen]);
  useFrame(({ camera }, delta) => {
    const snapshot = live.current;
    const car = snapshot.vehicles.find((v) => v.playerId === entry.id);
    const r = root.current;
    if (!car || !r) return;
    const { car: b, sprung: f, lamps } = model;
    const m = motion.current;
    const dt = Math.max(1 / 240, Math.min(delta, 0.1));
    const turn = angleDelta(m.heading, car.heading) / dt;
    const push = (car.speed - m.speed) / dt;
    const settle = 1 - Math.exp(-9 * dt);
    const jumped = Math.hypot(car.x - m.x, car.z - m.z) > 20;
    // The body leans out of a turn, squats under power and dives under the brakes; the wheels stay on the road.
    m.roll += ((jumped ? 0 : clamp(turn * car.speed * 0.0042, 0.11)) - m.roll) * settle;
    m.pitch += ((jumped ? 0 : clamp(-push * 0.0032, 0.07)) - m.pitch) * settle;
    m.steer += ((jumped ? 0 : clamp(turn * 0.28, 0.5)) - m.steer) * settle;
    // A launched car follows its real airtime up and down an arc, with its nose up and then down. This is the car's
    // state, so it shows whatever the player's motion setting.
    const jump = jumpLift(car.alive ? car.airborne : 0);
    m.lift = jump.lift;
    Object.assign(m, { x: car.x, z: car.z, heading: car.heading, speed: car.speed });
    r.position.set(car.x, 0, car.z);
    b.rotation.set(0, car.heading, 0);
    b.position.y = m.lift;
    f.rotation.set(car.alive ? m.pitch + jump.pitch : 0.07, 0, car.alive ? m.roll : 0.16);
    f.position.y = car.alive ? 0 : -0.16;
    m.spin = (m.spin + (car.speed * dt) / WHEEL_RADIUS) % (Math.PI * 2);
    model.setWheels(m.spin, m.steer, !car.alive);
    if (entry.bot) {
      const seen = hidesPlayer(camera.position, snapshot.vehicles[0]!, car, !car.alive) ? SEE_THROUGH : 1;
      paint.opacity = tyre.opacity = paint.opacity + (seen - paint.opacity) * settle;
    }
    lamps.visible = car.alive && paint.opacity > 0.8;
    // A burnt car keeps its shape and loses its colour. A hit car flares for a moment, unless the player asked for less motion.
    paint.color.set(car.alive ? "#ffffff" : "#5c524b");
    paint.roughness = car.alive ? 0.42 : 1;
    paint.envMapIntensity = car.alive ? 1 : 0.15;
    const flare = car.alive && !calm ? Math.max(0, 1 - (snapshot.tick - car.lastHitTick) / 7) : 0;
    paint.emissive.setRGB(flare * 0.42, flare * 0.2, flare * 0.12);
    const g = bar.current;
    if (g) {
      // A see-through car shows no bar either: it would hang in front of the player's car.
      g.visible = car.alive && entry.bot && paint.opacity > 0.8 && faceBar(g, r.position, camera as PerspectiveCamera);
    }
    if (fill.current) {
      const share = Math.max(0.001, car.health / car.maxHealth);
      fill.current.scale.x = share;
      fill.current.position.x = -(1 - share) * 1.2;
    }
  });
  return (
    <group ref={root}>
      <mesh rotation-x={-Math.PI / 2} position={[0, MINE_DISC_Y - 0.02, 0]} material={contact} renderOrder={1} dispose={null}><planeGeometry args={[4.6, 4.6]} /></mesh>
      <primitive object={model.car} dispose={null} />
      <MineRack minelayer={entry.role === "minelayer"} live={live} id={entry.id} calm={calm} />
      <group ref={bar} position={[0, BAR_UP_M, 0]}>
        <mesh renderOrder={8}><planeGeometry args={[BAR_M, 0.3]} /><meshBasicMaterial color="#1a1210" transparent opacity={0.75} depthTest={false} fog={false} /></mesh>
        <mesh ref={fill} position={[0, 0, 0.01]} renderOrder={9}><planeGeometry args={[2.4, 0.2]} /><meshBasicMaterial color="#ff5a3c" transparent depthTest={false} fog={false} toneMapped={false} /></mesh>
      </group>
    </group>
  );
}

const MISSILE_SLOTS = 8;

/** Missiles in flight: a slim body with a hot nose, one mesh per slot, parked out of sight when unused. */
function Missiles({ live }: { live: MutableRefObject<CombatSnapshot> }) {
  const slots = useRef<(Group | null)[]>([]);
  useFrame(() => {
    const flying = live.current.missiles;
    for (let i = 0; i < MISSILE_SLOTS; i += 1) {
      const slot = slots.current[i];
      const m = flying[i];
      if (!slot) continue;
      slot.visible = m !== undefined;
      if (m) { slot.position.set(m.x, 1.3, m.z); slot.rotation.set(0, m.heading, 0); }
    }
  });
  return (
    <>
      {Array.from({ length: MISSILE_SLOTS }, (_, i) => (
        <group key={i} ref={(g) => { slots.current[i] = g; }} visible={false}>
          <mesh rotation-x={Math.PI / 2}><cylinderGeometry args={[0.14, 0.14, 1.5, 8]} /><meshStandardMaterial color="#e9edf0" metalness={0.4} roughness={0.4} /></mesh>
          <mesh position={[0, 0, 0.9]} rotation-x={Math.PI / 2}><coneGeometry args={[0.14, 0.4, 8]} /><meshStandardMaterial color="#d8412f" emissive="#d8412f" emissiveIntensity={0.8} /></mesh>
          <mesh position={[0, 0, -0.85]}><sphereGeometry args={[0.2, 6, 4]} /><meshBasicMaterial color="#ffb347" /></mesh>
        </group>
      ))}
    </>
  );
}

const MINE_SLOTS = (MAX_BOTS + 1) * MINE_MAX_LIVE;

/** Mines on the street: a flat disc in the owner's colour that blinks until it arms and then glows steadily; unused slots are hidden. */
function Mines({ live, paints }: { live: MutableRefObject<CombatSnapshot>; paints: Record<string, string> }) {
  const slots = useRef<(Mesh | null)[]>([]);
  useFrame(({ clock }) => {
    const laid = live.current.mines ?? [];
    for (let i = 0; i < MINE_SLOTS; i += 1) {
      const slot = slots.current[i];
      if (!slot) continue;
      const mine = laid[i];
      slot.visible = mine !== undefined;
      if (!mine) continue;
      slot.position.set(mine.x, MINE_DISC_Y, mine.z);
      const material = slot.material as MeshBasicMaterial;
      material.color.set(paints[mine.ownerId] ?? "#cccccc");
      material.opacity = mine.armed ? 0.95 : Math.sin(clock.elapsedTime * 14) > 0 ? 0.9 : 0.25;
    }
  });
  return (
    <>
      {Array.from({ length: MINE_SLOTS }, (_, i) => (
        <mesh key={i} ref={(m) => { slots.current[i] = m; }} rotation-x={-Math.PI / 2} visible={false}>
          <circleGeometry args={[MINE_TRIGGER_RADIUS * 0.4, 16]} />
          <meshBasicMaterial color="#cccccc" transparent opacity={0.9} depthWrite={false} />
        </mesh>
      ))}
    </>
  );
}

/** Pickup pads: a glowing ring on the road and a spinning icon, dimmed while the pad recharges. */
function Pickups({ match, live }: { match: CombatAuthority; live: MutableRefObject<CombatSnapshot> }) {
  const pads = match.layout.pads;
  const icons = useRef<(Group | null)[]>([]);
  const rings = useRef<(Mesh | null)[]>([]);
  useFrame(({ clock }) => {
    const t = clock.elapsedTime;
    pads.forEach((pad, i) => {
      const ready = live.current.pickups.find((p) => p.id === pad.id)?.ready ?? true;
      const icon = icons.current[i];
      const ring = rings.current[i];
      if (icon) { icon.visible = ready; icon.rotation.y = t * 1.6; icon.position.y = 2.2 + Math.sin(t * 2.4 + i) * 0.25; }
      if (ring) { ring.scale.setScalar(ready ? 1 + Math.sin(t * 3 + i) * 0.04 : 0.85); (ring.material as { opacity: number }).opacity = ready ? 0.85 : 0.2; }
    });
  });
  return (
    <>
      {pads.map((pad, i) => {
        const health = pad.kind === "health";
        const tone = health ? "#53e08a" : "#ffb340";
        return (
          <group key={pad.id} position={[pad.x, 0, pad.z]}>
            <mesh ref={(m) => { rings.current[i] = m; }} rotation-x={-Math.PI / 2} position={[0, 0.12, 0]}>
              <ringGeometry args={[CITY_PAD_RADIUS - 0.5, CITY_PAD_RADIUS, 40]} /><meshBasicMaterial color={tone} transparent opacity={0.85} depthWrite={false} />
            </mesh>
            <group ref={(g) => { icons.current[i] = g; }} position={[0, 2.2, 0]}>
              {health ? (
                <>
                  <mesh><boxGeometry args={[1.5, 0.45, 0.45]} /><meshBasicMaterial color={tone} /></mesh>
                  <mesh><boxGeometry args={[0.45, 1.5, 0.45]} /><meshBasicMaterial color={tone} /></mesh>
                </>
              ) : (
                <>
                  <mesh><boxGeometry args={[0.8, 0.8, 0.8]} /><meshBasicMaterial color={tone} /></mesh>
                  <mesh position={[0, 0.75, 0]}><coneGeometry args={[0.45, 0.8, 4]} /><meshBasicMaterial color="#fff3d1" /></mesh>
                </>
              )}
            </group>
          </group>
        );
      })}
    </>
  );
}

/** Where a ramp is drawn and how it is turned: the heading the sim tests against, as the scene's y rotation. */
export function rampPose(ramp: Ramp): { x: number; z: number; rotationY: number } {
  return { x: ramp.x, z: ramp.z, rotationY: ramp.heading ?? 0 };
}

export const RAMP_HEIGHT_M = 0.7;

/** A wedge sloped at both ends: `halfX` either side across, `halfZ` either end along, as high as `RAMP_HEIGHT_M` in the middle. */
export function rampGeometry(halfX: number, halfZ: number): BufferGeometry {
  const h = RAMP_HEIGHT_M;
  const p = (x: number, y: number, z: number): V3 => [x, y, z];
  const triangles: [V3, V3, V3, V2, V2, V2][] = [];
  // Two sloped faces, up the near end and down the far end, then the two sides.
  const slope = (z0: number, z1: number): void => {
    const a = p(-halfX, 0, z0); const b = p(halfX, 0, z0); const c = p(halfX, h, 0); const d = p(-halfX, h, 0);
    const v0: V2 = [0, z0 < 0 ? 0 : 1]; const v1: V2 = [1, z0 < 0 ? 0 : 1]; const v2: V2 = [1, 0.5]; const v3: V2 = [0, 0.5];
    if (z0 < z1) { triangles.push([a, c, b, v0, v2, v1], [a, d, c, v0, v3, v2]); } else { triangles.push([a, b, c, v0, v1, v2], [a, c, d, v0, v2, v3]); }
  };
  slope(-halfZ, halfZ);
  slope(halfZ, -halfZ);
  for (const side of [-1, 1]) {
    const x = side * halfX;
    const tri: [V3, V3, V3, V2, V2, V2] = [p(x, 0, -halfZ), p(x, 0, halfZ), p(x, h, 0), [0, 0], [1, 0], [0.5, 0.5]];
    triangles.push(side < 0 ? tri : [tri[0], tri[2], tri[1], tri[3], tri[5], tri[4]]);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(triangles.flatMap((t) => [...t[0], ...t[1], ...t[2]]), 3));
  geometry.setAttribute("uv", new Float32BufferAttribute(triangles.flatMap((t) => [...t[3], ...t[4], ...t[5]]), 2));
  geometry.computeVertexNormals();
  return geometry;
}

/** Yellow and black chevrons, pointing along the ramp. */
function chevronTexture(): CanvasTexture | null {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.fillStyle = "#f2c200";
  ctx.fillRect(0, 0, 64, 64);
  ctx.strokeStyle = "#16130a";
  ctx.lineWidth = 12;
  for (let y = -16; y < 80; y += 32) {
    ctx.beginPath();
    ctx.moveTo(0, y + 16);
    ctx.lineTo(32, y);
    ctx.lineTo(64, y + 16);
    ctx.stroke();
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.wrapS = RepeatWrapping;
  texture.wrapT = RepeatWrapping;
  texture.repeat.set(1, 2);
  return texture;
}

/** The match's jump ramps, in the heading the sim launches from. They share one geometry and one material. */
function Ramps({ match }: { match: CombatAuthority }) {
  const ramps = match.layout.ramps;
  const shared = useMemo(() => {
    const first = ramps[0];
    if (!first) return null;
    const texture = chevronTexture();
    return { geometry: rampGeometry(first.halfX, first.halfZ), material: new MeshLambertMaterial({ color: texture ? "#ffffff" : "#f2c200", map: texture }), texture };
  }, [ramps]);
  useEffect(() => () => { shared?.geometry.dispose(); shared?.material.dispose(); shared?.texture?.dispose(); }, [shared]);
  if (!shared) return null;
  return (
    <>
      {ramps.map((ramp, i) => {
        const pose = rampPose(ramp);
        // Every ramp of a city match is the same size, so one geometry serves them all; another size is scaled to fit.
        const first = ramps[0]!;
        return <mesh key={i} geometry={shared.geometry} material={shared.material} position={[pose.x, 0.02, pose.z]} rotation-y={pose.rotationY} scale={[ramp.halfX / first.halfX, 1, ramp.halfZ / first.halfZ]} receiveShadow castShadow dispose={null} />;
      })}
    </>
  );
}

/** The missile lock: a red ring that follows the locked car, so the lock is obvious in the street. */
function LockReticle({ live }: { live: MutableRefObject<CombatSnapshot> }) {
  const ring = useRef<Mesh>(null);
  useFrame(({ camera, clock }) => {
    const r = ring.current;
    if (!r) return;
    const snapshot = live.current;
    const me = snapshot.vehicles[0]!;
    const target = me.alive && me.lockId ? snapshot.vehicles.find((v) => v.playerId === me.lockId && v.alive) : undefined;
    r.visible = target !== undefined;
    if (!target) return;
    r.position.set(target.x, 1.6, target.z);
    r.quaternion.copy(camera.quaternion);
    r.rotateZ(clock.elapsedTime * 2);
    r.scale.setScalar(1 + Math.sin(clock.elapsedTime * 10) * 0.08);
  });
  return <mesh ref={ring} visible={false} renderOrder={7}><torusGeometry args={[2.6, 0.1, 6, 4]} /><meshBasicMaterial color="#ff3b2e" depthTest={false} transparent opacity={0.95} /></mesh>;
}

/** The sun follows the car so one small, sharp shadow map covers what is on screen. */
function Sun({ pose, shadowSize, look }: { pose: RefObject<ChaseTarget>; shadowSize: number; look: CityLook }) {
  const light = useRef<DirectionalLight>(null);
  const scene = useThree((s) => s.scene);
  useEffect(() => {
    const l = light.current;
    if (!l) return;
    scene.add(l.target);
    return () => { scene.remove(l.target); };
  }, [scene, shadowSize]);
  useFrame(() => {
    const l = light.current;
    const p = pose.current;
    if (!l || !p) return;
    l.position.set(p.x + look.sunOffset[0], look.sunOffset[1], p.z + look.sunOffset[2]);
    l.target.position.set(p.x, 0, p.z);
    l.target.updateMatrixWorld();
  }, -1);
  return (
    <directionalLight key={shadowSize} ref={light} intensity={look.sunIntensity} color={look.sunColor} castShadow={shadowSize > 0}
      shadow-mapSize={[Math.max(1, shadowSize), Math.max(1, shadowSize)]} shadow-camera-left={-70} shadow-camera-right={70}
      shadow-camera-top={70} shadow-camera-bottom={-70} shadow-camera-near={1} shadow-camera-far={240} shadow-bias={-0.0004} shadow-normalBias={0.05} />
  );
}

function SkyDome({ materials }: { materials: CityMaterials }) {
  const geometry = useMemo(createSkyGeometry, []);
  const mesh = useRef<Mesh>(null);
  useEffect(() => () => geometry.dispose(), [geometry]);
  useFrame((state) => { mesh.current?.position.copy(state.camera.position); });
  return <mesh ref={mesh} geometry={geometry} material={materials.sky} renderOrder={-10} frustumCulled={false} dispose={null} />;
}

export { nextQuality, QUALITY_LEVELS, type QualityLevel };

/** Measures frame times and moves the level. The level reaches the renderer only through the Canvas props. */
function QualityGovernor({ level, onLevel }: { level: number; onLevel: (level: number) => void }) {
  const frames = useRef({ window: [] as number[], warm: 0, good: 0, level });
  frames.current.level = level;
  useFrame((_, delta) => {
    const f = frames.current;
    if (f.warm < 90) { f.warm += 1; return; } // shaders compile on the first frames
    f.window.push(Math.min(delta, 0.25));
    if (f.window.length < FRAME_WINDOW) return;
    const next = nextQuality(f.level, sustainedFrameTime(f.window), f.good);
    f.window.length = 0;
    f.good = next.goodWindows;
    if (next.level !== f.level) { f.level = next.level; onLevel(next.level); }
  });
  return null;
}

/* ---------------------------------------------------------------- the scene */

function Attribution({ source }: { source: CityData["source"] }) {
  const real = source.kind === "openstreetmap";
  return (
    <p className="osm-attribution">
      {real ? "Map data " : "Stand-in street layout; real map data will be "}
      © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a> contributors
      {" "}(<a href="https://opendatacommons.org/licenses/odbl/" target="_blank" rel="noreferrer">ODbL</a>)
      {Boolean(source.credits?.length) && <>, buildings and sights from <a href="https://overturemaps.org" target="_blank" rel="noreferrer">Overture Maps</a>{source.credits!.slice(1).map((name) => `, ${name}`)}</>}
    </p>
  );
}

export interface CitySceneProps {
  city: CityData;
  match: CombatAuthority;
  shift?: FrameShift | null;
  /** Simulation events on their way to the effects. */
  bus: MutableRefObject<EventBus>;
  /** Body colour by vehicle kind. */
  colors: Record<string, string>;
  maxSpeed: number;
  /** The cosmetics the player's own car has earned. Bots never wear them. */
  playerCosmetics?: readonly string[];
  /** Told what the cars knocked over in a frame, so it can be heard. */
  onCrash?: ((crashes: readonly Crash[]) => void) | undefined;
}

/** The real-city combat view: merged city meshes, the fighters, pickups, missiles and effects, a chase camera and OpenStreetMap attribution. */
export function CityScene({ city, match, shift, bus, colors, maxSpeed, playerCosmetics, onCrash }: CitySceneProps) {
  const coarse = typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
  const [level, setLevel] = useState(coarse ? 1 : 2);
  const [lost, setLost] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const [sheen, setSheen] = useState<Texture | null>(null);
  // The Canvas re-applies its dpr on every render and resize, so the level's ratio has to be that prop.
  const dpr = renderPixelRatio(level, typeof window !== "undefined" ? window.devicePixelRatio : 1);
  const start = match.snapshot().vehicles[0]!;
  const [camera] = useState(() => ({ fov: 62, near: 0.5, far: 1100, position: [start.x, 5, start.z - 9] as V3 }));
  const pose = useRef<ChaseTarget>({ x: start.x, z: start.z, heading: start.heading, speed: 0 });
  const live = useRef<CombatSnapshot>(match.snapshot());
  const rebase = useRef<CameraRebase | null>(null);
  const crashes = useRef<Crash[]>([]);
  const fleet = useMemo<FleetEntry[]>(() => match.snapshot().vehicles.map((v) => ({ id: v.playerId, kind: v.kind, bot: v.bot, ...(v.role ? { role: v.role } : {}) })), [match]);
  const paints = useMemo(() => fleetPaint(fleet, colors), [fleet, colors]);
  // The look is fixed for the scene's life, so a World Drive square keeps the sky and the materials.
  const [look] = useState(() => cityLook(city.origin));
  const [paint] = useState(() => paintLook(city.origin));
  const materials = useMemo(() => createCityMaterials(paint), [paint]);
  useEffect(() => () => materials.dispose(), [materials]);
  return (
    <div className="city-stage" style={{ position: "absolute", inset: 0 }}>
      {lost
        ? <p role="status" className="city-lost" style={{ margin: 0, padding: "1rem", color: "#26323d" }}>The graphics context was lost. Recovering the view…</p>
        : (
          <Canvas key={epoch} dpr={dpr} shadows camera={camera}
            gl={{ antialias: false, powerPreference: "high-performance", alpha: false }} style={{ touchAction: "none" }}
            onCreated={({ gl }) => {
              gl.domElement.addEventListener("webglcontextlost", (event) => { event.preventDefault(); setLost(true); });
              gl.domElement.addEventListener("webglcontextrestored", () => { setLost(false); setEpoch((n) => n + 1); });
            }}>
            <color attach="background" args={[look.haze]} />
            <fog attach="fog" args={[look.haze, look.fogNear, look.fogFar]} />
            <hemisphereLight args={[look.hemiSky, look.hemiGround, look.hemiIntensity]} />
            <Sun pose={pose} shadowSize={QUALITY_LEVELS[level]!.shadow} look={look} />
            <Reflections skyTop={look.skyTop} onReady={setSheen} />
            <SkyDome materials={materials} />
            <CityMeshes city={city} materials={materials} pose={pose} signalStyle={look.signal} />
            <ElevatedRailways city={city} />
            <StreetThings things={city.scenery?.things} match={match} live={live} shift={shift} material={materials.things} crashes={crashes} />
            <Hub match={match} live={live} pose={pose} shift={shift} rebase={rebase} />
            {fleet.map((entry) => <Fighter key={entry.id} live={live} entry={entry} color={paints[entry.id]!} sheen={sheen} contact={materials.contact} cosmetics={entry.bot ? undefined : playerCosmetics} />)}
            <Pickups match={match} live={live} />
            <Ramps match={match} />
            <Missiles live={live} />
            <Mines live={live} paints={paints} />
            <LockReticle live={live} />
            <ChaseCamera car={pose} maxSpeed={maxSpeed} rebase={rebase} />
            <CombatEffects live={live} bus={bus} crashes={crashes} onCrash={onCrash} fords={city.scenery?.streams?.water} />
            <QualityGovernor level={level} onLevel={setLevel} />
          </Canvas>
        )}
      <Attribution source={city.source} />
    </div>
  );
}
