import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { roundPoint } from "../../src/maps/city-cache";
import { project } from "../../src/maps/city-compiler";
import { lonLatToTile, squareBox, tilePointToLonLat } from "../../src/maps/tile-city";
import { carryOver, createCellLattice } from "../../src/maps/world-cells";
import { atan2, cos, exp, hypot, log, sin } from "../../src/sim/exact-math";

/** What the language fixes to the last digit, so every engine and every processor gives the same. */
const FIXED = new Set(["LN2", "PI", "SQRT1_2", "SQRT2", "abs", "ceil", "floor", "imul", "max", "min", "round", "sign", "sqrt", "trunc"]);
const inexact = (code: string): string[] => {
  const bare = code.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  return [...[...bare.matchAll(/\bMath\s*(?:\?\.|\.)\s*(\w+)/g)].map((m) => m[1]!).filter((name) => !FIXED.has(name)), ...(bare.match(/\*\*|\bMath\b(?!\s*(?:\?\.|\.))/g) ?? [])];
};

it("nothing in a match asks the device for a function that devices round differently", () => {
  // The rules, the maps they are played on, and World Drive, which carries cars from one square to the next.
  const files = [...["src/sim", "src/maps"].flatMap((folder) => readdirSync(folder).map((name) => `${folder}/${name}`)), "src/game/WorldDrive.tsx"];
  expect(files).toEqual(expect.arrayContaining(["src/sim/combat.ts", "src/maps/city-compiler.ts", "src/maps/world-cells.ts"]));
  expect(files.flatMap((file) => inexact(readFileSync(file, "utf8")).map((what) => `${file}: ${what}`))).toEqual([]);
  // The search itself sees each way to write one.
  for (const code of ["Math.sin(1)", "Math?.cos(1)", "const { exp } = Math;", "Math['hypot'](1, 2)", "2 ** 3", "Math.random()"]) expect(inexact(code), code).toHaveLength(1);
  expect(inexact("/** Math.sin */ Math.sqrt(2) // 2 ** 3")).toEqual([]);
});

/** Values spread over what a match uses, and the ends of each range. */
const spread = (reach: number): number[] => [0, 1e-9, -1e-9, reach, -reach, ...Array.from({ length: 4000 }, (_, i) => reach * ((((i + 1) * 7919) % 4001) / 2000.5 - 1))];

it("the match's own functions are right to the last digits", () => {
  let worst = 0;
  const check = (ours: number, theirs: number, size = 1): void => { worst = Math.max(worst, Math.abs(ours - theirs) / size); };
  for (const x of spread(200)) { check(sin(x), Math.sin(x)); check(cos(x), Math.cos(x)); }
  for (const x of spread(6)) check(exp(x), Math.exp(x), Math.exp(x));
  for (const x of spread(20)) check(log(exp(x)), x, Math.abs(x) + 1);
  expect([log(0), log(1), log(Infinity), log(-1)]).toEqual([-Infinity, 0, Infinity, NaN]);
  const [xs, ys] = [spread(700), spread(3).reverse()];
  xs.forEach((x, i) => { for (const y of [ys[i]!, 100 * ys[i]!, 0]) { check(atan2(y, x), Math.atan2(y, x)); check(atan2(x, y), Math.atan2(x, y)); check(hypot(x, y), Math.hypot(x, y), Math.hypot(x, y) || 1); } });
  expect(worst).toBeLessThan(1e-14);
  const zeros = [0, -0, 1, -1].flatMap((y) => [0, -0, 1, -1].map((x) => [y, x] as const));
  for (const [y, x] of zeros) expect(Object.is(atan2(y, x), Math.atan2(y, x)), `${y}, ${x}`).toBe(true);
  expect([atan2(0, 0), atan2(0, 1), atan2(1, 0), atan2(0, -1), atan2(-1, 0)]).toEqual([0, 0, Math.PI / 2, Math.PI, -Math.PI / 2]);
  expect([sin(NaN), cos(NaN), atan2(NaN, 1), hypot(NaN, 1)]).toEqual([NaN, NaN, NaN, NaN]);
});

/** A fingerprint of the exact bits, written the same way round on every machine. */
const bits = (values: readonly number[]): string => {
  const view = new DataView(new ArrayBuffer(8 * values.length));
  values.forEach((value, i) => view.setFloat64(8 * i, value));
  return createHash("sha256").update(new Uint8Array(view.buffer)).digest("hex").slice(0, 16);
};

// Every fingerprint below was taken on x64 and is the same on ARM. With Math's own functions the two differ.
it("the match's own functions give these exact bits on every processor", () => {
  const [angles, places] = [spread(200), spread(700)];
  const pairs = places.map((x, i) => [places[places.length - 1 - i]!, x] as const);
  expect([angles.map(sin), angles.map(cos), spread(6).map(exp), places.map((x) => log(Math.abs(x) + 1e-3)), pairs.map(([y, x]) => atan2(y, x)), pairs.map(([y, x]) => hypot(y, x))].map(bits))
    .toEqual(["91164383782c98c5", "a00dba810f9da2dc", "069c056e59049440", "97ed68d597920078", "662e199018553034", "623bde0fd08f8195"]);
});

/** Places from the far south to the far north. */
const PLACES = [-54.8, -33.8568, -0.1807, 1.2834, 41.8837, 51.5007, 69.6492].map((lat, i) => roundPoint({ lat, lon: 25.123 * i - 87.6 }));

it("a World Drive crossing puts the cars on the same spot on every processor", () => {
  const spots = PLACES.flatMap((place) => {
    const lattice = createCellLattice(place);
    const square = (i: number, j: number) => { const cell = lattice.neighbourCell(i, j); return cell.ok ? [cell] : []; };
    const [home] = square(0, 0);
    return [[0, -1], [0, 1], [1, 0], [-1, -1], [3, 5]].flatMap(([i, j]) => square(i!, j!)).flatMap((next) => {
      const car = carryOver({ x: 4.37, z: -318.6 }, home!.offset, next.offset);
      return [car.x, car.z, next.stepMetres.x, next.stepMetres.z, next.center.lat, next.center.lon];
    });
  });
  expect(spots.length).toBeGreaterThan(200);
  expect(bits(spots)).toBe("d657bcc21f18b04f");
});

it("a place is read from the map to the same bits on every processor, and to the right spot", () => {
  const read = PLACES.flatMap((place) => {
    const tile = { z: 14, ...lonLatToTile(place.lat, place.lon, 14) };
    const corners = [[0, 0], [4096, 4096], [1234, 987]].map(([x, y]) => tilePointToLonLat(tile, x!, y!, 4096));
    // The tile holds the place, and its north edge is where the map's own formula puts it.
    expect(corners[0]![0] <= place.lon && corners[1]![0] >= place.lon && corners[0]![1] >= place.lat && corners[1]![1] <= place.lat).toBe(true);
    expect(corners[0]![1]).toBeCloseTo((Math.atan(Math.sinh(Math.PI * (1 - tile.y / 8192))) * 180) / Math.PI, 12);
    return [tile.x, tile.y, ...corners.flat(), ...corners.flatMap(([lon, lat]) => project(lat, lon, place)), ...Object.values(squareBox(place, 350))];
  });
  expect(bits(read)).toBe("07cd4cd5803b4c1b");
});
