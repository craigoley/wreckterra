/**
 * Sine, cosine, arctangent, exponential and length that give the same bits on every device.
 *
 * INVARIANT same everywhere: JavaScript leaves the last digit of Math.sin, cos, atan2, exp and hypot to the engine. With
 * one Node version they differ between an x64 and an ARM processor, and a match amplifies one digit into another fight.
 * Everything here uses only what the language fixes to the bit: + - * /, Math.sqrt and Math.floor. So the simulation, and
 * the city geometry it reads, take these functions from here and never from Math.
 *
 * The coefficients are those of fdlibm: Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved. Permission to
 * use, copy, modify, and distribute this software is freely granted, provided that this notice is preserved.
 */

/** A quarter turn in two parts. The first ends in zeros, so a multiple of it is exact for any angle a match can hold. */
const QUARTER_HIGH = 1.57079632673412561417;
const QUARTER_LOW = 6.07710050650619224932e-11;

/** Sine of an angle within an eighth of a turn of zero. */
function smallSin(x: number): number {
  const z = x * x;
  return x + x * z * (-1.66666666666666324348e-1 + z * (8.33333333332248946124e-3 + z * (-1.98412698298579493134e-4
    + z * (2.75573137070700676789e-6 + z * (-2.50507602534068634195e-8 + z * 1.58969099521155010221e-10)))));
}

/** Cosine of an angle within an eighth of a turn of zero. */
function smallCos(x: number): number {
  const z = x * x;
  return 1 - (0.5 * z - z * z * (4.16666666666666019037e-2 + z * (-1.38888888888741095749e-3 + z * (2.48015872894767294178e-5
    + z * (-2.75573143513906633035e-7 + z * (2.08757232129817482790e-9 + z * -1.13596475577881948265e-11))))));
}

/** The sine of `x` when `quarters` is 0, and of `x` plus that many quarter turns otherwise. */
function sinAhead(x: number, quarters: number): number {
  const n = Math.floor(x / (Math.PI / 2) + 0.5);
  const rest = x - n * QUARTER_HIGH - n * QUARTER_LOW;
  switch ((n + quarters) & 3) {
    case 0: return smallSin(rest);
    case 1: return smallCos(rest);
    case 2: return -smallSin(rest);
    default: return -smallCos(rest);
  }
}

export const sin = (x: number): number => sinAhead(x, 0);
export const cos = (x: number): number => sinAhead(x, 1);

/** Arctangent of a slope from 0 to 1. */
function smallAtan(slope: number): number {
  // Past this slope the series is slow, so it is taken from an eighth of a turn.
  if (slope > 0.4375) return Math.PI / 4 + smallAtan((slope - 1) / (slope + 1));
  const z = slope * slope;
  return slope - slope * z * (3.33333333333329318027e-1 + z * (-1.99999999998764832476e-1 + z * (1.42857142725034663711e-1
    + z * (-1.11111104054623557880e-1 + z * (9.09088713343650656196e-2 + z * (-7.69187620504482999495e-2 + z * (6.66107313738753120669e-2
    + z * (-5.83357013379057348645e-2 + z * (4.97687799461593236017e-2 + z * (-3.65315727442169155270e-2 + z * 1.62858201153657823623e-2))))))))));
}

/** The angle of the point (x, y), as Math.atan2 takes it: y first. Zero for the origin. */
export function atan2(y: number, x: number): number {
  const up = Math.abs(y);
  const right = Math.abs(x);
  if (up === 0 && right === 0) return 0;
  const first = up > right ? Math.PI / 2 - smallAtan(right / up) : smallAtan(up / right);
  const upper = x < 0 ? Math.PI - first : first;
  return y < 0 ? -upper : upper;
}

/** e to the power x, for the fractions of a second that a match works with. */
export function exp(x: number): number {
  let part = x;
  let halvings = 0;
  while (Math.abs(part) > 0.25 && halvings < 12) { part /= 2; halvings += 1; }
  let sum = 1;
  for (let k = 12; k > 0; k -= 1) sum = 1 + (part * sum) / k;
  for (; halvings > 0; halvings -= 1) sum *= sum;
  return sum;
}

export const hypot = (x: number, y: number): number => Math.sqrt(x * x + y * y);
