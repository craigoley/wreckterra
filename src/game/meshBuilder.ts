import { BufferGeometry, Color, Float32BufferAttribute, ShapeUtils, Uint8BufferAttribute, Vector2 } from "three";
import type { Vec2 } from "../maps/city-compiler";

export type V3 = [number, number, number];
export type V2 = [number, number];

const NO_UV: V2 = [0, 0];
const flatUv = (count: number): V2[] => Array.from({ length: count }, () => NO_UV);

/** Collects flat-shaded triangles with explicit normals and UVs, then makes one merged geometry. */
export class MeshBuilder {
  private positions: number[] = [];
  private normals: number[] = [];
  private uvs: number[] = [];
  private indices: number[] = [];
  private colors: number[] = [];
  private readonly tint = new Color();
  private painted = false;

  /** Everything added from now on takes this colour. A mesh with no paint has no colour attribute. */
  paint(colour: Color): void {
    this.painted = true;
    this.tint.copy(colour);
  }

  private vertex(p: V3, normal: V3, uv: V2): void {
    this.positions.push(...p);
    this.normals.push(...normal);
    this.uvs.push(...uv);
    if (this.painted) this.colors.push(this.tint.r * 255, this.tint.g * 255, this.tint.b * 255);
  }

  /** Add one flat face from its corners and triangles; each triangle is wound to point along `normal`. */
  face(corners: readonly V3[], normal: V3, uv: readonly V2[] = flatUv(corners.length), triangles?: readonly (readonly number[])[]): void {
    const base = this.positions.length / 3;
    corners.forEach((p, i) => this.vertex(p, normal, uv[i]!));
    for (const [i, j, k] of triangles ?? corners.slice(2).map((_, n) => [0, n + 1, n + 2])) {
      const a = corners[i!]!, b = corners[j!]!, c = corners[k!]!;
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
      const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
      const dot = (uy * vz - uz * vy) * normal[0] + (uz * vx - ux * vz) * normal[1] + (ux * vy - uy * vx) * normal[2];
      if (dot >= 0) this.indices.push(base + i!, base + j!, base + k!);
      else this.indices.push(base + i!, base + k!, base + j!);
    }
  }

  quad(p: [V3, V3, V3, V3], uv: [V2, V2, V2, V2], normal: V3): void {
    this.face(p, normal, uv);
  }

  /** Add an upward-facing triangulated polygon at height y. UVs are world metres divided by `uvScale`. */
  polygon(ring: readonly Vec2[], y: number, uvScale: number, holes: readonly (readonly Vec2[])[] = []): void {
    this.surface(ring, () => y, [0, 1, 0], uvScale, holes);
  }

  /** Add a flat, possibly sloping polygon seen from above, with its height given at each corner. */
  surface(ring: readonly Vec2[], height: (p: Vec2) => number, normal: V3, uvScale = 1, holes: readonly (readonly Vec2[])[] = []): void {
    if (ring.length < 3) return;
    const flat = (points: readonly Vec2[]): Vector2[] => points.map((p) => new Vector2(p[0], p[1]));
    const triangles = ShapeUtils.triangulateShape(flat(ring), holes.map(flat));
    const corners = [ring, ...holes].flat();
    this.face(corners.map((p) => [p[0], height(p), p[1]]), normal, corners.map((p) => [p[0] / uvScale, p[1] / uvScale]), triangles);
  }

  /** An axis-aligned box (all faces) between two heights. */
  box(cx: number, cz: number, hx: number, hz: number, y0: number, y1: number): void {
    const x0 = cx - hx, x1 = cx + hx, z0 = cz - hz, z1 = cz + hz;
    this.face([[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]], [0, 1, 0]);
    this.face([[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]], [0, 0, 1]);
    this.face([[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0]], [0, 0, -1]);
    this.face([[x1, y0, z0], [x1, y0, z1], [x1, y1, z1], [x1, y1, z0]], [1, 0, 0]);
    this.face([[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]], [-1, 0, 0]);
  }

  /** A straight bar of a given width and height between two points. */
  beam(p: V3, q: V3, width: number, depth: number): void {
    const [dx, dy, dz] = [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-6) return;
    const flat = Math.hypot(dx, dz);
    // Across the bar and level with the ground; an upright bar takes any direction.
    const side: V3 = flat < 1e-6 ? [1, 0, 0] : [dz / flat, 0, -dx / flat];
    const [ux, uy, uz] = [dx / len, dy / len, dz / len];
    const up: V3 = [uy * side[2] - uz * side[1], uz * side[0] - ux * side[2], ux * side[1] - uy * side[0]];
    const corner = (end: V3, s: number, t: number): V3 => [0, 1, 2].map((k) => end[k]! + (side[k]! * s * width) / 2 + (up[k]! * t * depth) / 2) as V3;
    for (const [normal, a, b] of [[up, [-1, 1], [1, 1]], [up, [-1, -1], [1, -1]], [side, [1, -1], [1, 1]], [side, [-1, -1], [-1, 1]]] as const) {
      const sign = normal === up ? a[1]! : a[0]!;
      this.face([corner(p, a[0]!, a[1]!), corner(p, b[0]!, b[1]!), corner(q, b[0]!, b[1]!), corner(q, a[0]!, a[1]!)], [normal[0] * sign, normal[1] * sign, normal[2] * sign]);
    }
  }

  /** An upright column of `corners` sides that may narrow, with a flat top unless it ends in a point. */
  column(x: number, z: number, y0: number, y1: number, r0: number, r1: number, corners: number, turn = 0): void {
    const at = (r: number, y: number, i: number): V3 => { const t = turn + (i / corners) * Math.PI * 2; return [x + Math.sin(t) * r, y, z + Math.cos(t) * r]; };
    const lean = (r0 - r1) / Math.max(0.01, y1 - y0);
    const steep = Math.hypot(1, lean);
    for (let i = 0; i < corners; i += 1) {
      const t = turn + ((i + 0.5) / corners) * Math.PI * 2;
      const face = r1 < 1e-6 ? [at(r0, y0, i), at(r0, y0, i + 1), at(0, y1, i)] : [at(r0, y0, i), at(r0, y0, i + 1), at(r1, y1, i + 1), at(r1, y1, i)];
      this.face(face, [Math.sin(t) / steep, lean / steep, Math.cos(t) / steep]);
    }
    if (r1 > 1e-6) this.face(Array.from({ length: corners }, (_, i) => at(r1, y1, i)), [0, 1, 0]);
  }

  /** How many corners have been added so far. */
  get size(): number {
    return this.positions.length / 3;
  }

  get empty(): boolean {
    return this.indices.length === 0;
  }

  toGeometry(): BufferGeometry {
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new Float32BufferAttribute(this.positions, 3));
    geometry.setAttribute("normal", new Float32BufferAttribute(this.normals, 3));
    geometry.setAttribute("uv", new Float32BufferAttribute(this.uvs, 2));
    if (this.painted) geometry.setAttribute("color", new Uint8BufferAttribute(this.colors.map(Math.round), 3, true));
    geometry.setIndex(this.indices);
    geometry.computeBoundingSphere();
    return geometry;
  }
}
