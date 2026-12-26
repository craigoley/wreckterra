/**
 * How to draw a building. What the map says always wins (building-look.ts). Where it says nothing, the style comes
 * from the building's size and use and from the part of the world it stands in, and it depends only on the building's
 * id, so a place looks the same on every visit.
 */
import { Color, SRGBColorSpace } from "three";
import type { BuildingUse, RoofShape, Skin } from "../maps/building-look";
import type { Building } from "../maps/city-compiler";
import type { CityLook } from "./cityLook";
import { DEFAULT_LOOK } from "./cityLook";
import { facadeVariant, WALL_KINDS } from "./cityMaterials";

/** A wall from one of the pictures, or bare wall. */
export type WallKind = (typeof WALL_KINDS)[number] | "plain";

export interface BuildingStyle {
  wall: Color;
  roof: Color;
  walls: WallKind;
  /** What stands at street level. */
  street: "shops" | "doors" | "none";
  shape: RoofShape;
  /** Storeys taller than usual. */
  lofty?: true;
}

/** How a part of the world builds where the map does not say. */
interface RegionStyle {
  /** Small houses: walls, roof coverings and roof shapes. A shape listed twice is twice as common. */
  walls: readonly string[];
  roofs: readonly string[];
  shapes: readonly RoofShape[];
  /** Blocks along a street. Without these a block takes the colours of the city's look. */
  blocks?: readonly string[];
  /** Roof shapes of blocks up to BLOCK_ROOF_MAX_M tall; taller ones are flat. */
  tops?: readonly RoofShape[];
}

const REGION = {
  northAmerica: { walls: ["#e9e5da", "#c9d3d6", "#d8cbb0", "#a9b8a4", "#a86a56", "#b7a48c"], roofs: ["#5a5550", "#6c6259", "#4b4e52", "#77675a"], shapes: ["gabled", "gabled", "hipped"] },
  southwest: { walls: ["#d9bf98", "#c99f76", "#e6d6ba", "#cfae8a", "#e9e0cf", "#b98a68"], roofs: ["#a9998a", "#b9ac9a", "#8d7f72"], shapes: ["flat", "flat", "gabled"], blocks: ["#dcc7a4", "#c9a27c", "#e6dbc6", "#b9947a"] },
  britain: { walls: ["#a8654e", "#b87a64", "#c9b79a", "#e4dccb", "#9a5f4d", "#bfa98a"], roofs: ["#59606a", "#6b4a40", "#4d535b"], shapes: ["gabled", "gabled", "hipped"], blocks: ["#d8c9a8", "#b07560", "#e5dcc8", "#c2b296", "#a3654f", "#bdb7ab"], tops: ["gabled", "flat", "hipped"] },
  france: { walls: ["#efe6d2", "#e3d3b2", "#d9c9aa", "#f0eadc", "#d6bf98"], roofs: ["#6b7078", "#7a5040", "#5b616b"], shapes: ["gabled", "hipped", "gabled"], blocks: ["#e9dcc0", "#e0d0b0", "#efe6d0", "#d8c8a8", "#e6d8bd"], tops: ["mansard", "mansard", "hipped"] },
  northEurope: { walls: ["#e8dfcb", "#dcc9a0", "#c4694f", "#d9d5cc", "#e5d3b5", "#b0664f"], roofs: ["#a3523c", "#5c5b5e", "#8f4837"], shapes: ["gabled", "gabled", "hipped"], blocks: ["#e6d9b8", "#dcc7a0", "#d9b79a", "#cfd3c4", "#e9e2d2", "#c98a6a"], tops: ["gabled", "gabled", "hipped"] },
  mediterranean: { walls: ["#efe2c6", "#e3bf8f", "#f2eadb", "#d99a72", "#e8cfa4", "#dcae7e"], roofs: ["#b8653f", "#a85a3a", "#c4774d"], shapes: ["hipped", "gabled", "gabled"], blocks: ["#ecd9b4", "#e0b98c", "#f0e6d2", "#dba883", "#e6c79a"], tops: ["hipped", "gabled", "flat"] },
  eastAsia: { walls: ["#dcd6c8", "#c9c2b4", "#b8a88f", "#e8e5de", "#9f9484", "#cfc9c0"], roofs: ["#454c56", "#565c64", "#6a5348"], shapes: ["gabled", "hipped", "flat"], blocks: ["#d9d6cf", "#c4c0b8", "#e6e4de", "#b3aea4", "#cdbfa8", "#a9abad"] },
  warm: { walls: ["#e6cfa6", "#d8b48a", "#efe6d2", "#c79a78", "#a9c0c4", "#d9c8b0"], roofs: ["#9a6a50", "#8d8f92", "#a89a88"], shapes: ["flat", "gabled", "hipped"], blocks: ["#ddd2bc", "#cfb894", "#e8e2d4", "#b9b6ae", "#d3a987"] },
  dry: { walls: ["#e2cfa9", "#d3b98f", "#ece2cd", "#c8aa82", "#dcc7a2", "#efe8da"], roofs: ["#c0ad8c", "#b09f84", "#cdbfa5"], shapes: ["flat"], blocks: ["#e2d2b0", "#d2bb94", "#ebe2cf", "#c9b08a"] },
} satisfies Record<string, RegionStyle>;

/** [south, west, north, east]; the first box that holds the place decides. Coarse on purpose. */
const REGIONS: readonly (readonly [number, number, number, number, RegionStyle])[] = [
  [28, -118, 37.5, -102, REGION.southwest],
  [24, -170, 75, -50, REGION.northAmerica],
  [49.8, -11, 61, 1.8, REGION.britain],
  [45, -5, 51.1, 7, REGION.france],
  [34, -10, 45.5, 30, REGION.mediterranean],
  [45.5, -5, 72, 60, REGION.northEurope],
  [20, 100, 54, 150, REGION.eastAsia],
  [12, -18, 37, 75, REGION.dry],
  [-48, 110, -10, 180, REGION.northAmerica],
];

export function regionStyle(origin: { lat: number; lon: number }): RegionStyle {
  for (const [south, west, north, east, style] of REGIONS) {
    if (origin.lat >= south && origin.lat <= north && origin.lon >= west && origin.lon <= east) return style;
  }
  return REGION.warm;
}

/** A map colour taken as given would glare or vanish in the game's light, so it keeps its hue and gives up extremes. */
export function soften(hex: string, into = new Color()): Color {
  into.set(hex);
  const hsl = { h: 0, s: 0, l: 0 };
  into.getHSL(hsl, SRGBColorSpace);
  return into.setHSL(hsl.h, Math.min(hsl.s, 0.52), Math.min(0.87, Math.max(0.33, hsl.l)), SRGBColorSpace);
}

export function footprintArea(ring: readonly (readonly [number, number])[]): number {
  let twice = 0;
  ring.forEach((a, i) => { const b = ring[(i + 1) % ring.length]!; twice += a[0] * b[1] - b[0] * a[1]; });
  return Math.abs(twice) / 2;
}

const HOME_MAX_M2 = 320;
const HOME_MAX_M = 10;
const TOWER_M = 70;

/** What a building most likely is, from its size, when the map does not say. */
export function likelyUse(area: number, height: number): BuildingUse {
  if (area < 28 && height < 6) return "shed";
  if (height <= HOME_MAX_M && area <= HOME_MAX_M2) return "house";
  if (height <= 12 && area > 1500) return "industrial";
  if (height > TOWER_M) return "office";
  return height <= 7 ? "shop" : "apartments";
}

/** Steel bridges are grey-green unless the map gives their colour, or their city paints them all alike. */
export function bridgePaint(origin: { lat: number; lon: number }): string {
  const pittsburgh = Math.abs(origin.lat - 40.44) < 0.12 && Math.abs(origin.lon + 79.99) < 0.16;
  return pittsburgh ? "#e3ae2c" : "#7c8a8a";
}

const pick = <T,>(list: readonly T[], id: number, salt: number): T => list[facadeVariant(id + salt, list.length)]!;

/** Blocks taller than this have flat roofs in every region. */
const BLOCK_ROOF_MAX_M = 30;
const BLOCK_ROOF_MAX_M2 = 900;

/** The legs of an arch, minarets and other narrow pieces of a monument have no windows. */
const MONUMENT_WINDOWS_M = 25;

export function buildingStyle(b: Building, look: CityLook, region: RegionStyle, skin: Skin = b.look ?? {}, piece?: { from: number; across: number }): BuildingStyle {
  const area = footprintArea(b.footprint);
  let use = b.look?.use ?? likelyUse(area, b.height);
  // Mappers use "house" for terraces and mansion blocks too; a tall one is a block of flats to the eye.
  if (use === "house" && b.height > 16) use = "apartments";
  const grand = use === "worship" || use === "monument";
  const palette = pick(look.palettes, b.id, 0);
  const small = use === "house" || use === "shed" || b.height <= HOME_MAX_M;
  // A World Tour city keeps the colours of its own look.
  const tour = look !== DEFAULT_LOOK;
  const mapped = skin.wall ?? b.look?.wall;
  const glass = Boolean(skin.glass) || (!mapped && use === "office" && b.height > 45 && facadeVariant(b.id + 5, 10) < 6);
  const usual = (): string => {
    if (glass) return pick(["#9fb1bd", "#7f919e", "#b4bcc0", "#5e6c78"], b.id, 3);
    if (use === "industrial" || use === "shed") return pick(["#b9bcbd", "#a7afb5", "#c6bda9", "#8f9ca3"], b.id, 2);
    if (grand) return pick(["#d3c6aa", "#c8bda6", "#ddd3bd"], b.id, 8);
    if (tour) return palette.wall;
    if (use === "civic") return pick(["#cfc4ae", "#bdb29d", "#c9b08d", "#a3705a"], b.id, 8);
    return small ? pick(region.walls, b.id, 1) : region.blocks ? pick(region.blocks, b.id, 1) : palette.wall;
  };
  const wall = soften(mapped ?? usual());
  // Neighbours with the same paint still differ a little.
  if (!mapped) wall.multiplyScalar(0.9 + facadeVariant(b.id + 4, 8) * 0.025);
  const pitchedBlock = !tour && region.tops && !glass && (use === "apartments" || use === "shop" || use === "office" || use === "civic") && b.height <= BLOCK_ROOF_MAX_M && area <= BLOCK_ROOF_MAX_M2;
  const usualShape = (): RoofShape => {
    if (use === "worship") return b.height < 40 ? "gabled" : "flat";
    if ((use === "house" || (use === "shed" && area < 80)) && b.height <= 16) return pick(region.shapes, b.id, 6);
    return pitchedBlock ? pick(region.tops!, b.id, 6) : "flat";
  };
  const shape = skin.shape ?? b.look?.shape ?? usualShape();
  const roof = soften(skin.roof ?? b.look?.roof ?? (use === "house" || use === "worship" || pitchedBlock ? pick(region.roofs, b.id, 7) : palette.roof));
  const walls: WallKind = glass ? "glass" : piece && use === "monument" && (piece.from >= 1 || piece.across < MONUMENT_WINDOWS_M) ? "plain" : grand ? "arched" : use === "industrial" || use === "shed" ? "panel" : use === "house" || (small && use === "shop") ? "home" : "stone";
  const street = grand || use === "industrial" || use === "shed" ? "none" : use === "house" || use === "civic" ? "doors" : "shops";
  // Town halls, libraries and ministries have high rooms; a tall one is an office block to the eye.
  const lofty = use === "civic" && !glass && b.height <= 35;
  return { wall, roof, walls, street, shape, ...(lofty ? { lofty: true as const } : {}) };
}
