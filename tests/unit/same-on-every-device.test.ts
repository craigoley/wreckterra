import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { atan2, cos, exp, hypot, sin } from "../../src/sim/exact-math";

/** What the language fixes to the last digit, so every engine and every processor gives the same. */
const FIXED = new Set(["PI", "SQRT1_2", "abs", "ceil", "floor", "imul", "max", "min", "round", "sign", "sqrt", "trunc"]);
const inexact = (code: string): string[] => {
  const bare = code.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  return [...[...bare.matchAll(/\bMath\s*(?:\?\.|\.)\s*(\w+)/g)].map((m) => m[1]!).filter((name) => !FIXED.has(name)), ...(bare.match(/\*\*|\bMath\b(?!\s*(?:\?\.|\.))/g) ?? [])];
};

it("nothing in a match asks the device for a function that devices round differently", () => {
  const files = [...readdirSync("src/sim").map((name) => `src/sim/${name}`), ...["midtown", "spatial-index", "main-streets"].map((name) => `src/maps/${name}.ts`)];
  expect(files).toContain("src/sim/combat.ts");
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
  const [xs, ys] = [spread(700), spread(3).reverse()];
  xs.forEach((x, i) => { for (const y of [ys[i]!, 100 * ys[i]!, 0]) { check(atan2(y, x), Math.atan2(y, x)); check(atan2(x, y), Math.atan2(x, y)); check(hypot(x, y), Math.hypot(x, y), Math.hypot(x, y) || 1); } });
  expect(worst).toBeLessThan(1e-14);
  expect([atan2(0, 0), atan2(0, 1), atan2(1, 0), atan2(0, -1), atan2(-1, 0)]).toEqual([0, 0, Math.PI / 2, Math.PI, -Math.PI / 2]);
  expect([sin(NaN), cos(NaN), atan2(NaN, 1), hypot(NaN, 1)]).toEqual([NaN, NaN, NaN, NaN]);
});

it("the match's own functions give these exact bits on every processor", () => {
  const bits = (values: number[]): string => createHash("sha256").update(new Uint8Array(new Float64Array(values).buffer)).digest("hex").slice(0, 16);
  const [angles, places] = [spread(200), spread(700)];
  // Taken on x64, and the same on ARM. Math's own sin, cos, atan2 and exp give different bits on the two.
  expect([angles.map(sin), angles.map(cos), spread(6).map(exp), places.map((x, i) => atan2(places[places.length - 1 - i]!, x)), places.map((x, i) => hypot(places[places.length - 1 - i]!, x))].map(bits))
    .toEqual(["62e9356e41a0856c", "ceb8690eef23897b", "7ba534758806883e", "ce06b542bbd2981d", "f4f210d9988188eb"]);
});
