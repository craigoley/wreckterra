import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import App from "../../src/App";
import type { LatLon } from "../../src/maps/city-cache";
import type { LiveCityOutcome } from "../../src/maps/tile-city";
import { barOnScreen } from "../../src/ui/page-zoom";
import { NOMINATIM_ATTRIBUTION, type Place, type PlaceSearch, type PlaceSearchResult } from "../../src/ui/place-search";
import { createMapLibreMap, type MapFactory, type MapOptions } from "../../src/ui/StartScreen";

const PITTSBURGH: Place = { name: "Pittsburgh, Pennsylvania", lat: 40.4417, lon: -79.99 };
const PITTSBURG: Place = { name: "Pittsburg, Kansas", lat: 37.41, lon: -94.7 };

/** A stand-in for MapLibre's own classes: it records the camera and lets a test tap and move the map. */
const gl = vi.hoisted(() => ({ handlers: new Map<string, (event?: unknown) => void>(), flyTo: vi.fn(), inView: true, zoom: 11, options: {} as Record<string, unknown>, still: vi.fn(), canvas: null as unknown as HTMLElement }));
vi.mock("maplibre-gl/dist/maplibre-gl-worker.mjs?url", () => ({ default: "" }));
vi.mock("maplibre-gl", () => ({
  setWorkerUrl: () => undefined,
  NavigationControl: class {},
  Marker: class { setLngLat() { return this; } addTo() { return this; } remove() { return this; } },
  Map: class {
    touchZoomRotate = { disableRotation: () => gl.still("touch") };
    keyboard = { disableRotation: () => gl.still("keys") };
    constructor(options: Record<string, unknown>) { gl.options = options; gl.canvas = document.createElement("div"); }
    on(name: string, run: (event?: unknown) => void) { gl.handlers.set(name, run); }
    addControl() { return this; }
    flyTo(camera: unknown) { gl.flyTo(camera); }
    getZoom() { return gl.zoom; }
    getCanvasContainer() { return gl.canvas; }
    getBounds() { return { contains: () => gl.inView }; }
    remove() { return undefined; }
  },
}));

const scrolled = vi.fn();
beforeEach(() => { Element.prototype.scrollIntoView = scrolled; });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  localStorage.clear();
  scrolled.mockClear();
  gl.flyTo.mockClear();
});

async function open(answer: () => Promise<PlaceSearchResult> = async () => ({ ok: true, places: [PITTSBURGH, PITTSBURG] })) {
  const show = vi.fn();
  let options: MapOptions;
  const createMap: MapFactory = async (_host, given) => { options = given; return { show, destroy: () => undefined }; };
  const search: PlaceSearch = { attribution: NOMINATIM_ATTRIBUTION, search: vi.fn(answer) };
  const loadCity = vi.fn(() => new Promise<LiveCityOutcome>(() => undefined));
  render(<App createMap={createMap} loadCity={loadCity} search={search} />);
  await waitFor(() => expect(show).toHaveBeenCalled());
  show.mockClear();
  return { show, loadCity, tap: (point: LatLon) => act(() => options.onPick(point)), touch: (open: boolean) => act(async () => options.onBusy!(open)), pinInView: (inView: boolean) => act(() => options.onPinInView!(inView)) };
}

const box = () => screen.getByLabelText<HTMLInputElement>("Search for a place");
const selected = () => screen.getByText("Selected place:").textContent;
function look(name: string) {
  box().focus();
  fireEvent.change(box(), { target: { value: name } });
  fireEvent.submit(screen.getByRole("search"));
}

it("goes to the best match of a search at once, brings the map into view and puts the keyboard away", async () => {
  const { show, loadCity } = await open();
  look("Pittsburgh");
  expect(document.activeElement).not.toBe(box());
  await waitFor(() => expect(show).toHaveBeenLastCalledWith(PITTSBURGH, true));
  expect(selected()).toContain(PITTSBURGH.name);
  expect(scrolled.mock.contexts[0]).toBe(screen.getByRole("application").parentElement);

  // The other matches stay one tap away, and the map follows.
  expect(screen.getByRole("button", { name: PITTSBURGH.name }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: PITTSBURG.name }));
  expect(show).toHaveBeenLastCalledWith(PITTSBURG, true);
  expect(selected()).toContain(PITTSBURG.name);
  expect(loadCity.mock.calls.length).toBe(0);
});

it("goes to a place that was found before the map had loaded", async () => {
  const show = vi.fn();
  let loaded: () => void = () => undefined;
  const createMap: MapFactory = () => new Promise((resolve) => { loaded = () => resolve({ show, destroy: () => undefined }); });
  render(<App createMap={createMap} loadCity={() => new Promise(() => undefined)} search={{ attribution: "", search: async () => ({ ok: true, places: [PITTSBURGH] }) }} />);
  look("Pittsburgh");
  await waitFor(() => expect(selected()).toContain(PITTSBURGH.name));
  await act(async () => loaded());
  expect(show.mock.calls).toEqual([[PITTSBURGH, true]]);
});

it("goes to a found place once when the map loads the moment the place appears", async () => {
  const show = vi.fn();
  let loaded: () => void = () => undefined;
  const createMap: MapFactory = () => new Promise((resolve) => { loaded = () => resolve({ show, destroy: () => undefined }); });
  const { container } = render(<App createMap={createMap} loadCity={() => new Promise(() => undefined)} search={{ attribution: "", search: async () => ({ ok: true, places: [PITTSBURGH] }) }} />);
  // An observer runs right behind the change on the page, before React tells the map about it.
  const watch = new MutationObserver(() => { if (selected()?.includes(PITTSBURGH.name)) loaded(); });
  watch.observe(container, { subtree: true, childList: true, characterData: true, attributes: true });
  look("Pittsburgh");
  try {
    await waitFor(() => expect(show).toHaveBeenCalled());
    await act(async () => undefined);
  } finally { watch.disconnect(); }
  expect(show.mock.calls).toEqual([[PITTSBURGH, true]]);
});

it("keeps the place a player picked while the search was still running", async () => {
  let answer: (result: PlaceSearchResult) => void = () => undefined;
  const { tap, touch } = await open(() => new Promise((resolve) => { answer = resolve; }));
  // The first result again, picked while a second search runs.
  look("Pittsburgh");
  await act(async () => answer({ ok: true, places: [PITTSBURGH] }));
  look("Pittsburg");
  fireEvent.click(screen.getByRole("button", { name: PITTSBURGH.name }));
  await act(async () => answer({ ok: true, places: [PITTSBURG] }));
  expect(selected()).toContain(PITTSBURGH.name);

  // A tap on the map whose pin is still on its way: the answer waits, and gives way once the pin drops.
  look("Pittsburg");
  await touch(true);
  await act(async () => answer({ ok: true, places: [PITTSBURG] }));
  tap({ lat: 48.85, lon: 2.35 });
  await touch(false);
  expect(selected()).toContain("48.8500, 2.3500");

  // The tap was half of a double tap, so it picked nothing.
  look("Pittsburg");
  await touch(true);
  await act(async () => answer({ ok: true, places: [PITTSBURG, PITTSBURGH] }));
  expect(selected()).toContain("48.8500, 2.3500");
  // The new results would push the map away under the finger.
  expect(screen.queryByRole("button", { name: PITTSBURGH.name })).toBeNull();
  await touch(false);
  expect(screen.getByRole("button", { name: PITTSBURGH.name })).toBeTruthy();
  expect(selected()).toContain(PITTSBURG.name);

  look("Pittsburgh");
  tap({ lat: 51.5, lon: -0.12 });
  await act(async () => answer({ ok: true, places: [PITTSBURGH] }));
  expect(selected()).toContain("51.5000, -0.1200");
  expect(screen.getByRole("button", { name: PITTSBURGH.name }).getAttribute("aria-pressed")).toBe("false");
});

it("never shows one place on the map while another is selected: a favourite covers the map until the player shows it", async () => {
  localStorage.setItem("wreckterra.favourite-places.v1", JSON.stringify([PITTSBURG]));
  const { show, tap } = await open();
  // Even a spot beside the favourite is another place.
  tap({ lat: PITTSBURG.lat + 0.0005, lon: PITTSBURG.lon });
  show.mockClear();
  fireEvent.click(screen.getByRole("button", { name: PITTSBURG.name }));
  expect(screen.getByRole("application", { hidden: true }).hasAttribute("inert")).toBe(true);
  expect(show).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Show on the map" }));
  expect(show).toHaveBeenLastCalledWith(PITTSBURG, true);
  expect(screen.queryByRole("button", { name: "Show on the map" })).toBeNull();
  expect(screen.getByRole("application").hasAttribute("inert")).toBe(false);
});

it("offers the way back when the pin has left the map", async () => {
  const { show, pinInView } = await open();
  expect(screen.queryByRole("button", { name: "Back to the pin" })).toBeNull();
  pinInView(false);
  fireEvent.click(screen.getByRole("button", { name: "Back to the pin" }));
  expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ lat: 40.758 }), true);
});

it("drops a pin on a tap, none on a double tap, and comes neither too far nor too close to a place", async () => {
  vi.useFakeTimers();
  const onPick = vi.fn();
  const onPinInView = vi.fn();
  const onBusy = vi.fn();
  const map = await createMapLibreMap(document.createElement("div"), { center: PITTSBURGH, onPick, onBusy, onPinInView, onProblem: () => undefined });
  // Only a map that never turns can tell from its edges whether the pin is in view.
  expect(gl.options).toMatchObject({ dragRotate: false, touchPitch: false });
  expect(gl.still.mock.calls).toEqual([["touch"], ["keys"]]);
  const click = (x = 50) => gl.handlers.get("click")!({ lngLat: { lat: 1, lng: 2 }, point: { x, y: 50 } });
  const touching = (onMap: number, beside: number) => [...Array(onMap).fill({ target: gl.canvas }), ...Array(beside).fill({ target: document.body })];
  const down = (x = 50, fingers = 1, beside = 0) => gl.handlers.get("touchstart")!({ point: { x, y: 50 }, originalEvent: { touches: touching(fingers, beside) } });
  const lift = (left = 0, beside = 0) => gl.handlers.get("touchend")!({ originalEvent: { touches: touching(left, beside) } });
  const wait = (ms: number) => vi.advanceTimersByTime(ms);
  const tap = (x = 50) => { down(x); wait(60); lift(); click(x); };
  tap();
  expect(onBusy.mock.calls).toEqual([[true]]);
  wait(1000);
  expect(onPick.mock.calls).toEqual([[{ lat: 1, lon: 2 }]]);
  expect(onBusy.mock.calls).toEqual([[true], [false]]);

  // MapLibre hands on no click for the second touch of a double tap, and at the closest zoom it moves nothing.
  onPick.mockClear();
  tap();
  wait(400);
  down();
  wait(700);
  // Until the finger is gone the map still belongs to it, and a search that answers now has to wait.
  expect(onBusy).toHaveBeenLastCalledWith(true);
  lift();
  expect(onBusy).toHaveBeenLastCalledWith(true);
  wait(200);
  expect(onBusy).toHaveBeenLastCalledWith(false);
  // Another finger beside the map neither makes a pinch nor keeps the map busy once the one on the map is gone.
  wait(1000);
  down(50, 1, 1);
  expect(onBusy).toHaveBeenLastCalledWith(true);
  lift(0, 1);
  wait(200);
  expect(onBusy).toHaveBeenLastCalledWith(false);
  // When the second finger stays down longer, the browser sends its click, and a double click right behind it.
  wait(1000);
  tap();
  wait(100);
  down();
  wait(450);
  lift();
  click();
  gl.handlers.get("dblclick")!();
  wait(1000);
  expect(onPick).not.toHaveBeenCalled();
  // A tap after the double tap is a tap again.
  tap();
  wait(200);
  down();
  lift();
  wait(350);
  tap();
  wait(1000);
  expect(onPick).toHaveBeenCalledTimes(1);
  onPick.mockClear();
  // With a mouse there are two clicks and a double click.
  click();
  wait(300);
  click();
  gl.handlers.get("dblclick")!();
  wait(1000);
  expect(onPick).not.toHaveBeenCalled();
  // A menu button that is never seen to come up doesn't hold a search back.
  gl.handlers.get("mousedown")!({ originalEvent: { button: 2, ctrlKey: false } });
  expect(onBusy).toHaveBeenLastCalledWith(false);
  gl.handlers.get("mousedown")!({ originalEvent: { button: 0, ctrlKey: false } });
  expect(onBusy).toHaveBeenLastCalledWith(true);
  window.dispatchEvent(new Event("mouseup"));
  wait(200);
  expect(onBusy).toHaveBeenLastCalledWith(false);

  // Two taps in different spots are two taps, and the last one counts.
  tap();
  wait(300);
  tap(200);
  wait(1000);
  expect(onPick).toHaveBeenCalledTimes(1);
  // Two fingers around the spot of a tap are a pinch, whether they land together or one after the other.
  tap();
  wait(200);
  down(50, 2);
  wait(1000);
  lift(1);
  lift();
  expect(onPick).toHaveBeenCalledTimes(2);
  wait(1000);
  tap();
  wait(200);
  down(52);
  down(50, 2);
  wait(1000);
  lift(1);
  lift();
  wait(1000);
  expect(onPick).toHaveBeenCalledTimes(3);
  expect(onBusy).toHaveBeenLastCalledWith(false);

  // Play or a favourite pressed right after a tap comes second: the pin drops first, and only once.
  onPick.mockClear();
  tap();
  gl.canvas.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(onPick).not.toHaveBeenCalled();
  document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(onPick).toHaveBeenCalledTimes(1);
  wait(1000);
  expect(onPick).toHaveBeenCalledTimes(1);

  for (const [zoom, closer] of [[3, 13], [14, 14], [20, 15]] as const) {
    gl.zoom = zoom;
    map.show(PITTSBURG, true);
    expect(gl.flyTo).toHaveBeenLastCalledWith({ center: [PITTSBURG.lon, PITTSBURG.lat], zoom: closer });
  }
  gl.inView = false;
  gl.handlers.get("moveend")!();
  expect(onPinInView).toHaveBeenLastCalledWith(false);
  map.show(PITTSBURG, true);
  expect(onPinInView).toHaveBeenLastCalledWith(true);
  // A tap on a spot in view, after the last pin had left it.
  gl.handlers.get("moveend")!();
  gl.inView = true;
  map.show(PITTSBURGH, false);
  expect(onPinInView).toHaveBeenLastCalledWith(true);
});

it("keeps Play on the screen while the keyboard is open or the page is enlarged", async () => {
  const view = Object.assign(new EventTarget(), { scale: 1, pageLeft: 0, pageTop: 100, offsetLeft: 0, offsetTop: 0, width: 390, height: 660 });
  vi.stubGlobal("visualViewport", view);
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => { run(0); return 0; });
  await open();
  const bar = () => screen.getByRole("button", { name: "Play" }).parentElement!;
  expect(bar().getAttribute("style")).toBeNull();

  act(() => box().focus());
  view.height = 340;
  act(() => { view.dispatchEvent(new Event("resize")); });
  expect(bar().style.top).toBe("440px");
  act(() => box().blur());
  expect(bar().style.top).toBe("");

  Object.assign(view, { scale: 2, pageLeft: 60, pageTop: 300, width: 195, height: 330 });
  act(() => { view.dispatchEvent(new Event("scroll")); });
  expect(bar().style).toMatchObject({ position: "absolute", left: "60px", top: "630px", width: "390px", transform: "scale(0.5) translateY(-100%)" });
  // Every touch moves the enlarged page then, the map included, so the player can get out.
  expect(document.documentElement.classList.contains("page-enlarged")).toBe(true);
  cleanup();
  expect(document.documentElement.classList.contains("page-enlarged")).toBe(false);
  expect(barOnScreen(view)).toMatchObject({ width: 390, top: 630 });
});

it("never lets a pinch enlarge the page, and lets one shrink a page that is enlarged", async () => {
  const view = Object.assign(new EventTarget(), { scale: 1, pageLeft: 0, pageTop: 0, width: 390, height: 660 });
  vi.stubGlobal("visualViewport", view);
  await open();
  const pinch = () => !fireEvent(screen.getByRole("application"), new Event("gesturestart", { bubbles: true, cancelable: true }));
  expect(pinch()).toBe(true);
  view.scale = 2;
  expect(pinch()).toBe(false);
  const change = (scale: number) => !fireEvent(document.body, Object.assign(new Event("gesturechange", { bubbles: true, cancelable: true }), { scale }));
  // Safari: only fingers that keep coming closer.
  expect([1.1, 0.9, 0.7, 0.85, 0.7, 0.6].map(change)).toEqual([true, false, false, true, false, false]);

  // Elsewhere a pinch can't be stopped halfway, so none begins, and fingers that come closer reset the page at once.
  vi.useFakeTimers();
  const meta = document.head.appendChild(document.createElement("meta"));
  meta.name = "viewport";
  meta.content = "width=device-width,initial-scale=1";
  const fingers = (gap: number) => ({ touches: [{ clientX: 100, clientY: 100 }, { clientX: 100, clientY: 100 + gap }] });
  fireEvent.touchStart(document.body, fingers(100));
  for (const gap of [90, 150, 200]) fireEvent.touchMove(document.body, fingers(gap));
  expect(meta.content).toBe("width=device-width,initial-scale=1");
  fireEvent.touchMove(document.body, fingers(70));
  expect(meta.content).toBe("width=1,initial-scale=1,maximum-scale=1");
  fireEvent.touchMove(document.body, fingers(60));
  vi.advanceTimersByTime(200);
  expect(meta.content).toBe("width=device-width,initial-scale=1");
  view.scale = 1;
  fireEvent.touchMove(document.body, fingers(10));
  expect(meta.content).toBe("width=device-width,initial-scale=1");
  meta.remove();

  const css = readFileSync("src/styles.css", "utf8");
  expect(css).toMatch(/^html, body \{ touch-action: pan-x pan-y; \}$/m);
  // An iPhone enlarges the page for a field with text under 16px.
  for (const field of ["share-link", "backup textarea"]) expect(css.match(new RegExp(`^\\.${field} \\{[^}]*font(?:-size)?: 1rem`, "m")), field).not.toBeNull();
});
