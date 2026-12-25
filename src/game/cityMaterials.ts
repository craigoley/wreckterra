/**
 * Procedural materials for the city: facades with window grids and storefront bands, asphalt with
 * lane markings, sidewalk slabs and grass. Everything is drawn into small canvases at start-up, so
 * the game ships no image files and every texture is original to this repository.
 */
import { BackSide, CanvasTexture, Color, LinearMipmapLinearFilter, MeshBasicMaterial, MeshLambertMaterial, RepeatWrapping, SRGBColorSpace, SphereGeometry, type Texture } from "three";

export interface FacadePalette {
  wall: string;
  trim: string;
  glass: string;
  lit: string;
  storefront: string;
  awning: string;
  roof: string;
}

/** What the painter needs of a city's look. cityLook.ts's CityLook satisfies it, so this module imports nothing back from there. */
export interface MaterialLook {
  skyTop: string;
  skyMid: string;
  skyLow: string;
  haze: string;
  cloud: string;
  litChance: number;
  palettes: readonly FacadePalette[];
}

export const FACADE_PALETTES: readonly FacadePalette[] = [
  { wall: "#b9a58c", trim: "#d8cbb4", glass: "#2a3a48", lit: "#f1d38a", storefront: "#1d2a33", awning: "#8a2f2f", roof: "#59534d" },
  { wall: "#8f8a86", trim: "#b6b1ab", glass: "#27353f", lit: "#e9d9a6", storefront: "#202d36", awning: "#2f5d73", roof: "#4c4b4a" },
  { wall: "#a0554a", trim: "#c9a79a", glass: "#2b3640", lit: "#f3d792", storefront: "#1e2a31", awning: "#d8c27a", roof: "#524845" },
  { wall: "#6e7f8c", trim: "#a5b3bd", glass: "#1f2d38", lit: "#d9ecff", storefront: "#162129", awning: "#c4572f", roof: "#454c52" },
  { wall: "#c9bfae", trim: "#e5dcca", glass: "#33424d", lit: "#f6df9c", storefront: "#26343c", awning: "#3d6b4f", roof: "#5e5a54" },
  { wall: "#5d6168", trim: "#8c9199", glass: "#1a252e", lit: "#bfe1ff", storefront: "#12191f", awning: "#9b7bb1", roof: "#3f4347" },
];

/** Metres of wall one texture tile covers: four window bays wide, four storeys tall, so lit windows do not line up. */
export const BAY_WIDTH_M = 3.2;
export const TILE_WIDTH_M = BAY_WIDTH_M * 4;
export const FLOOR_HEIGHT_M = 3.2;
export const TILE_HEIGHT_M = FLOOR_HEIGHT_M * 4;
/** Height of the storefront band at street level. */
export const GROUND_FLOOR_M = 4.5;

/** Stable variety from a building id, so the same building always gets the same look. */
export function facadeVariant(id: number, count: number = FACADE_PALETTES.length): number {
  let h = Math.imul(Math.abs(Math.trunc(id)) + 1, 0x9e3779b1) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  return (h >>> 8) % count;
}

function noise(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeCanvas(width: number, height: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("A 2D canvas is needed to draw the city materials.");
  return [canvas, ctx];
}

function finish(canvas: HTMLCanvasElement, repeat = true): Texture {
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  if (repeat) { texture.wrapS = RepeatWrapping; texture.wrapT = RepeatWrapping; }
  texture.anisotropy = 4;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  return texture;
}

function speckle(ctx: CanvasRenderingContext2D, w: number, h: number, rng: () => number, amount: number, alpha: number): void {
  for (let i = 0; i < amount; i += 1) {
    ctx.fillStyle = rng() < 0.5 ? `rgba(0,0,0,${alpha})` : `rgba(255,255,255,${alpha})`;
    ctx.fillRect(rng() * w, rng() * h, 1 + rng() * 2, 1 + rng() * 2);
  }
}

/** Upper storeys: a wall of windows, no two rows alike. Tile is TILE_WIDTH_M by TILE_HEIGHT_M. */
export function makeUpperFacade(p: FacadePalette, seed: number, litChance = 0.14): Texture {
  const [canvas, ctx] = makeCanvas(512, 512);
  const rng = noise(seed);
  const bay = 128;
  ctx.fillStyle = p.wall;
  ctx.fillRect(0, 0, 512, 512);
  speckle(ctx, 512, 512, rng, 2600, 0.05);
  for (let floor = 0; floor < 4; floor += 1) {
    const top = floor * bay;
    // A string course, and the line of shade under it.
    ctx.fillStyle = p.trim;
    ctx.fillRect(0, top, 512, 6);
    ctx.fillStyle = "rgba(0,0,0,0.28)";
    ctx.fillRect(0, top + 6, 512, 4);
    for (let i = 0; i < 4; i += 1) {
      const x = i * bay + 28;
      const y = top + 27;
      ctx.fillStyle = "rgba(0,0,0,0.3)";
      ctx.fillRect(x - 3, y - 2, 82, 86);
      ctx.fillStyle = p.trim;
      ctx.fillRect(x - 5, y - 5, 82, 84);
      const lit = rng() < litChance;
      const glass = ctx.createLinearGradient(x, y, x + 40, y + 76);
      // Unlit glass mirrors the sky: brighter at the top, each pane a little different.
      const mirror = 0.55 + rng() * 0.45;
      glass.addColorStop(0, lit ? p.lit : `rgb(${Math.round(150 * mirror)},${Math.round(186 * mirror)},${Math.round(214 * mirror)})`);
      glass.addColorStop(0.55, lit ? "#d9b366" : p.glass);
      glass.addColorStop(1, lit ? "#a57c3c" : p.glass);
      ctx.fillStyle = glass;
      ctx.fillRect(x, y, 72, 76);
      if (rng() < 0.45) {
        // A blind, drawn part of the way down.
        ctx.fillStyle = lit ? "rgba(255,240,205,0.75)" : "rgba(196,190,176,0.6)";
        ctx.fillRect(x, y, 72, 12 + rng() * 34);
      }
      ctx.fillStyle = "rgba(0,0,0,0.5)";
      ctx.fillRect(x, y, 72, 4);
      ctx.fillRect(x + 35, y, 3, 76);
      ctx.fillRect(x, y + 35, 72, 3);
      ctx.fillStyle = p.trim;
      ctx.fillRect(x - 8, y + 77, 88, 6);
      ctx.fillStyle = "rgba(0,0,0,0.25)";
      ctx.fillRect(x - 6, y + 83, 86, 4);
      if (rng() < 0.12) {
        // An air conditioner on the sill.
        ctx.fillStyle = "#8d9297";
        ctx.fillRect(x + 20, y + 52, 36, 26);
        ctx.fillStyle = "rgba(0,0,0,0.45)";
        for (let k = 0; k < 4; k += 1) ctx.fillRect(x + 23, y + 56 + k * 5, 30, 2);
      }
    }
  }
  return finish(canvas);
}

const SIGNS = ["#e4574a", "#f2b13c", "#49a7c9", "#e9ecdf", "#66b36a", "#d77bb0"];

/** Street level: shop fronts with awnings, signs, doors and lit displays. Tile is TILE_WIDTH_M by GROUND_FLOOR_M. */
export function makeGroundFacade(p: FacadePalette, seed: number): Texture {
  const [canvas, ctx] = makeCanvas(512, 180);
  const rng = noise(seed ^ 0x5bd1e995);
  ctx.fillStyle = p.storefront;
  ctx.fillRect(0, 0, 512, 180);
  speckle(ctx, 512, 180, rng, 600, 0.06);
  ctx.fillStyle = p.trim;
  ctx.fillRect(0, 0, 512, 9);
  for (let shop = 0; shop < 2; shop += 1) {
    const x = shop * 256;
    ctx.fillStyle = shop === 0 ? p.awning : SIGNS[Math.floor(rng() * SIGNS.length)]!;
    ctx.fillRect(x + 6, 40, 244, 26);
    ctx.fillStyle = "rgba(255,255,255,0.22)";
    for (let k = 0; k < 244; k += 28) ctx.fillRect(x + 6 + k, 40, 14, 26);
    ctx.fillStyle = "rgba(0,0,0,0.4)";
    ctx.fillRect(x + 6, 66, 244, 6);
    // The sign: blocks of light that read as lettering from the street.
    ctx.fillStyle = "#14181b";
    ctx.fillRect(x + 40, 13, 176, 24);
    ctx.fillStyle = SIGNS[Math.floor(rng() * SIGNS.length)]!;
    for (let at = x + 50; at < x + 200;) { const w = 6 + rng() * 14; ctx.fillRect(at, 19, w, 12); at += w + 5; }
    const glass = ctx.createLinearGradient(0, 72, 0, 168);
    const open = rng() < 0.7;
    glass.addColorStop(0, open ? "#f3d9a0" : "#7f9db0");
    glass.addColorStop(1, open ? "#8f6a3a" : "#263844");
    ctx.fillStyle = glass;
    ctx.fillRect(x + 12, 72, 150, 94);
    ctx.fillRect(x + 184, 72, 56, 104);
    ctx.fillStyle = "rgba(10,14,18,0.55)";
    for (let at = x + 20; at < x + 150; at += 18 + rng() * 14) { const h = 18 + rng() * 34; ctx.fillRect(at, 166 - h, 9 + rng() * 8, h); }
    ctx.fillStyle = p.trim;
    for (const bar of [x + 60, x + 110, x + 168, x + 178, x + 242]) ctx.fillRect(bar, 72, 5, 108);
    ctx.fillStyle = "#e8e2cf";
    ctx.fillRect(x + 228, 122, 4, 14);
  }
  // Grime where the wall meets the sidewalk.
  const grime = ctx.createLinearGradient(0, 140, 0, 180);
  grime.addColorStop(0, "rgba(0,0,0,0)");
  grime.addColorStop(1, "rgba(0,0,0,0.5)");
  ctx.fillStyle = grime;
  ctx.fillRect(0, 140, 512, 40);
  return finish(canvas);
}

/** Asphalt across the road (u: 0..1) with markings along it; v repeats every ROAD_TILE_M. */
export const ROAD_TILE_M = 12;
const ASPHALT = "#67686a";
export function makeRoadTexture(lanes: number, oneway: boolean): Texture {
  const [canvas, ctx] = makeCanvas(256, 256);
  const rng = noise(lanes * 31 + (oneway ? 7 : 0));
  ctx.fillStyle = ASPHALT;
  ctx.fillRect(0, 0, 256, 256);
  speckle(ctx, 256, 256, rng, 2400, 0.07);
  // Darker where tyres run, then tar over old cracks.
  const total = Math.max(1, lanes);
  for (let lane = 0; lane < total; lane += 1) {
    for (const side of [0.28, 0.72]) {
      const x = ((lane + side) / total) * 256;
      const w = 40 / total;
      const worn = ctx.createLinearGradient(x - w, 0, x + w, 0);
      worn.addColorStop(0, "rgba(0,0,0,0)");
      worn.addColorStop(0.5, "rgba(0,0,0,0.11)");
      worn.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = worn;
      ctx.fillRect(x - w, 0, w * 2, 256);
    }
  }
  ctx.strokeStyle = "rgba(30,30,32,0.5)";
  ctx.lineWidth = 1.5;
  for (let i = 0; i < 3; i += 1) {
    let x = rng() * 256;
    let y = 20 + rng() * 60;
    ctx.beginPath();
    ctx.moveTo(x, y);
    for (let k = 0; k < 7; k += 1) { x += (rng() - 0.5) * 26; y += 8 + rng() * 14; ctx.lineTo(x, y); }
    ctx.stroke();
  }
  ctx.fillStyle = "#d9d9cf";
  ctx.fillRect(7, 0, 4, 256);
  ctx.fillRect(245, 0, 4, 256);
  const dividers = Math.max(1, lanes) - 1;
  for (let i = 1; i <= dividers; i += 1) {
    const x = Math.round((256 * i) / (dividers + 1));
    const centre = !oneway && i === Math.ceil(dividers / 2) && dividers % 2 === 1;
    if (centre) {
      ctx.fillStyle = "#e0b43a";
      ctx.fillRect(x - 5, 0, 3, 256);
      ctx.fillRect(x + 2, 0, 3, 256);
    } else {
      ctx.fillStyle = "#d9d9cf";
      for (let y = 0; y < 256; y += 85) ctx.fillRect(x - 2, y, 4, 48);
    }
  }
  return finish(canvas);
}

export function makeSidewalkTexture(): Texture {
  const [canvas, ctx] = makeCanvas(128, 128);
  const rng = noise(99);
  ctx.fillStyle = "#9a9a94";
  ctx.fillRect(0, 0, 128, 128);
  speckle(ctx, 128, 128, rng, 700, 0.07);
  ctx.strokeStyle = "rgba(40,40,40,0.5)";
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, 126, 126);
  return finish(canvas);
}

export function makeGrassTexture(): Texture {
  const [canvas, ctx] = makeCanvas(128, 128);
  const rng = noise(7);
  ctx.fillStyle = "#4f7a3e";
  ctx.fillRect(0, 0, 128, 128);
  for (let i = 0; i < 900; i += 1) {
    ctx.fillStyle = `hsl(${88 + rng() * 30},${35 + rng() * 25}%,${28 + rng() * 22}%)`;
    ctx.fillRect(rng() * 128, rng() * 128, 2, 3);
  }
  return finish(canvas);
}

export interface CityMaterials {
  upper: MeshLambertMaterial[];
  ground: MeshLambertMaterial[];
  roof: MeshLambertMaterial[];
  /** Road material for a lane count and direction, drawn on first use. */
  road(lanes: number, oneway: boolean): MeshLambertMaterial;
  junction: MeshLambertMaterial;
  /** White road paint for the crosswalks. */
  paint: MeshLambertMaterial;
  sidewalk: MeshLambertMaterial;
  /** The soft dark patch under a car, which stays when shadows are off. */
  contact: MeshBasicMaterial;
  grass: MeshLambertMaterial;
  base: MeshLambertMaterial;
  sky: MeshBasicMaterial;
  dispose(): void;
}

/** Fog and sky colours shared by the scene so the horizon blends into the haze. */
export const HAZE = "#dccfbd";
export const SKY_TOP = "#3f7cc4";

export function roadKey(lanes: number, oneway: boolean): string {
  return `${Math.max(1, lanes)}-${oneway ? 1 : 0}`;
}

export function createCityMaterials(look?: MaterialLook): CityMaterials {
  const textures: Texture[] = [];
  const keep = <T extends Texture>(t: T): T => { textures.push(t); return t; };
  const palettes = look?.palettes ?? FACADE_PALETTES;
  const upper = palettes.map((p, i) => new MeshLambertMaterial({ map: keep(makeUpperFacade(p, i + 1, look?.litChance)) }));
  const ground = palettes.map((p, i) => new MeshLambertMaterial({ map: keep(makeGroundFacade(p, i + 1)) }));
  const roof = palettes.map((p) => new MeshLambertMaterial({ color: new Color(p.roof) }));
  const roads = new Map<string, MeshLambertMaterial>();
  const road = (lanes: number, oneway: boolean): MeshLambertMaterial => {
    const key = roadKey(lanes, oneway);
    let material = roads.get(key);
    if (!material) {
      material = new MeshLambertMaterial({ map: keep(makeRoadTexture(Math.max(1, lanes), oneway)), polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
      roads.set(key, material);
    }
    return material;
  };
  const junction = new MeshLambertMaterial({ color: ASPHALT, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
  const paint = new MeshLambertMaterial({ color: "#d6d5ca", polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 });
  const contact = new MeshBasicMaterial({ map: keep(makeContactTexture()), transparent: true, depthWrite: false, color: "#000000", fog: false });
  const sidewalk = new MeshLambertMaterial({ map: keep(makeSidewalkTexture()) });
  const grass = new MeshLambertMaterial({ map: keep(makeGrassTexture()), polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
  const base = new MeshLambertMaterial({ color: "#6d706b" });
  const sky = new MeshBasicMaterial({ map: keep(makeSkyTexture(look)), side: BackSide, fog: false, depthWrite: false });
  const fixed = [...upper, ...ground, ...roof, junction, paint, contact, sidewalk, grass, base, sky];
  return { upper, ground, roof, road, junction, paint, contact, sidewalk, grass, base, sky, dispose() { for (const t of textures) t.dispose(); for (const m of [...fixed, ...roads.values()]) m.dispose(); } };
}

/** The dome the sky is painted on. */
export function createSkyGeometry(): SphereGeometry {
  return new SphereGeometry(700, 32, 16);
}

const DEFAULT_CLOUD = "255,246,232";
/** Midtown's cloud fades to this slightly deeper tone at its transparent edge; kept exactly as before. */
const DEFAULT_CLOUD_EDGE = "255,240,222";

/** Late afternoon: deep blue overhead, warm haze at the horizon to match the fog, and banks of cloud. */
function makeSkyTexture(look?: MaterialLook): Texture {
  const { skyTop, skyMid, skyLow, haze, cloud } = look ?? { skyTop: SKY_TOP, skyMid: "#6fa6dc", skyLow: "#b4cbdc", haze: HAZE, cloud: DEFAULT_CLOUD };
  const [canvas, ctx] = makeCanvas(1024, 512);
  const rng = noise(404);
  const sky = ctx.createLinearGradient(0, 0, 0, 256);
  sky.addColorStop(0, skyTop);
  sky.addColorStop(0.6, skyMid);
  sky.addColorStop(0.88, skyLow);
  sky.addColorStop(1, haze);
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, 1024, 256);
  ctx.fillStyle = haze;
  ctx.fillRect(0, 256, 1024, 256);
  for (let bank = 0; bank < 15; bank += 1) {
    const x = rng() * 1024;
    const y = 120 + rng() * 105;
    const wide = 40 + rng() * 80;
    for (let i = 0; i < 26; i += 1) {
      const px = x + (rng() - 0.5) * wide * 2;
      const py = y - rng() * wide * 0.22;
      const radius = 6 + rng() * wide * 0.2;
      // Wrapped at the seam, so no cloud is cut in half.
      for (const shift of [-1024, 0, 1024]) {
        const puff = ctx.createRadialGradient(px + shift, py, 0, px + shift, py, radius);
        puff.addColorStop(0, `rgba(${cloud},0.34)`);
        puff.addColorStop(1, `rgba(${cloud === DEFAULT_CLOUD ? DEFAULT_CLOUD_EDGE : cloud},0)`);
        ctx.fillStyle = puff;
        ctx.fillRect(px + shift - radius, py - radius, radius * 2, radius * 2);
      }
    }
  }
  return finish(canvas, false);
}

function makeContactTexture(): Texture {
  const [canvas, ctx] = makeCanvas(64, 64);
  ctx.save();
  ctx.translate(32, 32);
  const patch = ctx.createRadialGradient(0, 0, 0, 0, 0, 31);
  patch.addColorStop(0, "rgba(255,255,255,0.75)");
  patch.addColorStop(0.45, "rgba(255,255,255,0.5)");
  patch.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = patch;
  ctx.fillRect(-32, -32, 64, 64);
  ctx.restore();
  return finish(canvas, false);
}
