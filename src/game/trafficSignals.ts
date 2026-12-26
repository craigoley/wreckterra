import { BoxGeometry, CircleGeometry, Color, CylinderGeometry, Float32BufferAttribute, type BufferGeometry } from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

export type SignalStyle = "vertical" | "horizontal";
type SignalLamp = "red" | "green";

export const SIGNAL_POST_HEIGHT = 5.4;

export function createSignalPostGeometry(): BufferGeometry {
  const pole = new CylinderGeometry(0.09, 0.09, SIGNAL_POST_HEIGHT, 8).translate(0, SIGNAL_POST_HEIGHT / 2, 0);
  const arm = new BoxGeometry(1, 0.12, 0.12).translate(0.5, SIGNAL_POST_HEIGHT - 0.06, 0);
  const geometry = mergeGeometries([pole, arm]);
  pole.dispose();
  arm.dispose();
  return geometry;
}

function paint(geometry: BufferGeometry, hex: string): BufferGeometry {
  const { r, g, b } = new Color(hex);
  const count = geometry.getAttribute("position").count;
  const colours = new Float32Array(count * 3);
  for (let i = 0; i < count; i += 1) colours.set([r, g, b], i * 3);
  geometry.setAttribute("color", new Float32BufferAttribute(colours, 3));
  return geometry;
}

export function createSignalHeadGeometry(style: SignalStyle, lit: SignalLamp): BufferGeometry {
  const horizontal = style === "horizontal";
  const housing = paint(new BoxGeometry(horizontal ? 1 : 0.36, horizontal ? 0.36 : 1, 0.28), "#1d2023");
  // Seen from +z, +x is the driver's right.
  const lenses = (["red", "amber", "green"] as const).map((lamp, i) => {
    const offset = (1 - i) * 0.31;
    const colour = lamp !== lit ? "#2b2b2b" : lit === "red" ? "#ff3b2f" : horizontal ? "#19d3b0" : "#2fe08a";
    return paint(new CircleGeometry(0.12, 12).translate(horizontal ? offset : 0, horizontal ? 0 : offset, 0.145), colour);
  });
  const parts = [housing, ...lenses];
  const geometry = mergeGeometries(parts);
  for (const part of parts) part.dispose();
  return geometry;
}

export function signalLit(heading: number): SignalLamp {
  return Math.abs(Math.cos(heading)) >= Math.abs(Math.sin(heading)) ? "green" : "red";
}
