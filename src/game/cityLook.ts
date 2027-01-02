/**
 * The light and colour of each World Tour city: sky, haze, sun and the six wall colour sets. A look is
 * chosen from where the city is, so a live build and a pinned copy of one city are lit alike. Midtown,
 * Training and every other place keep today's late-afternoon look.
 */
import { FACADE_PALETTES, HAZE, SKY_TOP, type CentreLine, type FacadePalette } from "./cityMaterials";
import type { SignalStyle } from "./trafficSignals";

export interface CityLook {
  name: string;
  skyTop: string;
  skyMid: string;
  skyLow: string;
  haze: string;
  fogNear: number;
  fogFar: number;
  hemiSky: string;
  hemiGround: string;
  hemiIntensity: number;
  sunColor: string;
  sunIntensity: number;
  /** Where the sun stands relative to the car, in metres. */
  sunOffset: readonly [number, number, number];
  /** Cloud colour as "r,g,b". */
  cloud: string;
  /** Share of upper-storey windows that are lit, 0 to 1. */
  litChance: number;
  palettes: readonly FacadePalette[];
  /** Paint down the middle of two-way streets. */
  centreLine: CentreLine;
  signal: SignalStyle;
}

export const DEFAULT_LOOK: CityLook = {
  name: "Midtown Manhattan, New York",
  skyTop: SKY_TOP,
  skyMid: "#6fa6dc",
  skyLow: "#b4cbdc",
  haze: HAZE,
  fogNear: 110,
  fogFar: 620,
  hemiSky: "#d2dcec",
  hemiGround: "#b5a48e",
  hemiIntensity: 2.2,
  sunColor: "#ffe2b4",
  sunIntensity: 3.1,
  sunOffset: [45, 80, 30],
  cloud: "255,246,232",
  litChance: 0.14,
  palettes: FACADE_PALETTES,
  centreLine: "double-yellow",
  signal: "vertical",
};

/** Clear, cool lakefront light over dark steel, granite, terracotta and limestone. */
const CHICAGO: CityLook = {
  name: "The Loop, Chicago",
  skyTop: "#2f6db5",
  skyMid: "#5f9bd6",
  skyLow: "#aecbe2",
  haze: "#c8d2dc",
  fogNear: 120,
  fogFar: 640,
  hemiSky: "#cfe0f2",
  hemiGround: "#8f9298",
  hemiIntensity: 2.1,
  sunColor: "#f6f2e6",
  sunIntensity: 3.3,
  sunOffset: [60, 95, 35],
  cloud: "246,249,255",
  litChance: 0.18,
  palettes: [
    { wall: "#3b4048", trim: "#6c727b", glass: "#1b2530", lit: "#f4e3ae", storefront: "#14191f", awning: "#9a2f2a", roof: "#2f3338" },
    { wall: "#8c8f93", trim: "#b8bbbf", glass: "#25323d", lit: "#ecdfb2", storefront: "#1c262e", awning: "#245a73", roof: "#4a4d50" },
    { wall: "#b5563d", trim: "#d9a58f", glass: "#2a3540", lit: "#f5d894", storefront: "#1f2a31", awning: "#d4b45a", roof: "#563f39" },
    { wall: "#d6cdb8", trim: "#ece5d2", glass: "#2f3f4c", lit: "#f7e3a6", storefront: "#232f37", awning: "#2f5f48", roof: "#6a665e" },
    { wall: "#6e4a38", trim: "#a38573", glass: "#222d36", lit: "#f1d58c", storefront: "#191f24", awning: "#4f6f8f", roof: "#413530" },
    { wall: "#58616b", trim: "#8e98a2", glass: "#17222c", lit: "#cfe6ff", storefront: "#10171d", awning: "#8a6bb0", roof: "#373d43" },
  ],
  centreLine: "double-yellow",
  signal: "vertical",
};

/** A pale marine haze that closes in sooner, a soft white sun and pastel stucco. */
const SAN_FRANCISCO: CityLook = {
  name: "Downtown San Francisco",
  skyTop: "#6f9fcf",
  skyMid: "#a9c6df",
  skyLow: "#d6dfe4",
  haze: "#e4e2dc",
  fogNear: 70,
  fogFar: 420,
  hemiSky: "#e2e8ee",
  hemiGround: "#b9b2a6",
  hemiIntensity: 2.3,
  sunColor: "#fff4e2",
  sunIntensity: 2.6,
  sunOffset: [-40, 85, 35],
  cloud: "255,255,255",
  litChance: 0.12,
  palettes: [
    { wall: "#eadfc6", trim: "#faf3e1", glass: "#33444f", lit: "#f6e2a4", storefront: "#24323a", awning: "#b84a4a", roof: "#6a625a" },
    { wall: "#e3a9b4", trim: "#f6d7dc", glass: "#32424d", lit: "#f7e0a0", storefront: "#26343c", awning: "#3d6f86", roof: "#665a58" },
    { wall: "#a9c4de", trim: "#d6e4f1", glass: "#2c3c48", lit: "#f4e6b4", storefront: "#202e37", awning: "#c2693a", roof: "#5c6670" },
    { wall: "#f1eeea", trim: "#ffffff", glass: "#3a4a56", lit: "#f8e6ae", storefront: "#2a3841", awning: "#3f7a58", roof: "#77736e" },
    { wall: "#b2c4a4", trim: "#dbe5d0", glass: "#2e3f45", lit: "#f3e1a0", storefront: "#22313a", awning: "#a15a8a", roof: "#5f665a" },
    { wall: "#ecd48a", trim: "#f8eab8", glass: "#34444e", lit: "#f8e4a2", storefront: "#26343b", awning: "#2f5d8a", roof: "#6d6550" },
  ],
  centreLine: "double-yellow",
  signal: "vertical",
};

/** Dusk: deep blue to orange, a low warm sun, many lit windows and neon awnings. */
const SHIBUYA: CityLook = {
  name: "Shibuya, Tokyo",
  skyTop: "#1f2b5c",
  skyMid: "#6a4f8c",
  skyLow: "#f0a070",
  haze: "#c7a29f",
  fogNear: 90,
  fogFar: 520,
  hemiSky: "#a9a4cf",
  hemiGround: "#8a6f6c",
  hemiIntensity: 1.5,
  sunColor: "#ffae74",
  sunIntensity: 2.2,
  sunOffset: [70, 32, 10],
  cloud: "255,176,150",
  litChance: 0.45,
  palettes: [
    { wall: "#9a9a9c", trim: "#c4c4c6", glass: "#222b38", lit: "#ffe9a8", storefront: "#161b24", awning: "#ff3d8b", roof: "#4a4b50" },
    { wall: "#e6e4de", trim: "#f9f8f4", glass: "#2a3442", lit: "#fff0b8", storefront: "#1a202b", awning: "#27d3ff", roof: "#62636a" },
    { wall: "#7c7f86", trim: "#aaadb4", glass: "#1d2633", lit: "#ffe39a", storefront: "#12171f", awning: "#ffd23f", roof: "#3f4046" },
    { wall: "#cfd2d6", trim: "#eceef0", glass: "#283240", lit: "#ffecb0", storefront: "#181e28", awning: "#ff3d8b", roof: "#55575d" },
    { wall: "#b7b0a6", trim: "#dcd6cc", glass: "#232d3a", lit: "#ffe7a2", storefront: "#151b24", awning: "#27d3ff", roof: "#4d4c4e" },
    { wall: "#5e6269", trim: "#8f939b", glass: "#171f2b", lit: "#d2e6ff", storefront: "#0f141b", awning: "#ffd23f", roof: "#383a40" },
  ],
  centreLine: "white",
  signal: "horizontal",
};

/** The tour cities' looks, each with the centre it is chosen from (the SUGGESTED_PLACES coordinates). */
const TOUR_LOOKS: readonly { look: CityLook; lat: number; lon: number }[] = [
  { look: CHICAGO, lat: 41.8819, lon: -87.6278 },
  { look: SAN_FRANCISCO, lat: 37.7879, lon: -122.4075 },
  { look: SHIBUYA, lat: 35.6595, lon: 139.7005 },
];

/** Every look the game can draw a city with. */
export const CITY_LOOKS: readonly CityLook[] = [DEFAULT_LOOK, ...TOUR_LOOKS.map((entry) => entry.look)];

/** How close to a tour city's centre a place must be to take its look. */
export const LOOK_RADIUS_KM = 25;

function distanceKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** The look of the tour city whose centre is within 25 km of the origin, else today's look. */
export function cityLook(origin: { lat: number; lon: number }): CityLook {
  for (const entry of TOUR_LOOKS) if (distanceKm(origin, entry) <= LOOK_RADIUS_KM) return entry.look;
  return DEFAULT_LOOK;
}

/**
 * Boxes, as [south, west, north, east], where one rule holds: white paint between the directions of traffic.
 * Norway and Finland (yellow), Turkey and North Africa are left outside, and so is every place not settled.
 */
const WHITE_DASHED_BOXES: readonly (readonly [number, number, number, number])[] = [
  [49.8, -11, 61, 1.8], // Britain and Ireland
  [42, -10, 55, 30], // the middle of Europe
  [36, -10, 42, 0], // Spain and Portugal
  [37.4, 0, 42, 26], // southern Italy and Greece
  [55, 8, 57.9, 19], // Denmark and southern Sweden
  [57.9, 12.5, 60.5, 19.5], // middle Sweden
];

/** The one look of a place with European paint: today's look with white dashes down the middle. */
const EUROPEAN_PAINT: CityLook = { ...DEFAULT_LOOK, centreLine: "white-dashed" };

/** What the roads of a place are painted with: its city look, or white dashes where only today's look would apply. */
export function paintLook(origin: { lat: number; lon: number }): CityLook {
  const look = cityLook(origin);
  if (look !== DEFAULT_LOOK) return look;
  const inBox = WHITE_DASHED_BOXES.some(([south, west, north, east]) => origin.lat >= south && origin.lat <= north && origin.lon >= west && origin.lon <= east);
  return inBox ? EUROPEAN_PAINT : look;
}
