/**
 * What the map says about how a building looks: its use, colours, material, roof and the parts it is made of.
 * Pure and free of three.js, so the city compiler can call it under Node and in the build worker.
 *
 * INVARIANT look-only: nothing here changes a footprint or a height the simulation reads. A look holds only what the
 * map states. What to draw where the map is silent is the renderer's choice (src/game/buildingStyle.ts).
 */
import type { Vec2 } from "./city-compiler";

export const ROOF_SHAPES = ["flat", "gabled", "hipped", "pyramidal", "skillion", "round", "gambrel", "mansard", "dome", "onion"] as const;
export type RoofShape = (typeof ROOF_SHAPES)[number];

/** Broad kinds of building, enough to choose walls and a roof from. */
export const BUILDING_USES = ["house", "apartments", "office", "shop", "industrial", "civic", "worship", "monument", "shed"] as const;
export type BuildingUse = (typeof BUILDING_USES)[number];

export interface Skin {
  /** Wall colour as #rrggbb. */
  wall?: string;
  /** Roof colour as #rrggbb. */
  roof?: string;
  /** Walls of glass or metal panels rather than masonry with windows in it. */
  glass?: true;
  shape?: RoofShape;
  /** Height of the roof itself, in metres; it is part of the building's height, not on top of it. */
  rise?: number;
  /** The compass direction, in degrees, that a one-slope roof falls towards. */
  fall?: number;
  /** The ridge runs across the building's long side rather than along it. */
  across?: true;
}

/** One mapped piece of a building, such as a tower on its base. */
export interface BuildingPart extends Skin {
  ring: Vec2[];
  /** Height above ground where the piece starts and ends. */
  from: number;
  to: number;
}

export interface BuildingLook extends Skin {
  use?: BuildingUse;
  /** Pieces to draw. With `whole`, they replace the plain body; without it they stand on it. */
  parts?: BuildingPart[];
  whole?: true;
}

/**
 * Every CSS colour name, plus names mappers use beside them. The ones seen most on buildings are toned to what such a wall
 * looks like in daylight; the others are the CSS values.
 */
const NAMED: Record<string, string> = {
  white: "#ffffff", ivory: "#fffff0", beige: "#f5f5dc", cream: "#f3e9d0", linen: "#faf0e6", wheat: "#f5deb3", tan: "#d2b48c", khaki: "#c3b091",
  yellow: "#e8c94a", gold: "#c9a227", orange: "#d98a3d", salmon: "#e59a85", pink: "#e8b4b8", red: "#a63d32", darkred: "#7a2620", maroon: "#6b2a26", brick: "#9c4f3f",
  brown: "#7b5138", saddlebrown: "#7a4a2a", sienna: "#9a5a3a", chocolate: "#8a4f2a", darkbrown: "#4d3426", sandybrown: "#d8a56c", burlywood: "#d2b48c", rosybrown: "#b48a86",
  black: "#26282a", dimgray: "#696969", dimgrey: "#696969", gray: "#808080", grey: "#808080", darkgray: "#8f8f8f", darkgrey: "#8f8f8f", silver: "#b8bcc0",
  lightgray: "#cfcfcf", lightgrey: "#cfcfcf", gainsboro: "#dcdcdc", whitesmoke: "#f0f0f0", slategray: "#708090", slategrey: "#708090", lightslategray: "#778899", darkslategray: "#3f5253",
  blue: "#4a6d9c", darkblue: "#2b3f66", navy: "#2a3658", lightblue: "#a9c6d8", steelblue: "#5b84a8", skyblue: "#94bcd2", teal: "#3d7c7c", turquoise: "#5aa8a0",
  green: "#4f7d55", darkgreen: "#4f8068", lightgreen: "#a8c89a", olive: "#7a7a45", purple: "#77527d", terracotta: "#b9603f",
  lightbrown: "#b08d6a", darkbeige: "#cdbb96", offwhite: "#f4f0e6", sand: "#d9c6a0",
  aliceblue: "#f0f8ff", antiquewhite: "#faebd7", aqua: "#00ffff", aquamarine: "#7fffd4", azure: "#f0ffff", bisque: "#ffe4c4", blanchedalmond: "#ffebcd", blueviolet: "#8a2be2", cadetblue: "#5f9ea0",
  coral: "#ff7f50", cornflowerblue: "#6495ed", cornsilk: "#fff8dc", crimson: "#dc143c", cyan: "#00ffff", darkcyan: "#008b8b", darkgoldenrod: "#b8860b", darkkhaki: "#bdb76b", darkmagenta: "#8b008b",
  darkolivegreen: "#556b2f", darkorange: "#ff8c00", darkorchid: "#9932cc", darksalmon: "#e9967a", darkseagreen: "#8fbc8f", darkslateblue: "#483d8b", darkslategrey: "#3f5253", darkturquoise: "#00ced1", darkviolet: "#9400d3",
  deeppink: "#ff1493", deepskyblue: "#00bfff", dodgerblue: "#1e90ff", firebrick: "#b22222", floralwhite: "#fffaf0", forestgreen: "#228b22", fuchsia: "#ff00ff", ghostwhite: "#f8f8ff", goldenrod: "#daa520",
  greenyellow: "#adff2f", honeydew: "#f0fff0", hotpink: "#ff69b4", indianred: "#cd5c5c", indigo: "#4b0082", lavender: "#e6e6fa", lavenderblush: "#fff0f5", lawngreen: "#7cfc00", lemonchiffon: "#fffacd",
  lightcoral: "#f08080", lightcyan: "#e0ffff", lightgoldenrodyellow: "#fafad2", lightpink: "#ffb6c1", lightsalmon: "#ffa07a", lightseagreen: "#20b2aa", lightslategrey: "#778899", lightsteelblue: "#b0c4de", lightyellow: "#ffffe0",
  lime: "#00ff00", limegreen: "#32cd32", magenta: "#ff00ff", mediumaquamarine: "#66cdaa", mediumblue: "#0000cd", mediumorchid: "#ba55d3", mediumpurple: "#9370db", mediumseagreen: "#3cb371", mediumslateblue: "#7b68ee",
  mediumspringgreen: "#00fa9a", mediumturquoise: "#48d1cc", mediumvioletred: "#c71585", midnightblue: "#191970", mintcream: "#f5fffa", mistyrose: "#ffe4e1", moccasin: "#ffe4b5", navajowhite: "#ffdead", oldlace: "#fdf5e6",
  olivedrab: "#6b8e23", orangered: "#ff4500", orchid: "#da70d6", palegoldenrod: "#eee8aa", palegreen: "#98fb98", paleturquoise: "#afeeee", palevioletred: "#db7093", papayawhip: "#ffefd5", peachpuff: "#ffdab9",
  peru: "#cd853f", plum: "#dda0dd", powderblue: "#b0e0e6", rebeccapurple: "#663399", royalblue: "#4169e1", seagreen: "#2e8b57", seashell: "#fff5ee", slateblue: "#6a5acd", snow: "#fffafa",
  springgreen: "#00ff7f", thistle: "#d8bfd8", tomato: "#ff6347", violet: "#ee82ee", yellowgreen: "#9acd32",
};

/** The colour a material has when the map gives the material and no colour. */
const MATERIAL_WALLS: Record<string, string> = {
  brick: "#9c5a45", stone: "#c4b8a2", limestone: "#d3c8b0", sandstone: "#cba981", marble: "#e6e2d8", granite: "#9a9590", concrete: "#b3aea5", cement_block: "#a8a59e",
  cement: "#a8a59e", tiles: "#c9bfae", tile: "#c9bfae", plaster: "#e3d9c6", plastered: "#e3d9c6", render: "#e3d9c6", stucco: "#e3d9c6", wood: "#a98259", timber_framing: "#e8dfca", glass: "#8fa8b8", mirror: "#9db4c2", metal: "#9aa2a8", steel: "#9aa2a8", metal_plates: "#9aa2a8", vinyl: "#e4e2da", clay: "#c48b63", adobe: "#c99a6c",
};
const MATERIAL_ROOFS: Record<string, string> = {
  roof_tiles: "#a4553b", tiles: "#a4553b", tile: "#a4553b", slate: "#4f5862", copper: "#6fa08c", metal: "#8c949a", tar_paper: "#4a4a4a", concrete: "#9a968e", asphalt: "#55534f",
  asphalt_shingle: "#5f5a55", gravel: "#8f8a80", glass: "#8fa8b8", wood: "#8a6a4c", thatch: "#a48b58", grass: "#6d8a52", composite: "#6a655f", eternit: "#7d7f80",
};
const GLASSY = new Set(["glass", "mirror", "metal", "metal_plates", "steel"]);

/** #rrggbb from a map colour ("#abc", "B09C81", "DarkGreen", "light_grey"), or undefined when it is not one. */
export function mapColour(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.split(";")[0]!.trim().toLowerCase();
  // Overture writes "maroon" as the bright pink that old Unix systems gave that name; no roof has it.
  if (text === "#b03060") return NAMED.maroon;
  // Some mappers leave the hash out. No colour name is made of hex digits alone.
  const digits = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/.exec(text)?.[1];
  if (digits) return `#${digits.length === 6 ? digits : [...digits].map((c) => c + c).join("")}`;
  return Object.hasOwn(NAMED, text.replace(/[\s_-]/g, "")) ? NAMED[text.replace(/[\s_-]/g, "")] : undefined;
}

const USES: Record<string, BuildingUse> = {
  house: "house", detached: "house", semidetached_house: "house", semi: "house", terrace: "house", bungalow: "house", cabin: "house", farm: "house", static_caravan: "house", villa: "house", allotment_house: "house",
  residential: "apartments", apartments: "apartments", dormitory: "apartments", hotel: "apartments",
  office: "office", commercial: "office",
  retail: "shop", supermarket: "shop", kiosk: "shop", shop: "shop",
  industrial: "industrial", warehouse: "industrial", hangar: "industrial", factory: "industrial", manufacture: "industrial", transportation: "industrial", agricultural: "industrial", barn: "industrial", greenhouse: "industrial", bunker: "industrial", farm_auxiliary: "industrial",
  monument: "monument", entertainment: "monument", theatre: "monument", bridge: "monument", bridge_structure: "monument", stadium: "monument", triumphal_arch: "monument", castle: "monument", ruins: "monument", tower: "monument", palace: "monument", grandstand: "monument",
  civic: "civic", public: "civic", government: "civic", school: "civic", university: "civic", college: "civic", hospital: "civic", library: "civic", museum: "civic", education: "civic", medical: "civic", fire_station: "civic", kindergarten: "civic", post_office: "civic", sports_hall: "civic", sports_centre: "civic", train_station: "civic",
  church: "worship", cathedral: "worship", chapel: "worship", religious: "worship", monastery: "worship", mosque: "worship", synagogue: "worship", temple: "worship", shrine: "worship", pagoda: "worship",
  garage: "shed", garages: "shed", shed: "shed", carport: "shed", roof: "shed", outbuilding: "shed", hut: "shed", service: "shed", parking: "industrial", shelter: "shed", pavilion: "shed", toilets: "shed", guardhouse: "shed", security_booth: "shed", elevator: "shed", boathouse: "shed",
};

const ROOFS: Record<string, RoofShape> = {
  ...Object.fromEntries(ROOF_SHAPES.map((s) => [s, s])),
  "half-hipped": "hipped", half_hipped: "hipped", "side_hipped": "hipped", saltbox: "gabled", quadruple_saltbox: "hipped", double_saltbox: "gabled", gabled_height_moved: "gabled",
  "lean_to": "skillion", spherical: "dome", cone: "pyramidal", conical: "pyramidal", pyramid: "pyramidal", barrel: "round",
};

const MAX_RISE_M = 60;

export function mapNumber(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number.parseFloat(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

type Tags = Record<string, string>;

/** The main one of a list such as "concrete/glass" or "brick;stone". */
const firstOf = (value: string | undefined): string => value?.split(/[;/,]/)[0]!.trim().toLowerCase() ?? "";

/** What tags in the OpenStreetMap "Simple 3D Buildings" scheme say about a surface. */
export function readSkin(tags: Tags): Skin {
  const material = firstOf(tags["building:material"]);
  const wall = mapColour(tags["building:colour"] ?? tags["building:color"]) ?? (material ? MATERIAL_WALLS[material] : undefined);
  const roof = mapColour(tags["roof:colour"] ?? tags["roof:color"]) ?? MATERIAL_ROOFS[firstOf(tags["roof:material"])];
  const shape = ROOFS[tags["roof:shape"]?.toLowerCase() ?? ""];
  const rise = mapNumber(tags["roof:height"]);
  const fall = mapNumber(tags["roof:direction"]);
  return {
    ...(wall ? { wall } : {}),
    ...(roof ? { roof } : {}),
    ...(material && GLASSY.has(material) ? { glass: true as const } : {}),
    ...(shape ? { shape } : {}),
    ...(rise !== undefined && rise > 0 && rise <= MAX_RISE_M ? { rise } : {}),
    ...(fall !== undefined ? { fall: ((fall % 360) + 360) % 360 } : {}),
    ...(tags["roof:orientation"] === "across" ? { across: true as const } : {}),
  };
}

/** The look of a whole building, or undefined when the map says nothing about it. */
export function readLook(tags: Tags): BuildingLook | undefined {
  const use = USES[tags.building?.toLowerCase() ?? ""];
  const look: BuildingLook = { ...(use ? { use } : {}), ...readSkin(tags) };
  return Object.keys(look).length > 0 ? look : undefined;
}
