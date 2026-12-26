/**
 * Tells a tap that picks a place from every other touch of the map.
 *
 * MapLibre reports a click for the first tap of a double tap and none for the second, and a double tap at the closest
 * zoom moves nothing. So a tap waits until no second one can follow, and the second touch itself says what it is: one
 * finger near the same spot makes a double tap (or a tap and drag, which zooms too), two fingers are a pinch.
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

export function watchTaps(map: Pick<MapLibreMap, "on">, { onTap, onBusy }: Taps) {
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
  /** A double tap is over. A third quick tap on the same spot goes on zooming, so it picks nothing either. */
  const doubled = (x: number, y: number) => {
    last = { x, y, at: performance.now() };
    forget();
  };
  const release = () => { held = false; update(); };

  map.on("mousedown", ({ originalEvent }: MapMouseEvent) => {
    // The other buttons open a menu, and then the page never hears of their release.
    if (originalEvent.button !== 0 || originalEvent.ctrlKey) return;
    held = true;
    update();
  });
  window.addEventListener("mouseup", release);
  window.addEventListener("blur", release);
  map.on("touchstart", ({ point, originalEvent }: MapTouchEvent) => {
    held = true;
    if (originalEvent.touches.length > 1) {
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
    if (originalEvent.touches.length > 0) return;
    held = false;
    if (second && last) doubled(last.x, last.y);
    update();
  };
  map.on("touchend", lift);
  map.on("touchcancel", lift);
  map.on("click", ({ lngLat, point }: MapMouseEvent) => {
    if (again(point)) {
      doubled(point.x, point.y);
      return;
    }
    clearTimeout(waiting);
    last = { x: point.x, y: point.y, at: performance.now() };
    pending = lngLat;
    waiting = window.setTimeout(drop, DOUBLE_TAP_MS);
    update();
  });

  return {
    /** Another place was picked, so a tap that still waits no longer counts. */
    forget,
    stop() {
      clearTimeout(waiting);
      clearTimeout(calm);
      window.removeEventListener("mouseup", release);
      window.removeEventListener("blur", release);
      if (busy) onBusy(false);
    },
  };
}
