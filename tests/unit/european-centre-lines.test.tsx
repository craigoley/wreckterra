import { cleanup, render } from "@testing-library/react";
import { Children, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import midtown from "../../public/maps/midtown/city.json";
import { cityLook, DEFAULT_LOOK, paintLook } from "../../src/game/cityLook";
import { CityScene } from "../../src/game/CityScene";
import { parseCity } from "../../src/maps/midtown";
import { createCityMatch } from "../../src/sim/combat";
import { MIDTOWN, SUGGESTED_PLACES } from "../../src/ui/StartScreen";

const scene = vi.hoisted(() => ({
  materials: vi.fn(() => ({ dispose: vi.fn() })),
}));

vi.mock("@react-three/fiber", () => ({
  Canvas: ({ children }: { children: ReactNode }) => {
    Children.toArray(children);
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
  vi.restoreAllMocks();
  scene.materials.mockClear();
});

interface Rect { x: number; y: number; w: number; h: number; style: unknown }

const YELLOW = "#e0b43a";
const WHITE = "#d9d9cf";
const BIBURY = { lat: 51.7589, lon: -1.8354 };
const place = (name: string) => SUGGESTED_PLACES.find((p) => p.name === name)!;

/** Paints the real materials onto a recording 2D context and returns each fillRect with the fillStyle it was drawn in. */
async function roadOf(origin: { lat: number; lon: number }, oneway: boolean): Promise<Rect[]> {
  const real = await vi.importActual<typeof import("../../src/game/cityMaterials")>("../../src/game/cityMaterials");
  const rects: Rect[] = [];
  let style: unknown = "";
  let recording = false;
  const gradient = () => ({ addColorStop: () => undefined });
  const context = new Proxy({}, {
    get: (_target, name) => {
      if (name === "fillRect") return (x: number, y: number, w: number, h: number) => { if (recording) rects.push({ x, y, w, h, style: typeof style === "string" ? style : "gradient" }); };
      if (name === "fillStyle") return style;
      if (name === "createLinearGradient" || name === "createRadialGradient") return gradient;
      return () => undefined;
    },
    set: (_target, name, value) => { if (name === "fillStyle") style = value; return true; },
  });
  const spy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
  try {
    const materials = real.createCityMaterials(paintLook(origin));
    recording = true;
    materials.road(2, oneway);
    materials.dispose();
  } finally {
    spy.mockRestore();
  }
  return rects;
}

const paintedIn = (rects: Rect[], colour: string) => rects.filter((r) => r.style === colour);

it("WRECK-T78: a European two-way street has white centre dashes and no yellow", async () => {
  const street = await roadOf(BIBURY, false);
  expect(paintedIn(street, YELLOW)).toEqual([]);
  // The centre divider is at x = 128: two 6 px marks, 85 px long, at y = 0 and y = 128.
  expect(paintedIn(street, WHITE).filter((r) => r.w === 6)).toEqual([
    { x: 125, y: 0, w: 6, h: 85, style: WHITE },
    { x: 125, y: 128, w: 6, h: 85, style: WHITE },
  ]);

  const europe = {
    Madrid: { lat: 40.4168, lon: -3.7038 },
    Paris: { lat: 48.8566, lon: 2.3522 },
    Berlin: { lat: 52.52, lon: 13.405 },
    Rome: { lat: 41.9028, lon: 12.4964 },
    Athens: { lat: 37.9838, lon: 23.7275 },
    Copenhagen: { lat: 55.6761, lon: 12.5683 },
    Stockholm: { lat: 59.3293, lon: 18.0686 },
  };
  for (const origin of Object.values(europe)) expect(paintLook(origin).centreLine).toBe("white-dashed");

  const oneway = await roadOf(BIBURY, true);
  expect(paintedIn(oneway, YELLOW)).toEqual([]);
  expect(paintedIn(oneway, WHITE).filter((r) => r.w === 6)).toEqual([]);
});

it("WRECK-T78: the city scene paints a European place with the white dashes", () => {
  const city = { ...parseCity(midtown), origin: BIBURY };
  render(<CityScene bus={{ current: { events: [] } }} colors={{}} maxSpeed={40} city={city} match={createCityMatch(city, { seed: 78 })} />);
  expect(scene.materials).toHaveBeenCalledTimes(1);
  expect(scene.materials).toHaveBeenLastCalledWith(expect.objectContaining({ centreLine: "white-dashed" }));
});

it("WRECK-T78: places outside the white boxes keep their centre line", () => {
  const outside = [
    MIDTOWN,
    place("The Loop, Chicago"),
    place("Downtown San Francisco"),
    place("Shibuya, Tokyo"),
    { lat: 43.6532, lon: -79.3832 }, // Toronto
    { lat: -22.97, lon: -43.18 }, // Rio de Janeiro
    { lat: 31.11, lon: 120.84 }, // Zhouzhuang
    { lat: 59.9139, lon: 10.7522 }, // Oslo
    { lat: 60.1699, lon: 24.9384 }, // Helsinki
    { lat: 41.0082, lon: 28.9784 }, // Istanbul
    { lat: 36.7538, lon: 3.0588 }, // Algiers
    { lat: 36.8065, lon: 10.1815 }, // Tunis
  ];
  for (const origin of outside) expect(paintLook(origin)).toBe(cityLook(origin));
  expect(paintLook(MIDTOWN)).toBe(DEFAULT_LOOK);
  // The European paint is one shared object, and is not a tour city's look.
  expect(paintLook(BIBURY)).toBe(paintLook({ lat: 48.8566, lon: 2.3522 }));
  expect(paintLook(BIBURY)).not.toBe(DEFAULT_LOOK);
});
