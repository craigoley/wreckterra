import { afterEach, expect, it, vi } from "vitest";
import { CITY_LOOKS, cityLook } from "../../src/game/cityLook";
import { createCityMaterials, makeRoadTexture } from "../../src/game/cityMaterials";
import { MIDTOWN, SUGGESTED_PLACES } from "../../src/ui/StartScreen";

interface Rect { x: number; y: number; w: number; h: number; style: unknown }

const YELLOW = "#e0b43a";
const WHITE = "#d9d9cf";
const place = (name: string) => SUGGESTED_PLACES.find((p) => p.name === name)!;

afterEach(() => vi.restoreAllMocks());

/** Runs `draw` against a recording 2D context (jsdom has none) and returns each fillRect with the fillStyle it was drawn in. */
function record(draw: (clear: () => void) => void): Rect[] {
  let rects: Rect[] = [];
  let style: unknown = "";
  const gradient = () => ({ addColorStop: () => undefined });
  const context = new Proxy({}, {
    get: (_target, name) => {
      if (name === "fillRect") return (x: number, y: number, w: number, h: number) => { rects.push({ x, y, w, h, style: typeof style === "string" ? style : "gradient" }); };
      if (name === "fillStyle") return style;
      if (name === "createLinearGradient" || name === "createRadialGradient") return gradient;
      return () => undefined;
    },
    set: (_target, name, value) => { if (name === "fillStyle") style = value; return true; },
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
  draw(() => { rects = []; });
  return rects;
}

const paintedIn = (rects: Rect[], colour: string) => rects.filter((r) => r.style === colour);
const roadOf = (look?: Parameters<typeof createCityMaterials>[0], lanes = 2, oneway = false) => record((clear) => {
  const materials = createCityMaterials(look);
  clear();
  materials.road(lanes, oneway);
  materials.dispose();
});

it("WRECK-T70: Shibuya's two-way streets get one white centre line and no yellow paint", () => {
  const shibuya = cityLook(place("Shibuya, Tokyo"));
  expect(shibuya.centreLine).toBe("white");
  const fromLook = roadOf(shibuya);
  const drawn = [record(() => makeRoadTexture(2, false, "white")), record(() => makeRoadTexture(4, false, "white")), fromLook];
  for (const rects of drawn) {
    expect(paintedIn(rects, YELLOW)).toEqual([]);
    // The centre divider of a two- or four-lane road is at x = 128; the white stripe is 6 px wide, centred on it and full height.
    expect(paintedIn(rects, WHITE).filter((r) => r.w === 6)).toEqual([{ x: 125, y: 0, w: 6, h: 256, style: WHITE }]);
  }
  // The look's road is drawn exactly as the painter draws a white road.
  expect(fromLook).toEqual(record(() => makeRoadTexture(2, false, "white")));
  // A one-way road has no centre line at all.
  const oneway = record(() => makeRoadTexture(2, true, "white"));
  expect(paintedIn(oneway, YELLOW)).toEqual([]);
  expect(paintedIn(oneway, WHITE).filter((r) => r.w === 6)).toEqual([]);
});

it("WRECK-T70: every other place keeps today's double yellow centre line", () => {
  const today = record(() => makeRoadTexture(2, false));
  expect(record(() => makeRoadTexture(2, false, "double-yellow"))).toEqual(today);
  const yellow = paintedIn(today, YELLOW);
  expect(yellow).toEqual([
    { x: 123, y: 0, w: 3, h: 256, style: YELLOW },
    { x: 130, y: 0, w: 3, h: 256, style: YELLOW },
  ]);
  expect(paintedIn(today, WHITE).filter((r) => r.w === 6)).toEqual([]);

  const lookless = roadOf(undefined);
  expect(lookless).toEqual(today);
  const others = [MIDTOWN, place("The Loop, Chicago"), place("Downtown San Francisco"), { lat: 48.8566, lon: 2.3522 }];
  for (const origin of others) {
    const rects = roadOf(cityLook(origin));
    expect(rects).toEqual(today);
    expect(paintedIn(rects, YELLOW)).toHaveLength(2);
  }
  // One-way streets look as they do today everywhere.
  expect(roadOf(cityLook(place("Shibuya, Tokyo")), 2, true)).toEqual(roadOf(cityLook(MIDTOWN), 2, true));

  for (const look of CITY_LOOKS) expect(["double-yellow", "white"]).toContain(look.centreLine);
  expect(CITY_LOOKS.filter((look) => look.centreLine === "white").map((look) => look.name)).toEqual(["Shibuya, Tokyo"]);
});
