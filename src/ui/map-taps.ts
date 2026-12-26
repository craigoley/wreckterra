/**
 * Tells a tap that picks a place from every other touch of the map.
 *
 * MapLibre zooms on a double tap in two ways. When it sees two quick touches it keeps the second one's click to itself;
 * otherwise the browser sends that click and a double click right behind it. At the closest zoom neither moves the map.
 * So a tap waits until no second one can follow. A second finger on the same spot holds it back, and its click, if there
 * is one, counts as a tap of its own unless a double click follows. Two fingers are a pinch, and the tap before it stands.
 */
import type { Map as MapLibreMap, MapMouseEvent, MapTouchEvent } from "maplibre-gl";

/** MapLibre takes two taps less than 500 ms and 30 pixels apart for a double tap. */
const DOUBLE_TAP_MS = 520;
const DOUBLE_TAP_PX = 30;
/** A gesture leaves the map gliding or zooming a moment after the finger is gone. */
const AFTERGLOW_MS = 100;

interface Taps {
  /** A single tap at this spot. */
  onTap(at: { lat: number; lng: number }): void;
  /** True from the first touch of the map until every finger is gone and no tap waits any more. */
  onBusy(busy: boolean): void;
}

export function watchTaps(map: Pick<MapLibreMap, "on" | "getCanvasContainer">, { onTap, onBusy }: Taps) {
  let last: { x: number; y: number; at: number } | null = null;
  /** The spot of a single tap that may still turn out to be half of a double tap. */
  let pending: { lat: number; lng: number } | null = null;
  let waiting = 0;
  let calm = 0;
  let held = false;
  let busy = false;
  /** The touch that is on the map now began as the second one of a double tap. */
  let second = false;

  const update = () => {
    clearTimeout(calm);
    if (held || waiting || second) {
      if (!busy) onBusy(true);
      busy = true;
    } else if (busy) {
      calm = window.setTimeout(() => { busy = false; onBusy(false); }, AFTERGLOW_MS);
    }
  };
  const forget = () => {
    clearTimeout(waiting);
    waiting = 0;
    second = false;
    pending = null;
    update();
  };
  const drop = () => {
    const spot = pending;
    forget();
    if (spot) onTap(spot);
  };
  const again = ({ x, y }: { x: number; y: number }) => last !== null && performance.now() - last.at < DOUBLE_TAP_MS && Math.hypot(x - last.x, y - last.y) < DOUBLE_TAP_PX;
  const onMap = (target: EventTarget | null) => map.getCanvasContainer().contains(target as Node);
  /** Only fingers on the map count: another one may rest beside it, and its end is told to whatever it rests on. */
  const fingers = ({ touches }: TouchEvent) => Array.from(touches).filter(({ target }) => onMap(target)).length;
  /** A press on something else, such as Play or a favourite, comes after the tap: the pin drops first. */
  const elsewhere = ({ target }: Event) => { if (waiting && !onMap(target)) drop(); };
  const release = () => { held = false; update(); };

  map.on("mousedown", ({ originalEvent }: MapMouseEvent) => {
    // The other buttons open a menu, and then the page never hears of their release.
    if (originalEvent.button !== 0 || originalEvent.ctrlKey) return;
    held = true;
    update();
  });
  window.addEventListener("mouseup", release);
  window.addEventListener("blur", release);
  window.addEventListener("pointerdown", elsewhere, true);
  map.on("touchstart", ({ point, originalEvent }: MapTouchEvent) => {
    held = true;
    if (fingers(originalEvent) > 1) {
      // A pinch, wherever it began: the tap before it stands.
      if (second) drop();
    } else if (again(point)) {
      clearTimeout(waiting);
      waiting = 0;
      second = true;
    }
    update();
  });
  const lift = ({ originalEvent }: MapTouchEvent) => {
    if (fingers(originalEvent) > 0) return;
    held = false;
    if (second) forget();
    update();
  };
  map.on("touchend", lift);
  map.on("touchcancel", lift);
  map.on("click", ({ lngLat, point }: MapMouseEvent) => {
    clearTimeout(waiting);
    last = { x: point.x, y: point.y, at: performance.now() };
    pending = lngLat;
    waiting = window.setTimeout(drop, DOUBLE_TAP_MS);
    update();
  });

  map.on("dblclick", forget);

  return {
    /** Another place was picked, so a tap that still waits no longer counts. */
    forget,
    stop() {
      clearTimeout(waiting);
      clearTimeout(calm);
      window.removeEventListener("mouseup", release);
      window.removeEventListener("blur", release);
      window.removeEventListener("pointerdown", elsewhere, true);
      if (busy) onBusy(false);
    },
  };
}
