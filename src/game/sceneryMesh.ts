/**
 * Scenery shapes: water and its low walls, bridge decks and what stands above them, fountains and statues. Drawing only;
 * what a car hits comes from `lowWalls` in src/maps/scenery.ts.
 */
import { Color } from "three";
import type { CityData, Vec2 } from "../maps/city-compiler";
import { statueHalf, type Bank, type Fountain, type GroundKind, type Span, type Statue, type TrafficLight } from "../maps/scenery";
import { bridgePaint, soften } from "./buildingStyle";
import { MeshBuilder, type V2, type V3 } from "./meshBuilder";

/** Above the lawns and below the streets, so a street over water needs no hole in it. */
const DECK_Y = 0.013;
const WATER_Y = 0.013;
/** Above the lawns, so a square in a park is seen, and below the streets. */
const GROUND_Y = 0.015;
const WATER_TILE_M = 14;
/** Grass and wet earth. */
const STREAM_BANK = "#5c6b3e";
const BANK_STONE = "#b3aa9a";
const BANK_M = 0.8;
const POOL_EDGE_M = 0.45;
const BANK_WIDE_M = 0.4;

/** A low wall that stands in the water, so a car at the bank touches it and does not sink into it. */
function addBank({ a, b, pool }: Bank, stone: MeshBuilder): void {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (len < 1e-6) return;
  const [ox, oz] = [(b[1] - a[1]) / len, -(b[0] - a[0]) / len];
  const top = pool ? POOL_EDGE_M : BANK_M;
  const [c, d]: [Vec2, Vec2] = [[a[0] - ox * BANK_WIDE_M, a[1] - oz * BANK_WIDE_M], [b[0] - ox * BANK_WIDE_M, b[1] - oz * BANK_WIDE_M]];
  stone.face([[a[0], 0, a[1]], [b[0], 0, b[1]], [b[0], top, b[1]], [a[0], top, a[1]]], [ox, 0, oz]);
  stone.face([[c[0], 0, c[1]], [d[0], 0, d[1]], [d[0], top, d[1]], [c[0], top, c[1]]], [-ox, 0, -oz]);
  stone.face([[a[0], top, a[1]], [b[0], top, b[1]], [d[0], top, d[1]], [c[0], top, c[1]]], [0, 1, 0]);
}

/** The steel above a deck. `u` runs along the bridge from 0 to its length; both sides are alike. */
function addSpan(span: Span, paint: Color, steel: MeshBuilder): void {
  const { a, b, width, structure } = span;
  const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const [ux, uz] = [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
  const side = width / 2 + 0.5;
  const at = (u: number, v: number, y: number): V3 => [a[0] + ux * u + uz * v, y, a[1] + uz * u - ux * v];
  steel.paint(paint);
  /** A curve along both sides with a hanger from it at every step. */
  const curve = (u0: number, u1: number, height: (u: number) => number, thick: number, hang: number): void => {
    const steps = Math.max(2, Math.round((u1 - u0) / 8));
    for (const v of [-side, side]) {
      for (let i = 0; i < steps; i += 1) {
        const [p, q] = [u0 + ((u1 - u0) * i) / steps, u0 + ((u1 - u0) * (i + 1)) / steps];
        steel.beam(at(p, v, height(p)), at(q, v, height(q)), thick, thick);
        if (i > 0 && height(p) > 1.5) steel.beam(at(p, v, 0.5), at(p, v, height(p)), hang, hang);
      }
    }
  };
  const tower = (u: number, top: number, thick: number): void => {
    for (const v of [-side, side]) steel.beam(at(u, v, 0), at(u, v, top), thick, thick);
    for (const y of [top - 1, top * 0.62]) if (y > 6) steel.beam(at(u, -side, y), at(u, side, y), thick * 0.8, thick * 0.9);
  };
  if (structure === "suspension") {
    const [t0, t1] = span.towers ?? [length * 0.24, length * 0.76];
    const top = span.top ? span.top * 0.9 : Math.min(60, Math.max(9, (t1 - t0) * 0.17));
    if (!span.towers) for (const u of [t0, t1]) tower(u, top + 1, 1.3);
    const mid = (t0 + t1) / 2;
    curve(t0, t1, (u) => 1.6 + (top - 1.6) * ((u - mid) / (t1 - mid)) ** 2, 0.5, 0.16);
    curve(0, t0, (u) => 0.8 + (top - 0.8) * (u / t0) ** 1.5, 0.5, 0.16);
    curve(t1, length, (u) => 0.8 + (top - 0.8) * ((length - u) / (length - t1)) ** 1.5, 0.5, 0.16);
  } else if (structure === "cable-stayed") {
    const top = Math.min(70, Math.max(12, length * 0.22));
    for (const u of length > 220 ? [length * 0.25, length * 0.75] : [length / 2]) {
      tower(u, top, 1.4);
      const reach = length > 220 ? length * 0.24 : length * 0.48;
      for (let k = 1; k <= 6; k += 1) for (const v of [-side, side]) for (const way of [-1, 1]) steel.beam(at(u, v, top * (0.55 + k * 0.07)), at(u + (way * reach * k) / 6, v, 0.5), 0.2, 0.2);
    }
  } else if (structure === "arch") {
    const rise = Math.min(60, Math.max(8, length * 0.17));
    const height = (u: number): number => 0.6 + rise * (1 - (2 * u / length - 1) ** 2);
    curve(0, length, height, 1.3, 0.24);
    const steps = Math.round(length / 16);
    for (let i = 1; i < steps; i += 1) { const u = (length * i) / steps; if (height(u) > 7.5) steel.beam(at(u, -side, height(u)), at(u, side, height(u)), 0.6, 0.6); }
  } else {
    const top = 7;
    const panels = Math.max(2, Math.round(length / 8));
    for (let i = 0; i <= panels; i += 1) {
      const u = (length * i) / panels;
      const next = (length * (i + 1)) / panels;
      for (const v of [-side, side]) {
        if (i > 0 && i < panels) steel.beam(at(u, v, 0), at(u, v, top), 0.34, 0.34);
        if (i === panels) continue;
        const [rising, falling] = [i === 0, i === panels - 1];
        if (!rising && !falling) steel.beam(at(u, v, top), at(next, v, top), 0.55, 0.55);
        steel.beam(at(u, v, rising || i % 2 === 0 && !falling ? 0.4 : top), at(next, v, rising || i % 2 === 0 && !falling ? top : 0.4), 0.4, 0.4);
      }
      if (i > 0 && i < panels) steel.beam(at(u, -side, top), at(u, side, top), 0.35, 0.35);
    }
  }
}

/** Water that rises in the middle and falls in an open umbrella. The picture on it slides, so it seems to fall. */
const PLUME: readonly V2[] = [[0.03, 0], [0.05, 0.6], [0.07, 0.9], [0.13, 1], [0.21, 0.9], [0.28, 0.65], [0.33, 0.35], [0.36, 0]];
const PLUME_SIDES = 12;

function addFountain({ x, z, jet }: Fountain, stone: MeshBuilder, spray: MeshBuilder): void {
  if (jet < 6) {
    stone.paint(new Color(BANK_STONE));
    stone.column(x, z, 0, 0.9, 0.3, 0.2, 8);
    stone.column(x, z, 0.9, 1.15, 0.3, 0.95, 8);
  }
  const base = jet < 6 ? 1 : 0.1;
  for (let k = 1; k < PLUME.length; k += 1) {
    const [r0, h0] = PLUME[k - 1]!, [r1, h1] = PLUME[k]!;
    for (let i = 0; i < PLUME_SIDES; i += 1) {
      const point = (r: number, h: number, n: number): V3 => { const t = (n / PLUME_SIDES) * Math.PI * 2; return [x + Math.sin(t) * r * jet, base + h * jet, z + Math.cos(t) * r * jet]; };
      const uv = (n: number, h: number): V2 => [n / 4, (k < 4 ? h : 2 - h) * Math.max(1, jet / 5)];
      spray.face([point(r0, h0, i), point(r0, h0, i + 1), point(r1, h1, i + 1), point(r1, h1, i)], [0, 1, 0], [uv(i, h0), uv(i + 1, h0), uv(i + 1, h1), uv(i, h1)]);
    }
  }
}

const METALS = ["#5d7566", "#6b5a45", "#7d8078"];
const STONES = ["#cfc7b6", "#bdb5a6", "#dcd6c9"];

function addStatue(statue: Statue, id: number, out: MeshBuilder): void {
  const { x, z, height, turn, type } = statue;
  const half = statueHalf(statue);
  const figure = soften((type === "obelisk" ? STONES : id % 3 === 0 ? STONES : METALS)[id % 3]!);
  const plinth = type === "bust" ? height * 0.62 : type === "statue" ? height * 0.38 : Math.min(1, height * 0.2);
  const quarter = Math.PI / 4;
  out.paint(new Color(STONES[(id + 1) % 3]!));
  out.column(x, z, 0, 0.25, half * 1.35, half * 1.35, 4, turn + quarter);
  out.column(x, z, 0.25, plinth, half * 1.05, half * 0.95, 4, turn + quarter);
  out.paint(figure);
  const tall = height - plinth;
  if (type === "obelisk") {
    out.column(x, z, plinth, height * 0.92, half * 0.8, half * 0.5, 4, turn + quarter);
    out.column(x, z, height * 0.92, height, half * 0.5, 0, 4, turn + quarter);
  } else if (type === "sculpture") {
    // Three turned blocks: a free form that claims nothing about the real one but its place and size.
    for (let k = 0; k < 3; k += 1) out.column(x, z, plinth + (tall * k) / 3, plinth + (tall * (k + 1)) / 3, half * (0.75 - k * 0.12), half * (0.5 + (k % 2) * 0.25), 4 + (id % 3), turn + k * 0.7);
  } else {
    const r = type === "bust" ? tall * 0.42 : tall * 0.17;
    if (type === "statue") {
      out.column(x, z, plinth, plinth + tall * 0.48, r * 1.1, r * 0.85, 7, turn);
      out.column(x, z, plinth + tall * 0.48, plinth + tall * 0.82, r * 0.85, r * 1.15, 7, turn);
      const reach = (s: number, y: number, f: number): V3 => [x + Math.cos(turn) * s * r * 1.15 + Math.sin(turn) * f, plinth + tall * y, z - Math.sin(turn) * s * r * 1.15 + Math.cos(turn) * f];
      out.beam(reach(-1, 0.78, 0), reach(-1.15, 0.45, r * 0.4), r * 0.42, r * 0.42);
      out.beam(reach(1, 0.78, 0), reach(1.3, id % 2 === 0 ? 0.98 : 0.5, r * 0.9), r * 0.42, r * 0.42);
    } else out.column(x, z, plinth, plinth + tall * 0.5, r * 0.6, r * 1.1, 7, turn);
    const neck = type === "bust" ? 0.5 : 0.82;
    out.column(x, z, plinth + tall * neck, height - tall * (1 - neck) * 0.45, r * 0.4, r * 0.62, 6, turn);
    out.column(x, z, height - tall * (1 - neck) * 0.45, height, r * 0.62, r * 0.25, 6, turn);
  }
}

const GROUND_PAINT: Record<Exclude<GroundKind, "paving" | "grass">, string> = { sand: "#d9c69a", parking: "#5b5d60", turf: "#4f8f3c", court: "#3f6f8f" };
const WET_SAND = "#b39c70";
const GRAIN_TILE_M = 6;
const LINE_M = 0.25;

/** The white line around a pitch, a little inside its edge. */
function addLines(ring: readonly Vec2[], out: MeshBuilder): void {
  ring.forEach((a, i) => {
    const b = ring[(i + 1) % ring.length]!;
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (length < 4) return;
    const [ux, uz] = [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
    // The inside is left of every edge.
    const at = (u: number, v: number): Vec2 => [a[0] + ux * u - uz * v, a[1] + uz * u + ux * v];
    out.polygon([at(0.6, 0.6), at(length - 0.6, 0.6), at(length - 0.6, 0.6 + LINE_M), at(0.6, 0.6 + LINE_M)], GROUND_Y + 0.003, 1);
  });
}

/** A pole with a head for each way along the street. */
function addLight({ x, z, turn }: TrafficLight, out: MeshBuilder): void {
  const [ux, uz] = [Math.sin(turn), Math.cos(turn)];
  out.paint(new Color("#3a3f44"));
  out.column(x, z, 0, 3.5, 0.08, 0.07, 6);
  out.column(x, z, 2.5, 3.6, 0.25, 0.25, 4, turn + Math.PI / 4);
  out.column(x, z, 3.6, 3.7, 0.25, 0, 4, turn + Math.PI / 4);
  for (const way of [-1, 1]) {
    ["#d8392b", "#e0a526", "#37a852"].forEach((lamp, i) => {
      const y = 3.38 - i * 0.33;
      const corner = (side: number, up: number): V3 => [x + ux * way * 0.19 - uz * side * 0.11, y + up * 0.11, z + uz * way * 0.19 + ux * side * 0.11];
      out.paint(new Color(lamp));
      out.face([corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)], [ux * way, 0, uz * way]);
    });
  }
}

/** `flats` lies on the lawns and `foam` on the water, so each has a material that is drawn over what is below it. */
export interface SceneryMeshes { water: MeshBuilder; flats: MeshBuilder; foam: MeshBuilder; decks: MeshBuilder; spray: MeshBuilder }

/** Add a place's scenery: painted solids go into `solid`, the rest comes back as meshes of its own. */
export function addScenery(city: CityData, solid: MeshBuilder, grass: MeshBuilder): SceneryMeshes {
  const water = new MeshBuilder();
  const flats = new MeshBuilder();
  const foam = new MeshBuilder();
  const decks = new MeshBuilder();
  const spray = new MeshBuilder();
  const scenery = city.scenery;
  if (!scenery) return { water, flats, foam, decks, spray };
  for (const [ring, ...holes] of scenery.water) water.polygon(ring!, WATER_Y, WATER_TILE_M, holes);
  for (const [ring, ...holes] of scenery.decks) decks.polygon(ring!, DECK_Y, 4, holes);
  // First, so a pitch or a car park is drawn over the bank of a stream, and dry sand over wet.
  flats.paint(new Color(STREAM_BANK));
  for (const [ring, ...holes] of scenery.streams?.rims ?? []) flats.polygon(ring!, GROUND_Y, GRAIN_TILE_M, holes);
  for (const [ring, ...holes] of scenery.streams?.water ?? []) water.polygon(ring!, WATER_Y, WATER_TILE_M, holes);
  flats.paint(new Color(WET_SAND));
  for (const [ring, ...holes] of scenery.shore?.wet ?? []) flats.polygon(ring!, GROUND_Y, GRAIN_TILE_M, holes);
  for (const { kind, polygons } of scenery.ground ?? []) for (const [ring, ...holes] of polygons) {
    if (kind === "paving") decks.polygon(ring!, GROUND_Y, 4, holes);
    else if (kind === "grass") grass.polygon(ring!, 0.012, 8, holes);
    else {
      flats.paint(new Color(GROUND_PAINT[kind]));
      flats.polygon(ring!, GROUND_Y, GRAIN_TILE_M, holes);
      if (kind === "sand" || kind === "parking") continue;
      flats.paint(new Color("#e4e6e2"));
      addLines(ring!, flats);
    }
  }
  for (const [ring, ...holes] of scenery.shore?.foam ?? []) foam.polygon(ring!, GROUND_Y, 1, holes);
  for (const light of scenery.lights ?? []) addLight(light, solid);
  solid.paint(new Color(BANK_STONE));
  for (const bank of scenery.banks) addBank(bank, solid);
  const paint = bridgePaint(city.origin);
  for (const span of scenery.spans) addSpan(span, soften(span.colour ?? paint), solid);
  for (const fountain of scenery.fountains) addFountain(fountain, solid, spray);
  scenery.statues.forEach((statue, i) => addStatue(statue, i, solid));
  return { water, flats, foam, decks, spray };
}
