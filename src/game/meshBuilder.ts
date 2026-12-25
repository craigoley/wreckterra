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
  polygon(ring: readonly Vec2[], y: number, uvScale: number): void {
    this.surface(ring, () => y, [0, 1, 0], uvScale);
  }

  /** Add a flat, possibly sloping polygon seen from above, with its height given at each corner. */
  surface(ring: readonly Vec2[], height: (p: Vec2) => number, normal: V3, uvScale = 1): void {
    if (ring.length < 3) return;
    const triangles = ShapeUtils.triangulateShape(ring.map((p) => new Vector2(p[0], p[1])), []);
    this.face(ring.map((p) => [p[0], height(p), p[1]]), normal, ring.map((p) => [p[0] / uvScale, p[1] / uvScale]), triangles);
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
