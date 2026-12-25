/**
 * Soft particles: camera-facing quads with a cloudy texture drawn in code, one draw call for a whole layer.
 * Only the live ones are uploaded and drawn. Pure visuals: nothing here can reach the simulation.
 */
import { CanvasTexture, CustomBlending, DynamicDrawUsage, InstancedBufferAttribute, InstancedBufferGeometry, Mesh, OneFactor, OneMinusSrcAlphaFactor, PlaneGeometry, ShaderMaterial } from "three";
import { cloudInTheWay } from "./sightline";

export interface Spawn {
  /** Seconds it lives. */
  life: number;
  /** Seconds before it shows. */
  delay?: number;
  x: number; y: number; z: number;
  vx?: number; vy?: number; vz?: number;
  size: number;
  /** Metres it grows each second; negative shrinks it. */
  grow?: number;
  gravity?: number;
  /** Share of its speed lost each second. */
  drag?: number;
  /** Above 1 is brighter than white, for fire. */
  r?: number; g?: number; b?: number;
  a?: number;
  /** Seconds of flight to draw it out along. */
  stretch?: number;
  /** Turns from yellow through red to soot as it dies. */
  cool?: boolean;
  /** A smooth glow rather than a cloud. */
  soft?: boolean;
  /** Comes from the player's own car or from a hit on it: news for the driver, so it stays whole in front of it. */
  own?: boolean;
}

export interface Streak { life: number; x: number; y: number; z: number; toX: number; toY: number; toZ: number; size: number; r: number; g: number; b: number }

interface Particle extends Required<Spawn> { max: number; turn: number; spin: number; dx: number; dy: number; dz: number }

export interface ParticleLayer {
  mesh: Mesh;
  spawn(p: Spawn): void;
  /** A straight line that fades: a tracer. */
  streak(p: Streak): void;
  /** `eye` is where the camera is, and `me` the player's car, which no cloud may hide. Without them nothing counts as close or in the way. */
  update(dt: number, eye?: { x: number; y: number; z: number }, me?: { x: number; z: number }): void;
  clear(): void;
  dispose(): void;
}

/** The most a glow may span: its radius for each metre between it and the camera. */
const GLOW_SPAN = 0.22;

/** How much of a cloud goes when it stands right in front of the player's car. Many lie over each other, so nearly all of it. */
const IN_THE_WAY_THIN = 0.93;

/** How a particle is drawn once it would cover a good part of the view, so nothing that burns close by blinds the driver. */
export interface UpClose {
  size: number;
  /** Multiplies its colour. */
  dim: number;
  /** Multiplies its opacity. */
  thin: number;
  /** 0 to 1: how far fire covers what is behind it instead of adding light to it. Smoke always covers. */
  big: number;
}

/**
 * Smoke thins out. Fire loses its glare, or a wreck beside the car would turn a phone's whole screen white: it is
 * a deep orange, and its clouds cover each other instead of adding up. A glow is a light and not a
 * wall, so it also stays small on the screen. `brightest` is the strongest of its three colours.
 */
export function upClose(kind: "smoke" | "fire", glow: boolean, size: number, brightest: number, away: number): UpClose {
  const span = size / Math.max(0.1, away);
  const [from, to] = kind === "smoke" ? [0.12, 0.4] : [0.08, 0.26];
  const t = Math.max(0, Math.min(1, (span - from) / (to - from)));
  const big = t * t * (3 - 2 * t);
  if (kind === "smoke") return { size, dim: 1, thin: 1 - 0.8 * big, big: 0 };
  return { size: glow ? Math.min(size, GLOW_SPAN * away) : size, dim: 1 + (1 / Math.max(1, brightest) - 1) * big, thin: 1 - 0.35 * big, big };
}

const VERTEX = /* glsl */ `
attribute vec4 place;
attribute vec4 tint;
attribute vec3 along;
attribute vec3 look;
varying vec2 vUv;
varying vec4 vTint;
varying float vSoft;
varying float vHeight;
varying float vBig;
void main() {
  vUv = uv;
  vSoft = look.y;
  vec4 centre = modelViewMatrix * vec4(place.xyz, 1.0);
  vec2 corner = position.xy;
  vec3 reach = (modelViewMatrix * vec4(along, 0.0)).xyz;
  float len = length(reach);
  if (len > 0.001) {
    // A streak: long along its flight, thin across it, and turned to face the camera.
    vec3 dir = reach / len;
    vec3 side = normalize(cross(dir, normalize(centre.xyz)) + vec3(1e-5));
    centre.xyz += dir * corner.y * (len + place.w) + side * corner.x * place.w * 2.0;
  } else {
    float s = sin(look.x), c = cos(look.x);
    centre.xy += mat2(c, s, -s, c) * corner * place.w * 2.0;
  }
  // Fade out what is about to fly through the lens: it would hide the street and fill the screen.
  float near = smoothstep(1.0, 5.0, -centre.z);
  vTint = vec4(tint.rgb, tint.a * near);
  vBig = look.z;
  // How high this corner is above the street.
  vHeight = dot(viewMatrix[1].xyz, centre.xyz - viewMatrix[3].xyz);
  gl_Position = near <= 0.0 ? vec4(2.0, 2.0, 2.0, 1.0) : projectionMatrix * centre;
}`;

const FRAGMENT = /* glsl */ `
uniform sampler2D cloud;
uniform float cover;
uniform float lit;
varying vec2 vUv;
varying vec4 vTint;
varying float vSoft;
varying float vHeight;
varying float vBig;
void main() {
  float away = length(vUv - 0.5) * 2.0;
  float glow = max(0.0, 1.0 - away);
  float puff = texture2D(cloud, vUv).r;
  float shape = mix(puff, glow * glow, vSoft);
  // Fade into the street instead of being cut off by it in a straight line.
  float a = shape * vTint.a * smoothstep(0.0, 0.7, vHeight);
  if (a < 0.004) discard;
  vec3 colour = vTint.rgb * mix(1.0, 0.62 + puff * 0.3 + vUv.y * 0.25, lit);
  // Up close the colour is made ready for the screen before it is thinned: the other way round every layer comes
  // out too bright, and a stack of orange clouds adds up to a glaring yellow.
  gl_FragColor = vec4(colour * mix(a, 1.0, vBig), a * mix(cover, 1.0, vBig));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= mix(1.0, a, vBig);
}`;

/** A cloud that fades to nothing at its edge: overlapping soft discs, drawn once. */
function cloudTexture(): CanvasTexture {
  const size = 128;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, size, size);
    ctx.globalCompositeOperation = "lighter";
    let seed = 11;
    const rand = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 4294967296; };
    for (let i = 0; i < 46; i += 1) {
      const angle = rand() * Math.PI * 2;
      const out = Math.sqrt(rand()) * size * 0.29;
      const radius = size * (0.07 + rand() * 0.13);
      const x = size / 2 + Math.cos(angle) * out;
      const y = size / 2 + Math.sin(angle) * out;
      const disc = ctx.createRadialGradient(x, y, 0, x, y, radius);
      disc.addColorStop(0, "rgba(255,255,255,0.34)");
      disc.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = disc;
      ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
    }
  }
  return new CanvasTexture(canvas);
}

const REST: Required<Spawn> = { life: 0, delay: 0, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, size: 0.3, grow: 0, gravity: 0, drag: 0, r: 1, g: 1, b: 1, a: 1, stretch: 0, cool: false, soft: false, own: false };

/** Smoke covers what is behind it; fire mostly adds light to it. */
export function createParticles(count: number, kind: "smoke" | "fire"): ParticleLayer {
  const list: Particle[] = Array.from({ length: count }, () => ({ ...REST, max: 1, turn: 0, spin: 0, dx: 0, dy: 0, dz: 0 }));
  const quad = new PlaneGeometry(1, 1);
  const geometry = new InstancedBufferGeometry();
  geometry.index = quad.index;
  geometry.setAttribute("position", quad.getAttribute("position"));
  geometry.setAttribute("uv", quad.getAttribute("uv"));
  const attribute = (name: string, width: number) => {
    const made = new InstancedBufferAttribute(new Float32Array(count * width), width);
    made.setUsage(DynamicDrawUsage);
    geometry.setAttribute(name, made);
    return made;
  };
  const place = attribute("place", 4);
  const tint = attribute("tint", 4);
  const along = attribute("along", 3);
  const look = attribute("look", 3);
  geometry.instanceCount = 0;
  const cloud = cloudTexture();
  const material = new ShaderMaterial({
    vertexShader: VERTEX, fragmentShader: FRAGMENT, transparent: true, depthWrite: false,
    uniforms: { cloud: { value: cloud }, cover: { value: kind === "smoke" ? 1 : 0.45 }, lit: { value: kind === "smoke" ? 1 : 0 } },
    blending: CustomBlending, blendSrc: OneFactor, blendDst: OneMinusSrcAlphaFactor,
  });
  const mesh = new Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = kind === "smoke" ? 4 : 5;
  mesh.visible = false;
  let next = 0;
  let turns = 0;

  const put = (p: Spawn): Particle => {
    const slot = list[next++ % count]!;
    turns += 2.399963; // the golden angle: every cloud lies differently without a random draw
    return Object.assign(slot, REST, p, { max: p.life, turn: turns % (Math.PI * 2), spin: turns % 1 - 0.5, dx: 0, dy: 0, dz: 0 });
  };

  return {
    mesh,
    spawn(p) { put(p); },
    streak(p) {
      const slot = put({ life: p.life, x: (p.x + p.toX) / 2, y: (p.y + p.toY) / 2, z: (p.z + p.toZ) / 2, size: p.size, r: p.r, g: p.g, b: p.b, soft: true });
      slot.dx = p.toX - p.x; slot.dy = p.toY - p.y; slot.dz = p.toZ - p.z;
    },
    update(dt, eye, me) {
      let live = 0;
      for (const p of list) {
        if (p.life <= 0) continue;
        if (p.delay > 0) { p.delay -= dt; continue; }
        p.life -= dt;
        if (p.life <= 0) continue;
        const slow = Math.exp(-p.drag * dt);
        p.vx *= slow; p.vz *= slow; p.vy = p.vy * slow - p.gravity * dt;
        p.x += p.vx * dt; p.z += p.vz * dt;
        p.y = Math.max(0.05, p.y + p.vy * dt);
        p.size += p.grow * dt;
        p.turn += p.spin * dt;
        if (p.size <= 0) { p.life = 0; continue; }
        const left = p.life / p.max;
        // In quickly, out slowly.
        const fade = Math.min(1, left * 1.7) * (p.max > 0.3 ? Math.min(1, (1 - left) * 9 + 0.3) : 1);
        const heat = p.cool ? left : 1;
        const red = p.r * (0.45 + 0.55 * heat);
        const green = p.g * (0.22 + 0.78 * heat);
        const blue = p.b * heat * heat;
        // A streak is thin however near it is.
        const line = p.stretch > 0 || p.dx !== 0 || p.dy !== 0 || p.dz !== 0;
        const near = upClose(kind, p.soft && !line, p.size, Math.max(red, green, blue), eye && !line ? Math.hypot(p.x - eye.x, p.y - eye.y, p.z - eye.z) : Infinity);
        const clear = eye && me && !line && !p.own ? 1 - IN_THE_WAY_THIN * cloudInTheWay(eye, me, p) : 1;
        place.setXYZW(live, p.x, p.y, p.z, near.size);
        // Yellow is almost as bright as white, so fire up close is a deep orange.
        tint.setXYZW(live, red * near.dim, green * near.dim * (1 - 0.55 * near.big), blue * near.dim * (1 - 0.7 * near.big), p.a * fade * near.thin * clear);
        along.setXYZ(live, p.dx + p.vx * p.stretch, p.dy + p.vy * p.stretch, p.dz + p.vz * p.stretch);
        look.setXYZ(live, p.turn, p.soft || p.stretch > 0 ? 1 : 0, near.big);
        live += 1;
      }
      geometry.instanceCount = live;
      mesh.visible = live > 0;
      if (live === 0) return;
      for (const [attributeToSend, width] of [[place, 4], [tint, 4], [along, 3], [look, 3]] as const) {
        attributeToSend.clearUpdateRanges();
        attributeToSend.addUpdateRange(0, live * width);
        attributeToSend.needsUpdate = true;
      }
    },
    clear() { for (const p of list) p.life = 0; geometry.instanceCount = 0; mesh.visible = false; },
    dispose() { quad.dispose(); geometry.dispose(); material.dispose(); cloud.dispose(); },
  };
}
