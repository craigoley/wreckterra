/**
 * Start screen: the first thing the player sees. Pick a real place on a world map (or from the
 * suggestions, the last five places played, or a name search), choose a car, and press Play.
 *
 * INVARIANT menus-start-play: a match starts only from the Play button here, or a training run from the
 * Training button (or Restart on the results screen). Tapping the map only moves the pin; it never loads a city or starts a match.
 *
 * `useStartFlow` owns the flow (start -> loading -> playing, or refused) so `App` can drive it; the
 * map is created through the `MapFactory` seam so tests (and devices without WebGL) can replace it.
 */
import { useEffect, useRef, useState, type FormEvent } from "react";
import { VehicleScene, VEHICLES, type Vehicle } from "../game/VehicleScene";
import type { LatLon } from "../maps/city-cache";
import type { CityData } from "../maps/city-compiler";
import { LIVE_HALF_SIZE_M, OPENMAPTILES_ATTRIBUTION, type LiveCityOutcome } from "../maps/tile-city";
import { DEFAULT_MENU_DIFFICULTY, DIFFICULTIES, isDifficulty, type Difficulty } from "../sim/difficulty";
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
export const FAVOURITE_KEY = "wreckterra.favourite-places.v1";
export const MAX_FAVOURITES = 12;
export const MAP_STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";

export const DIFFICULTY_KEY = "wreckterra.difficulty.v1";

type PlaceStorage = Pick<Storage, "getItem" | "setItem">;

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

/** The last places played, newest first. Anything unreadable is treated as no history. */
export function readRecentPlaces(storage: PlaceStorage | null): Place[] {
  if (!storage) return [];
  try {
    const parsed: unknown = JSON.parse(storage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter(isPlace).slice(0, MAX_RECENT) : [];
  } catch {
    return [];
  }
}

/** Put a place at the front of the history (one entry per spot, five at most) and return the new list. */
export function rememberPlace(storage: PlaceStorage | null, place: Place): Place[] {
  const same = (p: Place) => p.name === place.name || (Math.abs(p.lat - place.lat) < 0.001 && Math.abs(p.lon - place.lon) < 0.001);
  const next = [place, ...readRecentPlaces(storage).filter((p) => !same(p))].slice(0, MAX_RECENT);
  try { storage?.setItem(RECENT_KEY, JSON.stringify(next)); } catch { return next; }
  return next;
}

function samePlace(a: Place, b: Place): boolean {
  return a.name === b.name || (Math.abs(a.lat - b.lat) < 0.001 && Math.abs(a.lon - b.lon) < 0.001);
}

/**
 * INVARIANT private-favourites: favourites live only in this device's local storage and are never sent
 * anywhere or gated by progress. Unreadable storage counts as no favourites.
 */
export function readFavouritePlaces(storage: PlaceStorage | null): Place[] {
  if (!storage) return [];
  try {
    const parsed: unknown = JSON.parse(storage.getItem(FAVOURITE_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter(isPlace).slice(0, MAX_FAVOURITES) : [];
  } catch {
    return [];
  }
}

export function isFavouritePlace(favourites: readonly Place[], place: Place): boolean {
  return favourites.some((p) => samePlace(p, place));
}

/** Star a place (newest first, one per spot, twelve at most) or, when it is already starred, unstar it. */
export function toggleFavouritePlace(favourites: readonly Place[], place: Place): Place[] {
  if (isFavouritePlace(favourites, place)) return favourites.filter((p) => !samePlace(p, place));
  return [place, ...favourites].slice(0, MAX_FAVOURITES);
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

export interface StartFlowDeps {
  /** Build a live city for a point, reporting progress messages as it goes. */
  loadCity(point: LatLon, report: (message: string) => void): Promise<LiveCityOutcome>;
  /** The pinned Midtown city offered when a refused place has no copy of its own; null when it could not be read. */
  pinned: CityData | null;
  /** Loads a tour city's own pinned copy; null for a place that has none, which is offered Midtown. */
  pinnedCopy?(place: Place): (() => Promise<CityData>) | null;
  storage?: PlaceStorage | null;
}

export type FlowPhase =
  | { name: "start" }
  | { name: "loading"; place: Place; message: string }
  /** `offer` names the pinned city the screen may play instead, or is null when there is none. */
  /** `retryable` is true only for a failure a second try can fix (the network, a timeout, a decode). */
  | { name: "refused"; place: Place; reason: string; offer: string | null; retryable: boolean }
  | { name: "playing"; place: Place; city: CityData; live: boolean; /** A training run: targets that never fire, and no reward. */ training: boolean };

export interface PickedPlace { place: Place; /** True when the map should fly to it (a list or search pick, not a tap on the map). */ fly: boolean }

export interface StartFlow {
  phase: FlowPhase;
  picked: PickedPlace;
  recent: Place[];
  /** Places the player starred, newest first. Kept on this device only. */
  favourites: Place[];
  /** Star or unstar a place. Never starts a match. */
  toggleFavourite(place: Place): void;
  /** The bot difficulty the next match runs on; Easy until the player picks another. */
  difficulty: Difficulty;
  /** Choose a difficulty and remember it. Never starts a match. */
  setDifficulty(level: Difficulty): void;
  pinnedAvailable: boolean;
  pick(place: Place, fly: boolean): void;
  /** Start a match at a place. Called only from the Play button. */
  play(place: Place): void;
  /** Build the refused place again. Called only from the Try again button, which a retryable refusal shows. */
  retry(): void;
  /** Play the pinned city a refusal offers: the place's own copy, or Midtown when it has none. */
  playPinned(): void;
  /** Start a training run in the pinned Midtown city. Called only from the Training button; never loads a city. */
  train(): void;
  /** Back to the start screen (also cancels a load in progress). */
  changePlace(): void;
}

function defaultStorage(): PlaceStorage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}

export function useStartFlow(deps: StartFlowDeps): StartFlow {
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const storage = useRef<PlaceStorage | null | undefined>(undefined);
  if (storage.current === undefined) storage.current = deps.storage === undefined ? defaultStorage() : deps.storage;
  const token = useRef(0);
  const [phase, setPhase] = useState<FlowPhase>({ name: "start" });
  const [picked, setPicked] = useState<PickedPlace>({ place: MIDTOWN, fly: false });
  const [recent, setRecent] = useState<Place[]>(() => readRecentPlaces(storage.current ?? null));
  const [favourites, setFavourites] = useState<Place[]>(() => readFavouritePlaces(storage.current ?? null));
  const [difficulty, setDifficultyState] = useState<Difficulty>(() => readDifficulty(storage.current ?? null));

  const refuse = (place: Place, reason: string, retryable = false) => {
    const own = depsRef.current.pinnedCopy?.(place);
    setPhase({ name: "refused", place, reason, retryable, offer: own ? place.name : depsRef.current.pinned ? MIDTOWN_OFFER : null });
  };

  const play = (place: Place) => {
    const mine = (token.current += 1);
    const live = () => token.current === mine;
    setPhase({ name: "loading", place, message: "Starting…" });
    depsRef.current.loadCity({ lat: place.lat, lon: place.lon }, (message) => { if (live()) setPhase({ name: "loading", place, message }); })
      .then((outcome) => {
        if (!live()) return;
        if (outcome.ok) {
          setRecent(rememberPlace(storage.current ?? null, place));
          setPhase({ name: "playing", place, city: outcome.city, live: true, training: false });
        } else {
          refuse(place, outcome.reason, outcome.kind === "retryable");
        }
      }, (error: unknown) => {
        if (live()) refuse(place, `The city could not be built (${error instanceof Error ? error.message : String(error)}).`, true);
      });
  };

  return {
    phase,
    picked,
    recent,
    favourites,
    toggleFavourite: (place) => {
      const next = toggleFavouritePlace(favourites, place);
      setFavourites(next);
      try { storage.current?.setItem(FAVOURITE_KEY, JSON.stringify(next)); } catch { /* unsaved: the list still holds for this session */ }
    },
    difficulty,
    pinnedAvailable: deps.pinned !== null,
    setDifficulty: (level) => {
      setDifficultyState(level);
      try { storage.current?.setItem(DIFFICULTY_KEY, level); } catch { /* unsaved: the pick still holds for this session */ }
    },
    pick: (place, fly) => setPicked({ place, fly }),
    play,
    retry: () => { if (phase.name === "refused" && phase.retryable) play(phase.place); },
    playPinned: () => {
      if (phase.name !== "refused" || phase.offer === null) return;
      const mine = (token.current += 1);
      const { place, offer } = phase;
      const copy = offer === MIDTOWN_OFFER ? null : depsRef.current.pinnedCopy?.(place);
      if (!copy) {
        const city = depsRef.current.pinned;
        if (city) setPhase({ name: "playing", place: MIDTOWN, city, live: false, training: false });
        return;
      }
      setPhase({ name: "loading", place, message: "Loading the pinned map…" });
      copy().then((city) => {
        if (token.current !== mine) return;
        setRecent(rememberPlace(storage.current ?? null, place));
        setPhase({ name: "playing", place, city, live: false, training: false });
      }, (error: unknown) => {
        if (token.current === mine) refuse(place, `The pinned copy of ${place.name} could not be loaded (${error instanceof Error ? error.message : String(error)}). Try it again, or pick another place.`);
      });
    },
    train: () => {
      const city = depsRef.current.pinned;
      if (!city) return;
      token.current += 1;
      setPhase({ name: "playing", place: MIDTOWN, city, live: false, training: true });
    },
    changePlace: () => { token.current += 1; setPhase({ name: "start" }); },
  };
}

/* ------------------------------------------------------------------ the map */

export interface PickerMap {
  /** Move the pin and the preview square to a point; `fly` also pans the map there. */
  show(point: LatLon, fly: boolean): void;
  destroy(): void;
}
export interface MapOptions { center: LatLon; onPick(point: LatLon): void; onProblem(message: string): void }
export type MapFactory = (element: HTMLElement, options: MapOptions) => Promise<PickerMap>;

function webglAvailable(): boolean {
  return typeof WebGL2RenderingContext !== "undefined" || typeof WebGLRenderingContext !== "undefined";
}

/** The real map: MapLibre GL with OpenFreeMap's liberty style (no API key), loaded on demand. */
export const createMapLibreMap: MapFactory = async (element, options) => {
  const [{ Map: MapLibreMap, Marker, setWorkerUrl }, worker] = await Promise.all([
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
  });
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
  map.on("click", (event: { lngLat: { lat: number; lng: number } }) => options.onPick(normalisePoint({ lat: event.lngLat.lat, lon: event.lngLat.lng })));
  map.on("error", () => { if (!ready) options.onProblem("The map style could not be loaded. You can still pick a suggested place or search by name."); });
  return {
    show(point, fly) {
      latest = point;
      draw();
      if (fly) map.flyTo({ center: [point.lon, point.lat], zoom: Math.max(map.getZoom(), 13) });
    },
    destroy() { marker.remove(); map.remove(); },
  };
};

function PlacePicker({ picked, onPick, createMap }: { picked: PickedPlace; onPick: (point: LatLon) => void; createMap: MapFactory | null }) {
  const host = useRef<HTMLDivElement>(null);
  const handle = useRef<PickerMap | null>(null);
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;
  const latest = useRef(picked);
  latest.current = picked;
  const [problem, setProblem] = useState<string | null>(createMap ? null : "The world map needs WebGL, which this device does not offer. Pick a suggested place or search by name.");

  useEffect(() => {
    if (!createMap || !host.current) return undefined;
    let gone = false;
    createMap(host.current, { center: latest.current.place, onPick: (point) => onPickRef.current(point), onProblem: setProblem })
      .then((map) => {
        if (gone) { map.destroy(); return; }
        handle.current = map;
        map.show(latest.current.place, false);
      }, (error: unknown) => { if (!gone) setProblem(`The world map could not start (${error instanceof Error ? error.message : String(error)}). Pick a suggested place or search by name.`); });
    return () => { gone = true; handle.current?.destroy(); handle.current = null; };
  }, [createMap]);

  useEffect(() => { handle.current?.show(picked.place, picked.fly); }, [picked]);

  return <div className="picker">
    {problem ? <p role="alert" className="picker-problem">{problem}</p> : null}
    <div ref={host} className="picker-map" role="application" aria-label="World map: tap to drop a pin" hidden={!createMap} />
    <p className="picker-note">Tap the map to drop a pin. The orange square is the {LIVE_HALF_SIZE_M * 2} m play area. {OPENMAPTILES_ATTRIBUTION}.</p>
  </div>;
}

/* ------------------------------------------------------------------ the screen */

type Mode = "touch" | "keyboard";

function controlsMode(): Mode {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches ? "touch" : "keyboard";
}

function ControlsCard({ mode }: { mode: Mode }) {
  return <section className="controls-card" aria-label="Controls">
    <h2>Controls</h2>
    {mode === "touch"
      ? <p>Drag anywhere on the left half of the city to steer; drag down to reverse. Your right thumb fires: hold Fire for the gun, tap Missile and Special.</p>
      : <p>WASD or arrows to drive, Space to fire, Q for a missile, E for your special, Shift for the handbrake, R to restart. A gamepad works too.</p>}
  </section>;
}

function PlaceSearchBox({ search, onPick }: { search: PlaceSearch; onPick: (place: Place) => void }) {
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
    search.search(query).then((result) => {
      setBusy(false);
      if (result.ok) { setPlaces(result.places); setMessage(null); } else { setPlaces([]); setMessage(result.reason); }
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
        <input id="place-query" type="search" value={query} placeholder="Paris, Lagos, Osaka…" autoComplete="off" onChange={(event) => setQuery(event.target.value)} />
        <button type="submit" disabled={busy}>{busy ? "Searching…" : "Search"}</button>
      </div>
    </form>
    {message ? <p role="status" className="place-search-note">{message}</p> : null}
    {places.length > 0 ? <ul className="place-results" aria-label="Search results">{places.map((place) => <li key={`${place.lat},${place.lon},${place.name}`}><button type="button" onClick={() => onPick(place)}>{place.name}</button></li>)}</ul> : null}
    <p className="place-search-credit">{search.attribution}</p>
  </div>;
}

/** The starred places as chips, and the star that adds or removes the selected place. Picking never starts a match. */
function FavouritePlaces({ flow, onChoose }: { flow: StartFlow; onChoose: (place: Place) => void }) {
  const selected = flow.picked.place;
  const starred = isFavouritePlace(flow.favourites, selected);
  return <div className="favourite-places">
    <button type="button" className="favourite-star" aria-pressed={starred} aria-label={`Favourite ${selected.name}`} onClick={() => flow.toggleFavourite(selected)}>{starred ? "★ Favourite" : "☆ Favourite"}</button>
    {flow.favourites.length > 0 ? <div className="place-chips" role="group" aria-label="Favourite places">{flow.favourites.map((place) => <button key={`${place.lat},${place.lon}`} type="button" onClick={() => onChoose(place)}>{place.name}</button>)}</div> : null}
    <p className="favourite-note">Favourites stay on this device.</p>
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

export interface StartScreenProps {
  flow: StartFlow;
  search: PlaceSearch;
  selected: number;
  onSelectVehicle(index: number): void;
  /** Replaces the MapLibre map; omitted in the app, supplied by tests. */
  createMap?: MapFactory;
}

export function StartScreen({ flow, search, selected, onSelectVehicle, createMap }: StartScreenProps) {
  const vehicle: Vehicle = VEHICLES[selected]!;
  const [mode] = useState(controlsMode);
  const [factory] = useState<MapFactory | null>(() => createMap ?? (webglAvailable() ? createMapLibreMap : null));
  const { phase, picked } = flow;

  if (phase.name === "loading") {
    return <section className="start-loading" aria-label="Loading the city">
      <h2>Building {phase.place.name}</h2>
      <p role="status">{phase.message}</p>
      <button type="button" onClick={flow.changePlace}>Cancel</button>
    </section>;
  }
  if (phase.name === "refused") {
    return <section className="start-refused" aria-label="Place refused">
      <h2>{phase.place.name} cannot be played</h2>
      <p role="alert">{phase.reason}</p>
      <div className="start-actions">
        {phase.retryable ? <button type="button" onClick={flow.retry}>Try again</button> : null}
        <button type="button" onClick={flow.changePlace}>Choose another place</button>
        {phase.offer ? <button type="button" onClick={flow.playPinned}>Play pinned {phase.offer}</button> : <p>The pinned Midtown city could not be read either.</p>}
      </div>
    </section>;
  }

  const choose = (place: Place) => flow.pick(place, true);
  return <section className="start" aria-label="Start screen">
    <section className="place-picker" aria-label="Choose a place">
      <h2>Where to?</h2>
      <PlacePicker picked={picked} createMap={factory} onPick={(point) => flow.pick({ ...point, name: describePoint(point) }, false)} />
      <p className="picked" aria-live="polite">Selected place: <strong>{picked.place.name}</strong></p>
      <div className="place-chips" role="group" aria-label="Suggested places">{SUGGESTED_PLACES.map((place) => <button key={place.name} type="button" onClick={() => choose(place)}>{place.name}</button>)}</div>
      {flow.recent.length > 0 ? <div className="place-chips" role="group" aria-label="Recent places">{flow.recent.map((place) => <button key={`${place.lat},${place.lon}`} type="button" onClick={() => choose(place)}>{place.name}</button>)}</div> : null}
      <FavouritePlaces flow={flow} onChoose={choose} />
      <PlaceSearchBox search={search} onPick={choose} />
    </section>
    <section className="garage" aria-label="Vehicle garage"><VehicleScene vehicle={vehicle} />
      <div className="vehicle-heading"><div><p className="eyebrow">Your ride</p><h2>{vehicle.name}</h2></div><p>{vehicle.role}</p></div>
      <div className="choices" role="group" aria-label="Choose a vehicle">{VEHICLES.map((item, index) => <button key={item.id} type="button" aria-pressed={selected === index} onClick={() => onSelectVehicle(index)}><span>{item.name}</span><small>{item.role}</small></button>)}</div>
      <DifficultyPicker value={flow.difficulty} onChange={flow.setDifficulty} />
      <dl className="stats" aria-live="polite"><div><dt>Speed</dt><dd>{vehicle.speed} / 5</dd></div><div><dt>Armor</dt><dd>{vehicle.armor} / 5</dd></div><div><dt>Arena</dt><dd>{picked.place.name}</dd></div></dl>
    </section>
    <ControlsCard mode={mode} />
    <div className="start-buttons">
      <button type="button" className="play" onClick={() => flow.play(picked.place)}>Play</button>
      <button type="button" className="train" disabled={!flow.pinnedAvailable} aria-describedby="train-note" onClick={flow.train}>Training</button>
    </div>
    <p id="train-note" className="train-note">{flow.pinnedAvailable ? "Learn the controls against targets that never shoot back" : "Training needs the pinned Midtown city, which could not be read."}</p>
  </section>;
}
