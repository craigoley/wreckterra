import { cleanup, render } from "@testing-library/react";
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import midtown from "../../public/maps/midtown/city.json";
import { CITY_LOOKS, cityLook, DEFAULT_LOOK, type CityLook } from "../../src/game/cityLook";
import { FACADE_PALETTES, HAZE, SKY_TOP } from "../../src/game/cityMaterials";
import { CityScene } from "../../src/game/CityScene";
import { parseCity } from "../../src/maps/midtown";
import { createCityMatch } from "../../src/sim/combat";
import { MIDTOWN, SUGGESTED_PLACES } from "../../src/ui/StartScreen";

const scene = vi.hoisted(() => ({
  drawn: [] as ReactNode[],
  materials: vi.fn(() => ({ dispose: vi.fn() })),
}));

vi.mock("@react-three/fiber", () => ({
  Canvas: ({ children }: { children: ReactNode }) => {
    scene.drawn = Children.toArray(children);
    return <canvas aria-label="City canvas" />;
  },
  useThree: () => null,
  useFrame: () => undefined,
}));

vi.mock("../../src/game/cityMaterials", async (original) => ({
  ...await original<typeof import("../../src/game/cityMaterials")>(),
  // jsdom has no 2D context for the actual texture painter.
  createCityMaterials: scene.materials,
}));

afterEach(() => {
  cleanup();
  scene.drawn = [];
  scene.materials.mockClear();
});

const tour = SUGGESTED_PLACES.filter((place) => place.name !== MIDTOWN.name);
const LOOP = SUGGESTED_PLACES.find((place) => place.name === "The Loop, Chicago")!;
const hex = /^#[0-9a-f]{6}$/i;

it("WRECK-T56: each World Tour city has its own look", () => {
  expect(tour.length).toBeGreaterThanOrEqual(3);
  for (const place of tour) expect(cityLook(place).name).toBe(place.name);
  // 2 km north of The Loop's centre is still The Loop.
  expect(cityLook({ lat: LOOP.lat + 2 / 111.2, lon: LOOP.lon }).name).toBe(LOOP.name);
  const looks = tour.map((place) => cityLook(place));
  for (let a = 0; a < looks.length; a += 1) {
    for (let b = a + 1; b < looks.length; b += 1) {
      const [one, two] = [looks[a]!, looks[b]!];
      expect(one.haze).not.toBe(two.haze);
      expect(one.skyTop).not.toBe(two.skyTop);
      expect(one.sunColor).not.toBe(two.sunColor);
      const walls = new Set(two.palettes.map((p) => p.wall));
      expect(one.palettes.filter((p) => !walls.has(p.wall)).length).toBeGreaterThanOrEqual(4);
    }
  }
  for (const look of looks) expect(look).not.toBe(DEFAULT_LOOK);
  // x is east and z is south, so a south-east sun has both offsets positive.
  const chicago = cityLook(LOOP);
  expect(chicago.sunOffset[0]).toBeGreaterThan(0);
  expect(chicago.sunOffset[2]).toBeGreaterThan(0);
  expect(chicago.sunOffset[1]).toBeGreaterThan(80);
});

/** Paints the real materials onto a recording 2D context and returns each radial gradient's colour stops. */
async function radialStops(look?: CityLook): Promise<Array<Array<[number, string]>>> {
  const real = await vi.importActual<typeof import("../../src/game/cityMaterials")>("../../src/game/cityMaterials");
  const radial: Array<Array<[number, string]>> = [];
  const gradient = (record?: Array<[number, string]>) => ({ addColorStop: (at: number, colour: string) => { record?.push([at, colour]); } });
  const context = new Proxy({}, {
    get: (_target, name) => {
      if (name === "createRadialGradient") return () => { const stops: Array<[number, string]> = []; radial.push(stops); return gradient(stops); };
      if (name === "createLinearGradient") return () => gradient();
      return () => undefined;
    },
    set: () => true,
  });
  const spy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
  try {
    real.createCityMaterials(look).dispose();
  } finally {
    spy.mockRestore();
  }
  return radial;
}

it("WRECK-T56: Midtown, Training and other places keep today's look", async () => {
  // Midtown's cloud puffs fade out through a slightly deeper tone: with no look, and with DEFAULT_LOOK, as before.
  for (const look of [undefined, DEFAULT_LOOK]) {
    const clouds = (await radialStops(look)).filter((stops) => stops[0]?.[1] === "rgba(255,246,232,0.34)");
    expect(clouds.length).toBeGreaterThan(0);
    for (const stops of clouds) expect(stops).toEqual([[0, "rgba(255,246,232,0.34)"], [1, "rgba(255,240,222,0)"]]);
  }
  // Another city's cloud fades out in its own colour.
  const chicagoClouds = (await radialStops(cityLook(LOOP))).filter((stops) => stops[0]?.[1] === `rgba(${cityLook(LOOP).cloud},0.34)`);
  expect(chicagoClouds.length).toBeGreaterThan(0);
  for (const stops of chicagoClouds) expect(stops[1]).toEqual([1, `rgba(${cityLook(LOOP).cloud},0)`]);

  expect(cityLook(MIDTOWN)).toBe(DEFAULT_LOOK);
  expect(cityLook({ lat: 48.8566, lon: 2.3522 })).toBe(DEFAULT_LOOK);
  expect(DEFAULT_LOOK.haze).toBe(HAZE);
  expect(DEFAULT_LOOK.skyTop).toBe(SKY_TOP);
  expect([DEFAULT_LOOK.fogNear, DEFAULT_LOOK.fogFar]).toEqual([110, 620]);
  expect([DEFAULT_LOOK.hemiSky, DEFAULT_LOOK.hemiGround, DEFAULT_LOOK.hemiIntensity]).toEqual(["#d2dcec", "#b5a48e", 2.2]);
  expect([DEFAULT_LOOK.sunColor, DEFAULT_LOOK.sunIntensity]).toEqual(["#ffe2b4", 3.1]);
  expect(DEFAULT_LOOK.palettes).toBe(FACADE_PALETTES);
  expect(DEFAULT_LOOK.sunOffset).toEqual([45, 80, 30]);
  expect(DEFAULT_LOOK.cloud).toBe("255,246,232");
});

it("WRECK-T56: every look keeps six palettes of valid colours", () => {
  expect(CITY_LOOKS.length).toBe(4);
  for (const look of CITY_LOOKS) {
    expect(look.palettes).toHaveLength(FACADE_PALETTES.length);
    for (const palette of look.palettes) for (const colour of Object.values(palette)) expect(colour).toMatch(hex);
    for (const colour of [look.skyTop, look.skyMid, look.skyLow, look.haze, look.hemiSky, look.hemiGround, look.sunColor]) expect(colour).toMatch(hex);
    expect(look.litChance).toBeGreaterThan(0);
    expect(look.litChance).toBeLessThan(1);
  }
});

const city = parseCity(midtown);
const props = { bus: { current: { events: [] } }, colors: {}, maxSpeed: 40 };
const drawn = (type: string): ReactElement<Record<string, unknown>> =>
  scene.drawn.find((node): node is ReactElement<Record<string, unknown>> => isValidElement(node) && (node.type === type || (typeof node.type === "function" && node.type.name === type)))!;

function colours() {
  return {
    background: (drawn("color").props.args as unknown[])[0],
    fog: drawn("fog").props.args,
    hemisphere: drawn("hemisphereLight").props.args,
    sun: (drawn("Sun").props.look as CityLook).sunColor,
  };
}

it("WRECK-T56: the city scene lights and paints a tour city with its own look and keeps it across a square", () => {
  const chicago = cityLook(LOOP);
  const first = { ...city, origin: { lat: LOOP.lat, lon: LOOP.lon } };
  const match = createCityMatch(first, { seed: 56 });
  const view = render(<CityScene {...props} city={first} match={match} />);
  expect(scene.materials).toHaveBeenCalledTimes(1);
  expect(scene.materials).toHaveBeenLastCalledWith(chicago);
  const expected = {
    background: chicago.haze,
    fog: [chicago.haze, chicago.fogNear, chicago.fogFar],
    hemisphere: [chicago.hemiSky, chicago.hemiGround, chicago.hemiIntensity],
    sun: chicago.sunColor,
  };
  expect(colours()).toEqual(expected);

  const second = { ...first, origin: { lat: LOOP.lat + 0.0063, lon: LOOP.lon } };
  view.rerender(<CityScene {...props} city={second} match={createCityMatch(second, { seed: 56 })} />);
  expect(scene.materials).toHaveBeenCalledTimes(1);
  expect(colours()).toEqual(expected);

  view.unmount();
  scene.materials.mockClear();
  const today = render(<CityScene {...props} city={city} match={createCityMatch(city, { seed: 56 })} />);
  expect(scene.materials).toHaveBeenLastCalledWith(DEFAULT_LOOK);
  expect(colours()).toEqual({
    background: HAZE,
    fog: [HAZE, 110, 620],
    hemisphere: ["#d2dcec", "#b5a48e", 2.2],
    sun: "#ffe2b4",
  });
  today.unmount();
});
