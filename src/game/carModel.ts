/**
 * The combat cars, built in code: every part is shaped here, painted with vertex colours and merged,
 * so a whole car costs a few draw calls instead of one per part. No model files are shipped.
 */
import { GOLD_TRIM, ROAD_WORN_DECAL } from "../progress/rewards";
import { BoxGeometry, BufferGeometry, Color, ConeGeometry, CylinderGeometry, Float32BufferAttribute, Group, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, Object3D, Quaternion, Euler, Vector3, type Material } from "three";

export interface CarGeometry {
  /** Painted panels, armour, glass and weapons. */
  body: BufferGeometry;
  /** Lamps and the roof beacon: drawn unlit, so they stay bright in shade. */
  lamps: BufferGeometry;
  dispose(): void;
}

const DARK = "#23282e";
const STEEL = "#9aa4ac";
const GLASS = "#121c26";
const RAM_YELLOW = "#ffc21a";
/** The earned cosmetics: gold replaces the steel parts, and the decal is a cream roundel with a dark slash. */
export const GOLD_TRIM_COLOUR = "#d4a72c";
export const DECAL_COLOUR = "#efe3c4";
const DECAL_SLASH = "#2a2522";

export const WHEEL_RADIUS = 0.47;
/** Where the wheels stand: left or right, then ahead or behind. The first two steer. */
export const WHEEL_SPOTS: readonly [number, number][] = [[-1.02, 1.45], [1.02, 1.45], [-1.02, -1.45], [1.02, -1.45]];
export const carScale = (kind: string): [number, number, number] => (kind === "voltage" ? [0.94, 0.9, 1.05] : kind === "rivet" ? [1.16, 1.14, 1] : [1, 1, 1]);

/** How far a car reaches from its middle, in metres: ahead with its bumper or ram, behind, and to each side. */
export function carReach(kind: string, rammer = false): { ahead: number; behind: number; side: number } {
  const [wide, , long] = carScale(kind);
  return { ahead: (kind === "rivet" && !rammer ? 2.98 : 2.95) * long, behind: 2.55 * long, side: (rammer ? 1.5 : 1.21) * wide };
}

/** Collects painted parts and merges them into one flat-shaded geometry. */
class Painter {
  private readonly positions: number[] = [];
  private readonly normals: number[] = [];
  private readonly colors: number[] = [];

  add(source: BufferGeometry, color: string, at: [number, number, number] = [0, 0, 0], turn: [number, number, number] = [0, 0, 0], scale: [number, number, number] = [1, 1, 1]): this {
    const flat = source.index ? source.toNonIndexed() : source;
    flat.applyMatrix4(new Matrix4().compose(new Vector3(...at), new Quaternion().setFromEuler(new Euler(...turn)), new Vector3(...scale)));
    flat.computeVertexNormals();
    const tint = new Color(color);
    const position = flat.getAttribute("position");
    const normal = flat.getAttribute("normal");
    for (let i = 0; i < position.count; i += 1) {
      this.positions.push(position.getX(i), position.getY(i), position.getZ(i));
      this.normals.push(normal.getX(i), normal.getY(i), normal.getZ(i));
      this.colors.push(tint.r, tint.g, tint.b);
    }
    if (flat !== source) flat.dispose();
    source.dispose();
    return this;
  }

  box(size: [number, number, number], color: string, at: [number, number, number], turn?: [number, number, number]): this {
    return this.add(new BoxGeometry(...size), color, at, turn);
  }

  /** A tube or cone along the length of the car. */
  rod(front: number, back: number, length: number, color: string, at: [number, number, number], sides = 8): this {
    return this.add(new CylinderGeometry(front, back, length, sides), color, at, [Math.PI / 2, 0, 0]);
  }

  merged(): BufferGeometry {
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new Float32BufferAttribute(this.positions, 3));
    geometry.setAttribute("normal", new Float32BufferAttribute(this.normals, 3));
    geometry.setAttribute("color", new Float32BufferAttribute(this.colors, 3));
    geometry.computeBoundingSphere();
    return geometry;
  }
}

/** One slice through a hull: how wide it is at the sill, the shoulder and the top, and how high each is. */
interface Slice { z: number; sill: [number, number]; shoulder: [number, number]; top: [number, number] }

/** Skin a hull over its slices, mirrored left to right and closed at both ends. */
function hull(slices: readonly Slice[]): BufferGeometry {
  const ring = (s: Slice): [number, number, number][] => [
    [s.sill[0], s.sill[1], s.z], [s.shoulder[0], s.shoulder[1], s.z], [s.top[0], s.top[1], s.z],
    [-s.top[0], s.top[1], s.z], [-s.shoulder[0], s.shoulder[1], s.z], [-s.sill[0], s.sill[1], s.z],
  ];
  const out: number[] = [];
  const rings = slices.map(ring);
  const points = rings.flat();
  const middle = new Vector3(0, points.reduce((sum, p) => sum + p[1], 0) / points.length, (slices[0]!.z + slices.at(-1)!.z) / 2);
  // A hull bulges outwards everywhere, so a face that looks at its middle is wound the wrong way round.
  const triangle = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
    const [va, vb, vc] = [new Vector3(...a), new Vector3(...b), new Vector3(...c)];
    const outward = vb.clone().sub(va).cross(vc.clone().sub(va)).dot(va.clone().sub(middle)) >= 0;
    out.push(...a, ...(outward ? b : c), ...(outward ? c : b));
  };
  for (let i = 0; i + 1 < rings.length; i += 1) {
    const near = rings[i]!;
    const far = rings[i + 1]!;
    for (let k = 0; k < near.length; k += 1) {
      const n = (k + 1) % near.length;
      triangle(near[k]!, near[n]!, far[n]!);
      triangle(near[k]!, far[n]!, far[k]!);
    }
  }
  const back = rings[0]!;
  const front = rings.at(-1)!;
  for (let k = 1; k + 1 < back.length; k += 1) {
    triangle(back[0]!, back[k + 1]!, back[k]!);
    triangle(front[0]!, front[k]!, front[k + 1]!);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(out, 3));
  return geometry;
}

/** A wheel arch: a band of plates bent over the wheel. */
function arch(painter: Painter, x: number, z: number, color: string): void {
  const plates = 5;
  for (let i = 0; i < plates; i += 1) {
    const angle = Math.PI * ((i + 0.5) / plates);
    painter.box([0.38, 0.08, 0.42], color, [x, WHEEL_RADIUS + Math.sin(angle) * 0.62, z + Math.cos(angle) * 0.62], [-angle + Math.PI / 2, 0, 0]);
  }
}

const shade = (color: string, by: number): string => `#${new Color(color).multiplyScalar(by).getHexString()}`;

export function createCarGeometry(kind: string, color: string, accent: string, rammer = false, cosmetics: readonly string[] = []): CarGeometry {
  const body = new Painter();
  // Earned gold trim recolours only the steel parts; the paint, the accent stripe and the lamps stay as they are.
  const steel = cosmetics.includes(GOLD_TRIM) ? GOLD_TRIM_COLOUR : STEEL;
  const lamps = new Painter();
  const deep = shade(color, 0.62);
  body.add(hull([
    { z: -2.25, sill: [0.72, 0.5], shoulder: [0.82, 0.86], top: [0.66, 1.04] },
    { z: -1.95, sill: [0.8, 0.36], shoulder: [0.95, 0.92], top: [0.74, 1.2] },
    { z: -0.7, sill: [0.82, 0.32], shoulder: [0.97, 0.9], top: [0.78, 1.14] },
    { z: 0.7, sill: [0.82, 0.32], shoulder: [0.97, 0.88], top: [0.78, 1.1] },
    { z: 1.75, sill: [0.78, 0.36], shoulder: [0.92, 0.78], top: [0.7, 0.94] },
    { z: 2.3, sill: [0.66, 0.46], shoulder: [0.76, 0.64], top: [0.58, 0.74] },
  ]), color);
  // The cabin: dark glass under a painted roof plate.
  body.add(hull([
    { z: -1.6, sill: [0.66, 1.08], shoulder: [0.64, 1.14], top: [0.56, 1.18] },
    { z: -1.05, sill: [0.72, 1.08], shoulder: [0.68, 1.4], top: [0.56, 1.68] },
    { z: 0.05, sill: [0.72, 1.06], shoulder: [0.68, 1.4], top: [0.55, 1.68] },
    { z: 0.95, sill: [0.7, 1.0], shoulder: [0.68, 1.04], top: [0.62, 1.08] },
  ]), GLASS);
  body.box([1.2, 0.07, 1.2], color, [0, 1.71, -0.5]);
  for (const x of [-0.64, 0.64]) body.box([0.07, 0.07, 1.15], deep, [x, 1.39, 0.48], [0.62, x < 0 ? 0.06 : -0.06, 0]);
  // Stripe, bonnet scoop and grille.
  body.box([0.34, 0.03, 1.35], accent, [0, 1.04, 1.45], [0.17, 0, 0]);
  body.box([0.6, 0.16, 0.5], DARK, [0, 1.12, 1.02], [0.1, 0, 0]);
  body.box([1.0, 0.18, 0.06], DARK, [0, 0.62, 2.3]);
  // Sills and door armour.
  for (const side of [-1, 1]) {
    body.box([0.12, 0.2, 2.0], DARK, [side * 0.94, 0.42, 0]);
    body.box([0.08, 0.34, 1.35], steel, [side * 0.985, 0.8, -0.05], [0, 0, side * 0.08]);
    for (const z of [-0.55, 0.45]) body.box([0.05, 0.07, 0.07], DARK, [side * 1.03, 0.9, z]);
    // An earned decal: a flat roundel with a dark slash, lying on the door plate's outer face. It is body geometry,
    // and it stays inside the wheel arches' reach, so the car keeps its outline and its three draw calls.
    if (cosmetics.includes(ROAD_WORN_DECAL)) {
      // The door plate is 0.34 m tall, so the roundel is an oval, 0.5 m long and 0.3 m high, that fits inside it.
      body.add(new CylinderGeometry(0.25, 0.25, 0.03, 14), DECAL_COLOUR, [side * 1.03, 0.8, -0.05], [0, 0, -side * (Math.PI / 2 - 0.08)], [0.6, 1, 1]);
      body.box([0.05, 0.05, 0.36], DECAL_SLASH, [side * 1.035, 0.8, -0.05], [0.6, 0, side * 0.08]);
    }
    body.rod(0.075, 0.075, 0.5, steel, [side * 0.5, 0.52, -2.3], 7);
  }
  for (const [x, z] of WHEEL_SPOTS) arch(body, x, z, deep);
  // The ram bar at the front.
  if (rammer) {
    body.box([3.0, 0.8, 0.28], DARK, [0, 0.8, 2.75]);
    for (const x of [-1.15, -0.4, 0.4, 1.15]) body.box([0.36, 0.8, 0.06], RAM_YELLOW, [x, 0.8, 2.92], [0, 0, 0.3]);
  } else {
    body.box([1.9, 0.16, 0.2], DARK, [0, 0.5, 2.44]);
    body.box([1.5, 0.12, 0.16], steel, [0, 0.74, 2.42]);
    for (const x of [-0.7, 0, 0.7]) body.add(new ConeGeometry(0.1, 0.42, 6), steel, [x, 0.5, 2.74], [Math.PI / 2, 0, 0]);
  }
  // The roof gun, its mount and the missile tubes.
  body.add(new CylinderGeometry(0.28, 0.36, 0.2, 10), DARK, [0, 1.84, -0.45]);
  body.box([0.3, 0.2, 0.62], DARK, [0, 1.99, -0.35]);
  for (const x of [-0.075, 0.075]) body.rod(0.045, 0.045, 1.15, steel, [x, 2.0, 0.45], 6);
  body.rod(0.13, 0.13, 0.2, DARK, [0, 2.0, 0.92], 8);
  for (const x of [-0.6, 0.6]) {
    body.box([0.4, 0.3, 0.95], DARK, [x, 1.72, -1.05]);
    for (const dx of [-0.09, 0.09]) body.rod(0.035, 0.085, 0.24, "#d8412f", [x + dx, 1.74, -0.48], 7);
  }
  if (kind === "voltage") {
    body.box([2.2, 0.06, 0.5], deep, [0, 1.62, -2.08], [-0.16, 0, 0]);
    for (const x of [-1.08, 1.08]) body.box([0.06, 0.42, 0.62], accent, [x, 1.6, -2.08]);
    for (const x of [-0.6, 0.6]) body.box([0.08, 0.5, 0.24], DARK, [x, 1.38, -2.0], [-0.2, 0, 0]);
    body.box([1.7, 0.05, 0.5], DARK, [0, 0.38, 2.45]);
  } else {
    body.box([1.6, 0.08, 0.36], DARK, [0, 1.42, -2.1], [-0.12, 0, 0]);
    for (const x of [-0.6, 0.6]) body.box([0.08, 0.32, 0.16], DARK, [x, 1.26, -2.04]);
  }
  if (kind === "rivet") {
    if (!rammer) {
      body.box([2.3, 0.62, 0.12], steel, [0, 0.72, 2.78], [-0.42, 0, 0]);
      body.box([2.36, 0.12, 0.16], RAM_YELLOW, [0, 0.42, 2.9]);
    }
    body.box([1.3, 0.09, 0.9], steel, [0, 1.2, 1.25], [0.12, 0, 0]);
    for (const x of [-0.78, 0.78]) body.add(new CylinderGeometry(0.08, 0.1, 0.95, 8), steel, [x, 1.62, -1.75], [-0.12, 0, 0]);
  }
  for (const x of [-0.56, 0.56]) {
    lamps.box([0.34, 0.14, 0.08], "#fff3cf", [x, 0.8, 2.24]);
    lamps.box([0.42, 0.13, 0.06], "#ff3226", [x, 0.92, -2.24]);
  }
  lamps.box([0.2, 0.09, 0.2], accent, [0, 2.14, -0.45]);
  const result = { body: body.merged(), lamps: lamps.merged(), dispose() { result.body.dispose(); result.lamps.dispose(); } };
  return result;
}

/** A knobbly tyre on a steel rim. The knobs and spokes make its turning visible. */
export function createWheelGeometry(): BufferGeometry {
  const wheel = new Painter();
  const across: [number, number, number] = [0, 0, Math.PI / 2];
  wheel.add(new CylinderGeometry(WHEEL_RADIUS - 0.03, WHEEL_RADIUS - 0.03, 0.38, 14), "#1b1e21", [0, 0, 0], across);
  for (let i = 0; i < 9; i += 1) {
    const angle = (i / 9) * Math.PI * 2;
    wheel.box([0.4, 0.07, 0.13], "#2c3034", [0, Math.cos(angle) * (WHEEL_RADIUS - 0.03), Math.sin(angle) * (WHEEL_RADIUS - 0.03)], [angle, 0, 0]);
  }
  wheel.add(new CylinderGeometry(0.27, 0.27, 0.4, 10), STEEL, [0, 0, 0], across);
  for (let i = 0; i < 5; i += 1) {
    const angle = (i / 5) * Math.PI * 2;
    wheel.box([0.42, 0.09, 0.09], DARK, [0, Math.cos(angle) * 0.17, Math.sin(angle) * 0.17], [angle, 0, 0]);
  }
  return wheel.merged();
}

const LAMPS = new MeshBasicMaterial({ vertexColors: true });

export interface CarModel {
  /** The whole car: turn it to its heading and lift it off the street. */
  car: Group;
  /** The body and its lamps, which lean on their springs while the wheels stay on the road. */
  sprung: Group;
  lamps: Mesh;
  /** Roll all four wheels to `spin` and steer the front pair, in radians. A wreck has lost a front wheel. */
  setWheels(spin: number, steer: number, wrecked: boolean): void;
  dispose(): void;
}

/** A car ready to draw in three draw calls: the body, the lamps and all four wheels. */
export function createCarModel(shape: { kind: string; color: string; trim: string; rammer: boolean; cosmetics?: readonly string[] }, paint: Material, tyre: Material): CarModel {
  const { body, lamps: lit } = createCarGeometry(shape.kind, shape.color, shape.trim, shape.rammer, shape.cosmetics);
  const wheel = createWheelGeometry();
  const car = new Group();
  car.scale.set(...carScale(shape.kind));
  const sprung = new Group();
  const shell = new Mesh(body, paint);
  shell.castShadow = shell.receiveShadow = true;
  const lamps = new Mesh(lit, LAMPS);
  const wheels = new InstancedMesh(wheel, tyre, WHEEL_SPOTS.length);
  wheels.castShadow = true;
  sprung.add(shell, lamps);
  car.add(sprung, wheels);
  const at = new Object3D();
  at.rotation.order = "YXZ"; // roll first, then steer
  const setWheels = (spin: number, steer: number, wrecked: boolean) => {
    WHEEL_SPOTS.forEach(([x, z], i) => {
      at.position.set(x, WHEEL_RADIUS, z);
      at.rotation.set(spin, i < 2 ? steer : 0, 0);
      at.scale.setScalar(wrecked && i === 1 ? 0 : 1);
      at.updateMatrix();
      wheels.setMatrixAt(i, at.matrix);
    });
    wheels.instanceMatrix.needsUpdate = true;
  };
  setWheels(0, 0, false);
  return {
    car, sprung, lamps, setWheels,
    dispose() { body.dispose(); lit.dispose(); wheel.dispose(); wheels.dispose(); },
  };
}
