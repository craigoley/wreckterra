/**
 * What a fight leaves on the street: rubber where cars slid and soot where something blew up. The marks
 * stay until the oldest makes room for a new one, all in one draw call.
 */
import { BufferAttribute, BufferGeometry, DoubleSide, DynamicDrawUsage, Mesh, ShaderMaterial } from "three";

export interface StreetMarks {
  mesh: Mesh;
  skid(x0: number, z0: number, x1: number, z1: number): void;
  scorch(x: number, z: number, radius: number, turn: number): void;
  update(): void;
  clear(): void;
  dispose(): void;
}

const SKID_HALF_WIDTH_M = 0.16;
/** Just above a kerb, so a mark on a sidewalk is not hidden under its slab. */
const MARK_Y = 0.18;

export function createStreetMarks(count: number): StreetMarks {
  const position = new BufferAttribute(new Float32Array(count * 12), 3).setUsage(DynamicDrawUsage);
  // Where in the mark a corner is (-1 to 1), and 1 for soot or 0 for rubber.
  const corner = new BufferAttribute(new Float32Array(count * 12), 3).setUsage(DynamicDrawUsage);
  const index: number[] = [];
  for (let i = 0; i < count; i += 1) index.push(i * 4, i * 4 + 1, i * 4 + 2, i * 4, i * 4 + 2, i * 4 + 3);
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", position);
  geometry.setAttribute("corner", corner);
  geometry.setIndex(index);
  const material = new ShaderMaterial({
    transparent: true, depthWrite: false, side: DoubleSide, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
    vertexShader: "attribute vec3 corner; varying vec3 vCorner; void main() { vCorner = corner; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
    fragmentShader: /* glsl */ `
varying vec3 vCorner;
void main() {
  float away = length(vCorner.xy);
  float angle = atan(vCorner.y, vCorner.x);
  float ragged = 0.78 + 0.13 * sin(angle * 5.0) + 0.09 * sin(angle * 11.0 + 1.7);
  float soot = 0.8 * (1.0 - smoothstep(0.15, ragged, away));
  float rubber = 0.42 * (1.0 - smoothstep(0.5, 1.0, abs(vCorner.x)));
  gl_FragColor = vec4(vec3(0.012), mix(rubber, soot, vCorner.z));
}`,
  });
  const mesh = new Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 1;
  let laid = 0;
  let dirty = false;
  const lay = (points: readonly (readonly [number, number])[], soot: number): void => {
    const at = (laid++ % count) * 4;
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const;
    for (let i = 0; i < 4; i += 1) {
      position.setXYZ(at + i, points[i]![0], MARK_Y, points[i]![1]);
      corner.setXYZ(at + i, corners[i]![0], corners[i]![1], soot);
    }
    dirty = true;
  };
  return {
    mesh,
    skid(x0, z0, x1, z1) {
      const length = Math.hypot(x1 - x0, z1 - z0);
      if (length < 0.05) return;
      const nx = ((z1 - z0) / length) * SKID_HALF_WIDTH_M;
      const nz = (-(x1 - x0) / length) * SKID_HALF_WIDTH_M;
      lay([[x0 - nx, z0 - nz], [x0 + nx, z0 + nz], [x1 + nx, z1 + nz], [x1 - nx, z1 - nz]], 0);
    },
    scorch(x, z, radius, turn) {
      const c = Math.cos(turn) * radius;
      const s = Math.sin(turn) * radius;
      lay([[x - c + s, z - s - c], [x + c + s, z + s - c], [x + c - s, z + s + c], [x - c - s, z - s + c]], 1);
    },
    update() {
      if (!dirty) return;
      dirty = false;
      geometry.setDrawRange(0, Math.min(laid, count) * 6);
      position.needsUpdate = true;
      corner.needsUpdate = true;
      mesh.visible = laid > 0;
    },
    clear() { laid = 0; geometry.setDrawRange(0, 0); mesh.visible = false; dirty = false; },
    dispose() { geometry.dispose(); material.dispose(); },
  };
}
