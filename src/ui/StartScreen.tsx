/**
 * Start screen: the first thing the player sees. Pick a real place on a world map (or from the
 * suggestions, favourites, recent places, or a name search), choose a car, and start a run.
 *
 * INVARIANT menus-start-play: starting a run requires an explicit Play, retry, Training, Restart, World Drive or Continue action.
 * Picking a place only changes the selection.
 *
 * `useStartFlow` owns the flow (start -> loading -> playing, or refused) so `App` can drive it; the
 * map is created through the `MapFactory` seam so tests (and devices without WebGL) can replace it.
 */
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { VehicleScene, VEHICLES, type Vehicle } from "../game/VehicleScene";
import type { LatLon } from "../maps/city-cache";
import type { CityData } from "../maps/city-compiler";
import { LIVE_HALF_SIZE_M, OPENMAPTILES_ATTRIBUTION, liveCityPointProblem, type LiveCityFailureKind, type LiveCityOutcome } from "../maps/tile-city";
import { DEFAULT_MENU_DIFFICULTY, DIFFICULTIES, isDifficulty, type Difficulty } from "../sim/difficulty";
import { useBarOnScreen } from "./page-zoom";
import type { Place, PlaceSearch } from "./place-search";

/* ------------------------------------------------------------------ places */

export const MIDTOWN: Place = { name: "Midtown Manhattan, New York", lat: 40.758, lon: -73.9855 };
export const SUGGESTED_PLACES: readonly Place[] = [
  MIDTOWN,
  { name: "The Loop, Chicago", lat: 41.8819, lon: -87.6278 },
  { name: "Downtown San Francisco", lat: 37.7879, lon: -122.4075 },
  { name: "Shibuya, Tokyo", lat: 35.6595, lon: 139.7005 },
];
/** What the refused screen calls the pinned city it offers a place that has no copy of its own. */
export const MIDTOWN_OFFER = "Midtown";
export const RECENT_KEY = "wreckterra.recent-places.v1";
export const MAX_RECENT = 5;
const FAVOURITE_KEY = "wreckterra.favourite-places.v1";
const MAX_FAVOURITES = 12;
export const WORLD_DRIVE_CHECKPOINT_KEY = "wreckterra.world-drive-checkpoint.v1";
export const MAP_STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";

export const DIFFICULTY_KEY = "wreckterra.difficulty.v1";

type PlaceStorage = Pick<Storage, "getItem" | "setItem">;
type StartStorage = PlaceStorage & Pick<Storage, "removeItem">;

/** The saved difficulty. A missing, unknown or unreadable value is Easy. */
export function readDifficulty(storage: PlaceStorage | null): Difficulty {
  try {
    const value = storage?.getItem(DIFFICULTY_KEY);
    return isDifficulty(value) ? value : DEFAULT_MENU_DIFFICULTY;
  } catch {
    return DEFAULT_MENU_DIFFICULTY;
  }
}

function isPlace(value: unknown): value is Place {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.name === "string" && typeof v.lat === "number" && typeof v.lon === "number" && Number.isFinite(v.lat) && Number.isFinite(v.lon);
}

export function readDriveCheckpoint(storage: Pick<Storage, "getItem"> | null): Place | null {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(WORLD_DRIVE_CHECKPOINT_KEY) ?? "null");
    return isPlace(parsed) && parsed.name.trim() && !liveCityPointProblem(parsed) ? parsed : null;
  } catch (_error) {
    // A corrupt value or denied storage leaves no checkpoint to offer.
    return null;
  }
}

function readPlaces(storage: PlaceStorage | null, key: string, limit: number): Place[] {
  if (!storage) return [];
  try {
    const parsed: unknown = JSON.parse(storage.getItem(key) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter(isPlace).slice(0, limit) : [];
  } catch {
    return [];
  }
}

/** The last places played, newest first. Anything unreadable is treated as no history. */
export function readRecentPlaces(storage: PlaceStorage | null): Place[] {
  return readPlaces(storage, RECENT_KEY, MAX_RECENT);
}

function samePlace(a: Place, b: Place): boolean {
  return a.name === b.name || (Math.abs(a.lat - b.lat) < 0.001 && Math.abs(a.lon - b.lon) < 0.001);
}

/** Put a place at the front of the history (one entry per spot, five at most) and return the new list. */
export function rememberPlace(storage: PlaceStorage | null, place: Place): Place[] {
  const next = [place, ...readRecentPlaces(storage).filter((p) => !samePlace(p, place))].slice(0, MAX_RECENT);
  try { storage?.setItem(RECENT_KEY, JSON.stringify(next)); } catch { return next; }
  return next;
}

/** A tap on a wrapped world map can report a longitude past +-180; bring it back and clamp the latitude. */
export function normalisePoint(point: LatLon): LatLon {
  const lon = ((((point.lon + 180) % 360) + 360) % 360) - 180;
  return { lat: Math.max(-90, Math.min(90, point.lat)), lon };
}

export function describePoint(point: LatLon): string {
  return `Dropped pin (${point.lat.toFixed(4)}, ${point.lon.toFixed(4)})`;
}

/** The square the match covers around a point, as a closed GeoJSON ring of [lon, lat] corners. */
export function playAreaRing(point: LatLon, halfSizeM: number = LIVE_HALF_SIZE_M): [number, number][] {
  const lat = Math.max(-85, Math.min(85, point.lat));
  const dLat = halfSizeM / 111_320;
  const dLon = halfSizeM / (111_320 * Math.cos((lat * Math.PI) / 180));
  return [[point.lon - dLon, lat - dLat], [point.lon + dLon, lat - dLat], [point.lon + dLon, lat + dLat], [point.lon - dLon, lat + dLat], [point.lon - dLon, lat - dLat]];
}

/* ------------------------------------------------------------------ the flow */

export type DriveCityLoader = (point: LatLon, report: (message: string) => void, signal: AbortSignal) => Promise<LiveCityOutcome>;

export interface StartFlowDeps {
  /** Build a live city for a point, reporting progress messages as it goes. */
  loadCity(point: LatLon, report: (message: string) => void): Promise<LiveCityOutcome>;
  loadDriveCity: DriveCityLoader;
  /** The pinned Midtown city offered when a refused place has no copy of its own; null when it could not be read. */
  pinned: CityData | null;
  /** Loads a tour city's own pinned copy; null for a place that has none, which is offered Midtown. */
  pinnedCopy?(place: Place): (() => Promise<CityData>) | null;
  storage?: StartStorage | null;
}

type LiveRun = "match" | "drive" | "continue";

export type FlowPhase =
  | { name: "start" }
  | { name: "loading"; place: Place; message: string }
  /** `offer` names the pinned city the screen may play instead, or is null when there is none. */
  | { name: "refused"; place: Place; kind: LiveCityFailureKind; reason: string; offer: string | null; run: LiveRun }
  | { name: "playing"; place: Place; city: CityData; live: boolean; training: boolean; drive: boolean };

export interface PickedPlace { place: Place; /** True when the map should fly to it (a list or search pick, not a tap on the map). */ fly: boolean }

export interface StartFlow {
  phase: FlowPhase;
  picked: PickedPlace;
  mapPicked: PickedPlace;
  recent: Place[];
  favourites: Place[];
  checkpoint: Place | null;
  /** The bot difficulty the next match runs on; Easy until the player picks another. */
  difficulty: Difficulty;
  /** Choose a difficulty and remember it. Never starts a match. */
  setDifficulty(level: Difficulty): void;
  pinnedAvailable: boolean;
  pick(place: Place, fly: boolean): void;
  pickFavourite(place: Place): void;
  /** The player asks to see the selected place on the map, a favourite included. */
  showPicked(): void;
  toggleFavourite(place: Place): void;
  /** Request a live match from Play. */
  play(place: Place): void;
  /** Start a World Drive from a live square. */
  drive(place: Place): void;
  continueDrive(): void;
  forgetDrive(): void;
  retry(): void;
  /** Before a match starts over: change to the fuller copy of the place, if it is there by now. True when it changed. */
  takeFuller(): boolean;
  /** Follow and save the active square after a crossing. */
  enterDriveCity(city: CityData): void;
  /** Play the pinned city a refusal offers: the place's own copy, or Midtown when it has none. */
  playPinned(): void;
  /** Start a training run in the pinned Midtown city. Called only from the Training button; never loads a city. */
  train(): void;
  /** Back to the start screen (also cancels a load in progress). */
  changePlace(): void;
}

function defaultStorage(): StartStorage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}

export function useStartFlow(deps: StartFlowDeps): StartFlow {
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const storage = useRef<StartStorage | null | undefined>(undefined);
  if (storage.current === undefined) storage.current = deps.storage === undefined ? defaultStorage() : deps.storage;
  const token = useRef(0);
  const driveLoad = useRef<AbortController | null>(null);
  const fuller = useRef<{ token: number; city: CityData } | null>(null);
  useEffect(() => () => {
    token.current += 1;
    driveLoad.current?.abort();
  }, []);
  const [phase, setPhase] = useState<FlowPhase>({ name: "start" });
  const [picked, setPicked] = useState<PickedPlace>({ place: MIDTOWN, fly: false });
  const [mapPicked, setMapPicked] = useState(picked);
  const [recent, setRecent] = useState<Place[]>(() => readRecentPlaces(storage.current ?? null));
  const [favourites, setFavourites] = useState<Place[]>(() => readPlaces(storage.current ?? null, FAVOURITE_KEY, MAX_FAVOURITES));
  const [checkpoint, setCheckpoint] = useState(() => readDriveCheckpoint(storage.current ?? null));
  const [difficulty, setDifficultyState] = useState<Difficulty>(() => readDifficulty(storage.current ?? null));

  const refuse = (place: Place, kind: LiveCityFailureKind, reason: string, run: LiveRun = "match") => {
    if (run !== "match") {
      setPhase({ name: "refused", place, kind, reason, offer: null, run });
      return;
    }
    const own = depsRef.current.pinnedCopy?.(place);
    setPhase({ name: "refused", place, kind, reason, offer: own ? place.name : depsRef.current.pinned ? MIDTOWN_OFFER : null, run });
  };

  const startLive = (place: Place, run: LiveRun) => {
    const mine = (token.current += 1);
    const live = () => token.current === mine;
    const drive = run !== "match";
    driveLoad.current?.abort();
    const controller = drive ? new AbortController() : null;
    driveLoad.current = controller;
    setPhase({ name: "loading", place, message: "Starting…" });
    const point = { lat: place.lat, lon: place.lon };
    const report = (message: string) => { if (live()) setPhase({ name: "loading", place, message }); };
    const { loadDriveCity, loadCity } = depsRef.current;
    const loading = controller ? loadDriveCity(point, report, controller.signal) : loadCity(point, report);
    loading.then((outcome) => {
      if (!live()) return;
      if (outcome.ok) {
        if (run !== "continue") setRecent(rememberPlace(storage.current ?? null, place));
        setPhase({ name: "playing", place, city: outcome.city, live: true, training: false, drive });
        if (!drive) void outcome.fuller?.then((city) => { if (city && live()) fuller.current = { token: mine, city }; });
      } else {
        refuse(place, outcome.kind ?? "unsupported", outcome.reason, run);
      }
    }, (error: unknown) => {
      if (live()) refuse(place, "retryable", `The city could not be built (${error instanceof Error ? error.message : String(error)}).`, run);
    });
  };

  return {
    phase,
    picked,
    mapPicked,
    recent,
    favourites,
    checkpoint,
    difficulty,
    pinnedAvailable: deps.pinned !== null,
    setDifficulty: (level) => {
      setDifficultyState(level);
      try { storage.current?.setItem(DIFFICULTY_KEY, level); } catch { /* unsaved: the pick still holds for this session */ }
    },
    pick: (place, fly) => {
      const next = { place, fly };
      setPicked(next);
      setMapPicked(next);
    },
    // Keep saved coordinates out of the network-backed map, including when it remounts after Cancel.
    pickFavourite: (place) => setPicked({ place, fly: false }),
    showPicked: () => {
      const next = { place: picked.place, fly: true };
      setPicked(next);
      setMapPicked(next);
    },
    toggleFavourite: (place) => {
      const remaining = favourites.filter((favourite) => !samePlace(favourite, place));
      const next = remaining.length < favourites.length ? remaining : [place, ...remaining].slice(0, MAX_FAVOURITES);
      setFavourites(next);
      try { storage.current?.setItem(FAVOURITE_KEY, JSON.stringify(next)); } catch { /* session list is already updated */ }
    },
    play: (place) => startLive(place, "match"),
    drive: (place) => startLive(place, "drive"),
    continueDrive: () => {
      if (checkpoint) startLive(checkpoint, "continue");
    },
    forgetDrive: () => {
      setCheckpoint(null);
      try { storage.current?.removeItem(WORLD_DRIVE_CHECKPOINT_KEY); } catch (_error) {
        // Storage may be denied. The checkpoint is cleared for this session.
      }
    },
    retry: () => {
      if (phase.name === "refused" && phase.kind === "retryable") startLive(phase.place, phase.run);
    },
    takeFuller: () => {
      const ready = fuller.current;
      fuller.current = null;
      if (!ready || ready.token !== token.current) return false;
      setPhase((current) => (current.name === "playing" ? { ...current, city: ready.city } : current));
      return true;
    },
    enterDriveCity: (city) => {
      if (phase.name !== "playing" || !phase.drive || !driveLoad.current) return;
      const next = { name: phase.place.name, ...city.origin };
      setCheckpoint(next);
      try { storage.current?.setItem(WORLD_DRIVE_CHECKPOINT_KEY, JSON.stringify(next)); } catch (_error) {
        // Keep the checkpoint in memory if storage refuses the write.
      }
      setPhase((current) => current.name === "playing" && current.drive ? { ...current, city } : current);
    },
    playPinned: () => {
      if (phase.name !== "refused" || phase.offer === null) return;
      const mine = (token.current += 1);
      const { place, kind, offer } = phase;
      const copy = offer === MIDTOWN_OFFER ? null : depsRef.current.pinnedCopy?.(place);
      if (!copy) {
        const city = depsRef.current.pinned;
        if (city) setPhase({ name: "playing", place: MIDTOWN, city, live: false, training: false, drive: false });
        return;
      }
      setPhase({ name: "loading", place, message: "Loading the pinned map…" });
      copy().then((city) => {
        if (token.current !== mine) return;
        setRecent(rememberPlace(storage.current ?? null, place));
        setPhase({ name: "playing", place, city, live: false, training: false, drive: false });
      }, (error: unknown) => {
        if (token.current === mine) refuse(place, kind, `The pinned copy of ${place.name} could not be loaded (${error instanceof Error ? error.message : String(error)}). Try it again, or pick another place.`);
      });
    },
    train: () => {
      const city = depsRef.current.pinned;
      if (!city) return;
      token.current += 1;
      setPhase({ name: "playing", place: MIDTOWN, city, live: false, training: true, drive: false });
    },
    changePlace: () => {
      token.current += 1;
      driveLoad.current?.abort();
      driveLoad.current = null;
      setPhase({ name: "start" });
    },
  };
}

/* ------------------------------------------------------------------ the map */

/** How close the map comes to a place it goes to: near enough to see the play area, far enough to see what is around it. */
const NEAR_ZOOM = 13;
const NEAREST_ZOOM = 15;
/** MapLibre takes two taps within 500 ms for a double tap, which zooms the map. A single tap waits that long before it drops a pin. */
const DOUBLE_TAP_MS = 520;
/** Two taps farther apart than this, in pixels, are two taps to MapLibre. */
const DOUBLE_TAP_PX = 30;

export interface PickerMap {
  /** Move the pin and the preview square to a point; `fly` also pans the map there. */
  show(point: LatLon, fly: boolean): void;
  destroy(): void;
}
export interface MapOptions { center: LatLon; onPick(point: LatLon): void; onProblem(message: string): void; /** True when the map was tapped; false a moment later, once its pin has dropped or the tap was half of a double tap. */ onTap?(open: boolean): void; /** The pin came into view, or left it. */ onPinInView?(inView: boolean): void }
export type MapFactory = (element: HTMLElement, options: MapOptions) => Promise<PickerMap>;

function webglAvailable(): boolean {
  return typeof WebGL2RenderingContext !== "undefined" || typeof WebGLRenderingContext !== "undefined";
}

/** The real map: MapLibre GL with OpenFreeMap's liberty style (no API key), loaded on demand. */
export const createMapLibreMap: MapFactory = async (element, options) => {
  const [{ Map: MapLibreMap, Marker, NavigationControl, setWorkerUrl }, worker] = await Promise.all([
    import("maplibre-gl"),
    // MapLibre 6 looks for its worker beside its own module; once bundled, that file is not there, so hand it the
    // worker Vite emitted as an asset.
    import("maplibre-gl/dist/maplibre-gl-worker.mjs?url"),
    import("maplibre-gl/dist/maplibre-gl.css"),
  ]);
  setWorkerUrl(worker.default);
  const map = new MapLibreMap({
    container: element,
    style: MAP_STYLE_URL,
    center: [options.center.lon, options.center.lat],
    zoom: 11,
    attributionControl: { compact: true },
    // North stays up and the view stays straight down: a pinch to zoom must not turn the map by accident.
    dragRotate: false,
    touchPitch: false,
  });
  map.touchZoomRotate.disableRotation();
  map.keyboard.disableRotation();
  map.addControl(new NavigationControl({ showCompass: false }), "top-right");
  const marker = new Marker({ color: "#e88b43" });
  let ready = false;
  let latest: LatLon | null = null;
  const draw = () => {
    if (!latest) return;
    marker.setLngLat([latest.lon, latest.lat]).addTo(map);
    if (!ready) return;
    const source = map.getSource("play-area");
    if (source && "setData" in source) {
      (source as unknown as { setData(data: unknown): void }).setData({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [playAreaRing(latest)] } });
    }
  };
  map.on("load", () => {
    map.addSource("play-area", { type: "geojson", data: { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [playAreaRing(options.center)] } } });
    map.addLayer({ id: "play-area-fill", type: "fill", source: "play-area", paint: { "fill-color": "#e88b43", "fill-opacity": 0.22 } });
    map.addLayer({ id: "play-area-line", type: "line", source: "play-area", paint: { "line-color": "#e88b43", "line-width": 2 } });
    ready = true;
    draw();
  });
  // A pin waits until the tap is known not to be the first half of a double tap.
  let waiting = 0;
  let last: { x: number; y: number; at: number } | null = null;
  const settle = () => {
    if (!waiting) return;
    clearTimeout(waiting);
    waiting = 0;
    options.onTap?.(false);
  };
  const again = ({ x, y }: { x: number; y: number }) => last !== null && performance.now() - last.at < DOUBLE_TAP_MS && Math.hypot(x - last.x, y - last.y) < DOUBLE_TAP_PX;
  map.on("click", ({ lngLat, point }: { lngLat: { lat: number; lng: number }; point: { x: number; y: number } }) => {
    const twice = again(point);
    settle();
    last = twice ? null : { x: point.x, y: point.y, at: performance.now() };
    if (twice) return;
    options.onTap?.(true);
    waiting = window.setTimeout(() => {
      options.onPick(normalisePoint({ lat: lngLat.lat, lon: lngLat.lng }));
      settle();
    }, DOUBLE_TAP_MS);
  });
  // MapLibre keeps the click of a second touch to itself, and a double tap at the closest zoom moves nothing. So the
  // second touch itself tells; for a mouse, the double click does.
  map.on("touchstart", ({ point }: { point: { x: number; y: number } }) => { if (again(point)) settle(); });
  map.on("dblclick", settle);
  const lookForPin = () => { if (latest) options.onPinInView?.(map.getBounds().contains([latest.lon, latest.lat])); };
  map.on("moveend", lookForPin);
  map.on("error", () => { if (!ready) options.onProblem("The map style could not be loaded. You can still pick a suggested place or search by name."); });
  return {
    show(point, fly) {
      settle();
      latest = point;
      draw();
      if (!fly) {
        lookForPin();
        return;
      }
      map.flyTo({ center: [point.lon, point.lat], zoom: Math.min(NEAREST_ZOOM, Math.max(map.getZoom(), NEAR_ZOOM)) });
      options.onPinInView?.(true);
    },
    destroy() { settle(); marker.remove(); map.remove(); },
  };
};

function PlacePicker({ picked, unshown, onShow, onTap, onPick, createMap }: {
  picked: PickedPlace;
  /** The selected favourite, while the map still shows the place before it: a saved spot reaches the map only when the player asks. */
  unshown: Place | null;
  onShow: () => void;
  onTap: (open: boolean) => void;
  onPick: (point: LatLon) => void;
  createMap: MapFactory | null;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const [pinInView, setPinInView] = useState(true);
  const host = useRef<HTMLDivElement>(null);
  const handle = useRef<PickerMap | null>(null);
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;
  const onTapRef = useRef(onTap);
  onTapRef.current = onTap;
  const latest = useRef(picked);
  latest.current = picked;
  const [problem, setProblem] = useState<string | null>(createMap ? null : "The world map needs WebGL, which this device does not offer. Pick a suggested place or search by name.");

  useEffect(() => {
    if (!createMap || !host.current) return undefined;
    let gone = false;
    const center = latest.current.place;
    createMap(host.current, { center, onTap: (open) => onTapRef.current(open), onPick: (point) => onPickRef.current(point), onProblem: setProblem, onPinInView: setPinInView })
      .then((map) => {
        if (gone) { map.destroy(); return; }
        handle.current = map;
        // The player may have picked another place while the map was still loading.
        map.show(latest.current.place, latest.current.place !== center);
      }, (error: unknown) => { if (!gone) setProblem(`The world map could not start (${error instanceof Error ? error.message : String(error)}). Pick a suggested place or search by name.`); });
    return () => { gone = true; handle.current?.destroy(); handle.current = null; };
  }, [createMap]);

  const shown = useRef(picked);
  useEffect(() => {
    handle.current?.show(picked.place, picked.fly);
    // A place picked from the search or a list may be far down the page: bring the map back, so the player sees where it is.
    if (picked.fly && shown.current !== picked) {
      const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      frame.current?.scrollIntoView?.({ block: "nearest", behavior: reduced ? "auto" : "smooth" });
    }
    shown.current = picked;
  }, [picked]);

  return <div className="picker">
    {problem ? <p role="alert" className="picker-problem">{problem}</p> : null}
    <div ref={frame} className="picker-frame" hidden={!createMap}>
      <div ref={host} className="picker-map" role="application" aria-label="World map: tap to drop a pin" inert={unshown !== null} />
      {unshown ? <div className="picker-unshown">
        <p>{unshown.name} is a favourite. The map service learns where it is only if you show it here. Play works either way.</p>
        <button type="button" onClick={onShow}>Show on the map</button>
      </div> : pinInView ? null : <button type="button" className="picker-back" onClick={onShow}>Back to the pin</button>}
    </div>
    <p className="picker-note">Tap the map to drop a pin. The orange square is the {LIVE_HALF_SIZE_M * 2} m play area. {OPENMAPTILES_ATTRIBUTION}.</p>
  </div>;
}

/* ------------------------------------------------------------------ the screen */

/** What the player picked, for a search that answers late: how often (the same place again included), and whether a tap on the map is still open. */
class Picks {
  count = 0;
  private open: Promise<void> | null = null;
  private close: () => void = () => undefined;
  /** A tap on the map opens a pick; it closes once the pin has dropped, or the tap was half of a double tap. */
  tap(open: boolean): void {
    this.close();
    this.open = open ? new Promise((resolve) => { this.close = resolve; }) : null;
  }
  /** Once no tap is open: did the player pick anything since `before`? */
  async noneSince(before: number): Promise<boolean> {
    while (this.open) await this.open;
    return this.count === before;
  }
}

type Mode = "touch" | "keyboard";

function controlsMode(): Mode {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches ? "touch" : "keyboard";
}

function ControlsCard({ mode }: { mode: Mode }) {
  return <section className="controls-card" aria-label="Controls">
    <h2>Controls</h2>
    {mode === "touch"
      ? <p>Drag anywhere on the left half of the city to steer; drag down to reverse. Your right thumb fires: hold Fire for the gun, tap Missile, Special and Mine.</p>
      : <p>WASD or arrows to drive, Space to fire, Q for a missile, E for your special, R for a mine, Shift for the handbrake. A gamepad works too.</p>}
  </section>;
}

function PlaceSearchBox({ search, picked, picks, onPick }: {
  search: PlaceSearch;
  picked: Place;
  picks: Picks;
  onPick: (place: Place) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const here = useRef(false);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [places, setPlaces] = useState<Place[]>([]);
  // Searching happens only when the form is submitted; typing never calls the search.
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setMessage(null);
    // The answer belongs on the map, so the keyboard makes room for it.
    if (query.trim()) input.current?.blur();
    const before = picks.count;
    search.search(query).then((result) => {
      setBusy(false);
      if (result.ok) {
        setPlaces(result.places);
        setMessage(null);
        // Go to the best match at once, unless the player picked something else while the search ran.
        const best = result.places[0];
        if (best) void picks.noneSince(before).then((none) => { if (none && here.current) onPick(best); });
      } else { setPlaces([]); setMessage(result.reason); }
    }, (error: unknown) => {
      setBusy(false);
      setPlaces([]);
      setMessage(`The place search failed (${error instanceof Error ? error.message : String(error)}).`);
    });
  };
  return <div className="place-search">
    <form role="search" onSubmit={submit}>
      <label htmlFor="place-query">Search for a place</label>
      <div className="place-search-row">
        <input ref={input} id="place-query" enterKeyHint="search" type="search" value={query} placeholder="Paris, Lagos, Osaka…" autoComplete="off" onChange={(event) => setQuery(event.target.value)} />
        <button type="submit" disabled={busy}>{busy ? "Searching…" : "Search"}</button>
      </div>
    </form>
    {message ? <p role="status" className="place-search-note">{message}</p> : null}
    {places.length > 0 ? <ul className="place-results" aria-label="Search results">{places.map((place) => <li key={`${place.lat},${place.lon},${place.name}`}><button type="button" aria-pressed={place === picked} onClick={() => onPick(place)}>{place.name}</button></li>)}</ul> : null}
    <p className="place-search-credit">{search.attribution}</p>
  </div>;
}

function DifficultyPicker({ value, onChange }: { value: Difficulty; onChange: (level: Difficulty) => void }) {
  return <fieldset className="difficulty" role="radiogroup" aria-label="Difficulty">
    <legend>Difficulty</legend>
    {DIFFICULTIES.map((item) => <label key={item.id} className={value === item.id ? "difficulty-option difficulty-picked" : "difficulty-option"}>
      <input type="radio" name="difficulty" value={item.id} checked={value === item.id} onChange={() => onChange(item.id)} />
      <span>{item.label}</span>
      <small>{item.description}</small>
    </label>)}
  </fieldset>;
}

function FavouritePlaces({ places, onPick }: { places: Place[]; onPick: (place: Place) => void }) {
  if (places.length === 0) return null;
  return <div className="favourite-places" role="group" aria-label="Favourite places">
    <h3>Favourites</h3>
    <div className="place-chips">{places.map((place) =>
      <button key={`${place.lat},${place.lon}`} type="button" onClick={() => onPick(place)}>{place.name}</button>)}</div>
  </div>;
}

export interface StartScreenProps {
  flow: StartFlow;
  search: PlaceSearch;
  selected: number;
  onSelectVehicle(index: number): void;
  /** Replaces the MapLibre map; omitted in the app, supplied by tests. */
  createMap?: MapFactory;
  /** The player touches the map, the places or the search, so a place is about to be picked. */
  onSeekPlace?: (() => void) | undefined;
}

export function StartScreen({ flow, search, selected, onSelectVehicle, createMap, onSeekPlace }: StartScreenProps) {
  const vehicle: Vehicle = VEHICLES[selected]!;
  const [mode] = useState(controlsMode);
  const [factory] = useState<MapFactory | null>(() => createMap ?? (webglAvailable() ? createMapLibreMap : null));
  const { phase, picked } = flow;
  const bar = useBarOnScreen();
  const [picks] = useState(() => new Picks());
  const panel = useRef<HTMLElement>(null);
  const panelHeading = useRef<HTMLHeadingElement>(null);
  const panelPhase = phase.name === "loading" || phase.name === "refused" ? phase.name : null;
  const panelPlace = phase.name === "loading" || phase.name === "refused" ? phase.place : null;
  // A phone held sideways shows only the title above this panel: bring it into view and give it focus.
  // Keyed on the phase and the place, so a new progress message in the same phase does not scroll again.
  useLayoutEffect(() => {
    if (panelPhase === null) return;
    const section = panel.current;
    if (section && typeof section.scrollIntoView === "function") section.scrollIntoView({ block: "start" });
    panelHeading.current?.focus({ preventScroll: true });
  }, [panelPhase, panelPlace]);

  if (phase.name === "loading") {
    return <section ref={panel} className="start-loading" aria-label="Loading the city">
      <h2 ref={panelHeading} tabIndex={-1}>Building {phase.place.name}</h2>
      <p role="status">{phase.message}</p>
      <button type="button" onClick={flow.changePlace}>Cancel</button>
    </section>;
  }
  if (phase.name === "refused") {
    const retryable = phase.kind === "retryable";
    return <section ref={panel} className="start-refused" aria-label="Place refused">
      <h2 ref={panelHeading} tabIndex={-1}>{retryable ? `Could not load ${phase.place.name}` : `${phase.place.name} cannot be played`}</h2>
      <p role="alert">{phase.reason}</p>
      <div className="start-actions">
        {retryable && <button type="button" onClick={flow.retry}>Try again</button>}
        <button type="button" onClick={flow.changePlace}>Choose another place</button>
        {phase.run === "match" && (phase.offer ? <button type="button" onClick={flow.playPinned}>Play pinned {phase.offer}</button> : <p>The pinned Midtown city could not be read either.</p>)}
      </div>
    </section>;
  }

  const choose = (place: Place) => { picks.count += 1; flow.pick(place, true); };
  const { lat, lon } = flow.mapPicked.place;
  const onMap = picked.place.lat === lat && picked.place.lon === lon;
  const isFavourite = flow.favourites.some((place) => samePlace(place, picked.place));
  const level = DIFFICULTIES.find(({ id }) => id === flow.difficulty)?.label;
  return <section className="start" aria-label="Start screen">
    <div className="play-bar" style={bar}>
      <p className="play-choice">
        <span className="play-place">{picked.place.name}</span>
        <span className="visually-hidden"> · </span>
        <span className="play-setup">{`${vehicle.name} · ${level}`}</span>
      </p>
      <button type="button" className="play" onClick={() => flow.play(picked.place)}>Play</button>
    </div>
    <section className="place-picker" aria-label="Choose a place" onFocusCapture={onSeekPlace} onPointerDownCapture={onSeekPlace}>
      <h2>Where to?</h2>
      <PlaceSearchBox search={search} picks={picks} picked={picked.place} onPick={choose} />
      <PlacePicker picked={flow.mapPicked} unshown={onMap ? null : picked.place} onShow={flow.showPicked} onTap={(open) => picks.tap(open)} createMap={factory} onPick={(point) => { picks.count += 1; flow.pick({ ...point, name: describePoint(point) }, false); }} />
      <div className="place-more"><div className="place-selection">
        <p className="picked" aria-live="polite">Selected place: <strong>{picked.place.name}</strong></p>
        <button type="button" className="favourite-star" aria-label="Favourite selected place" aria-pressed={isFavourite}
          onClick={() => flow.toggleFavourite(picked.place)}><span aria-hidden="true">{isFavourite ? "★" : "☆"}</span> Favourite</button>
      </div>
      <div className="place-chips" role="group" aria-label="Suggested places">{SUGGESTED_PLACES.map((place) => <button key={place.name} type="button" onClick={() => choose(place)}>{place.name}</button>)}</div>
      {flow.recent.length > 0 ? <div className="place-chips" role="group" aria-label="Recent places">{flow.recent.map((place) => <button key={`${place.lat},${place.lon}`} type="button" onClick={() => choose(place)}>{place.name}</button>)}</div> : null}
      <FavouritePlaces places={flow.favourites} onPick={(place) => { picks.count += 1; flow.pickFavourite(place); }} />
      </div>
    </section>
    <section className="garage" aria-label="Vehicle garage"><VehicleScene vehicle={vehicle} />
      <div className="vehicle-heading"><div><p className="eyebrow">Your ride</p><h2>{vehicle.name}</h2></div><p>{vehicle.role}</p></div>
      <div className="choices" role="group" aria-label="Choose a vehicle">{VEHICLES.map((item, index) => <button key={item.id} type="button" aria-pressed={selected === index} onClick={() => onSelectVehicle(index)}><span>{item.name}</span><small>{item.role}</small></button>)}</div>
      <DifficultyPicker value={flow.difficulty} onChange={flow.setDifficulty} />
      <dl className="stats" aria-live="polite"><div><dt>Speed</dt><dd>{vehicle.speed} / 5</dd></div><div><dt>Armor</dt><dd>{vehicle.armor} / 5</dd></div><div><dt>Arena</dt><dd>{picked.place.name}</dd></div></dl>
    </section>
    <ControlsCard mode={mode} />
    <div className="start-buttons">
      <button type="button" className="start-drive" aria-describedby="world-drive-note" onClick={() => flow.drive(picked.place)}>World Drive</button>
      <button type="button" className="train" disabled={!flow.pinnedAvailable} aria-describedby="train-note" onClick={flow.train}>Training</button>
      <p id="world-drive-note" className="start-drive-note">Drive on past the edge into the real streets around it</p>
      <p id="train-note" className="train-note">{flow.pinnedAvailable ? "Learn the controls against targets that never shoot back" : "Training needs the pinned Midtown city, which could not be read."}</p>
      {flow.checkpoint && <>
        <button type="button" className="continue-drive" aria-describedby="continue-drive-note" onClick={() => flow.continueDrive()}>Continue World Drive</button>
        <p id="continue-drive-note" className="continue-drive-note">Back to the last square your drive from {flow.checkpoint.name} reached</p>
        <button type="button" className="forget-drive" onClick={flow.forgetDrive}>Forget last drive</button>
      </>}
    </div>
  </section>;
}
