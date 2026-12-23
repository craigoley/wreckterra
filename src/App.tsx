import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import cityFile from "../public/maps/midtown/city.json";
import { Garage, RewardSummary } from "./game/Garage";
import { Hud } from "./game/Hud";
import { NO_TRAINING_DONE, trainingComplete, trainingSteps, type TrainingDone } from "./game/training";
import type { DrivingControls } from "./game/input";
import { RUNNING, type GraphicsState, type LifecycleState } from "./game/lifecycle";
import { cuesFor, readSoundMuted, saveSoundMuted } from "./game/sound";
import { TouchControls } from "./game/TouchControls";
import { bindMatchRuntime, CityBattle, useDriverControls, VEHICLES, type MatchRuntimeHandle, type Vehicle } from "./game/VehicleScene";
import { toCommand } from "./input/intent";
import { createIndexedDbStore, type LatLon } from "./maps/city-cache";
import type { CityData } from "./maps/city-compiler";
import { createCityJobs } from "./maps/city-jobs";
import { parseCity } from "./maps/midtown";
import { findPinnedCity, loadPinnedCity } from "./maps/pinned-cities";
import { loadLiveCity, type LiveCityOutcome } from "./maps/tile-city";
import { createProgressStore, saveOnInterruption, type ProgressStore } from "./progress/profile";
import { awardMatch, newMatchId, type Award } from "./progress/rewards";
import { createCityMatch, PLAYER_ID } from "./sim/combat";
import { CONTRACT_VERSION, type CombatAuthority, type CombatSnapshot } from "./sim/contracts";
import { pushEvents, startLoop, type EventBus } from "./sim/world";
import { createPlaceSearch, type Place, type PlaceSearch } from "./ui/place-search";
import { DIFFICULTIES, stepDifficulty, type Difficulty } from "./sim/difficulty";
import { StartScreen, SUGGESTED_PLACES, useStartFlow, type DriveCityLoader, type MapFactory } from "./ui/StartScreen";

const MATCH_SEED = 20261124;
/** Redraw the HUD this often (in ticks); the 3D view reads the match every frame regardless. */
const HUD_EVERY_TICKS = 4;
const WorldDrive = lazy(() => import("./game/WorldDrive"));

/** The compiled Midtown district ships inside the app; it is what a refused place falls back to, offline too. */
const PINNED_CITY: CityData | null = (() => {
  try { return parseCity(cityFile); }
  catch { return null; }
})();

/** Build a live city for a picked point from OpenFreeMap tiles, caching it on the device and reporting progress. */
async function loadLiveCityInBrowser(point: LatLon, report: (message: string) => void) {
  report("Preparing the map tile loader…");
  return loadLiveCity(point, {
    cache: createIndexedDbStore(),
    fetchTiles: async (request) => {
      // Load the decoder only when the city needs tiles.
      const { fetchTileFeatures } = await import("./maps/live-tiles");
      report("Fetching map tiles…");
      const tiles = await fetchTileFeatures(request);
      report(`Building the city from ${tiles.features.length} map features…`);
      return tiles;
    },
  });
}

/** A tour city's own pinned copy. Midtown's is bundled above, so it needs no fetch. */
function pinnedCopy(place: Place): (() => Promise<CityData>) | null {
  const entry = findPinnedCity(place);
  return entry && entry.id !== "midtown" ? () => loadPinnedCity(entry) : null;
}

/** The passport name of a curated place; a dropped pin or a search result has none. */
function passportName(place: Place): string | null {
  return SUGGESTED_PLACES.find((p) => p.name === place.name && p.lat === place.lat && p.lon === place.lon)?.name ?? null;
}

/** Reward each play of a match once, as soon as it ends. Returns the reward to show, or null while running. */
function useMatchReward(progress: ProgressStore, snapshot: CombatSnapshot | null, vehicle: Vehicle, place: Place, training: boolean): Award | null {
  const playId = useRef<string | null>(null);
  const [award, setAward] = useState<Award | null>(null);
  const status = snapshot?.match.status;
  useEffect(() => {
    // A training run is not a match result: it records nothing.
    if (training || !snapshot) return;
    // A running match is a new play: the next result gets its own id.
    if (snapshot.match.status === "running") { playId.current = null; setAward(null); return; }
    playId.current ??= newMatchId();
    setAward(awardMatch(progress, {
      matchId: playId.current,
      vehicle: vehicle.id,
      status: snapshot.match.status,
      reason: snapshot.match.reason,
      ticks: snapshot.match.endedTick ?? snapshot.tick,
      difficulty: snapshot.match.difficulty,
      passport: passportName(place),
    }));
    // Keyed on the status alone: later snapshots of an ended match are the same result.
  }, [status]);
  return training ? null : award;
}

function CombatSurface({ city, place, vehicle, difficulty, training, controls, progress, muted, onSoundChange, onChangePlace, onRetryDifficulty }: {
  city: CityData;
  place: Place;
  vehicle: Vehicle;
  difficulty: Difficulty;
  /** A training run: targets that never fire, a checklist, and no reward. */
  training: boolean;
  controls: DrivingControls;
  progress: ProgressStore;
  muted: boolean;
  onSoundChange: (muted: boolean) => void;
  onChangePlace: () => void;
  onRetryDifficulty: (level: Difficulty) => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const runtimeRef = useRef<MatchRuntimeHandle | null>(null);
  const currentMute = useEffectEvent(() => muted);
  const restartRef = useRef<() => void>(() => undefined);
  const bus = useRef<EventBus>({ events: [] });
  const [match, setMatch] = useState<CombatAuthority | null>(null);
  const [snapshot, setSnapshot] = useState<CombatSnapshot | null>(null);
  const [page, setPage] = useState<LifecycleState>(RUNNING);
  // A new match (a retry on another level) gets a new runtime, which cannot hear the old canvas come back.
  const graphicsRef = useRef<GraphicsState>("ok");
  const [failure, setFailure] = useState<string | null>(null);
  const award = useMatchReward(progress, snapshot, vehicle, place, training);
  const [trained, setTrained] = useState<TrainingDone>(NO_TRAINING_DONE);

  useEffect(() => {
    let current: CombatAuthority;
    try { current = createCityMatch(city, { seed: MATCH_SEED, playerVehicle: vehicle.id, difficulty, training }); }
    catch (error) { setFailure(error instanceof Error ? error.message : "The combat simulation could not start."); return undefined; }
    setFailure(null);
    setTrained(NO_TRAINING_DONE);
    setMatch(current);
    setSnapshot(current.snapshot());
    bus.current.events.length = 0;
    let shownTick = 0;
    let shownStatus = current.snapshot().match.status;
    let previousLock: string | null = null;
    const loop = startLoop(current, {
      sample: (target) => {
        // Keyboard, gamepad and touch all arrive as one intent.
        const now = current.snapshot();
        const intent = controls.sample(undefined, { tick: now.tick, speed: now.vehicles[0]!.speed });
        target.submitInput(toCommand(intent, now.tick, PLAYER_ID));
      },
      onFrame: (frame, ticks) => {
        // The one-shot weapons are spent only when a tick actually ran on the sampled intent; a frame that ran no
        // tick (a high refresh rate, or jitter) keeps the latch, so the next sample still carries the press.
        if (ticks > 0) controls.consume();
        const next = frame as CombatSnapshot;
        const events = current.drainEvents();
        const lock = next.vehicles.find((car) => car.playerId === PLAYER_ID)?.lockId ?? null;
        runtime.sound.playCues(cuesFor(events, PLAYER_ID, { before: previousLock, after: lock }, next));
        previousLock = lock;
        pushEvents(bus.current, events);
        if (training) setTrained((done) => trainingSteps(done, events, next, PLAYER_ID));
        if (next.tick - shownTick >= HUD_EVERY_TICKS || next.tick < shownTick || next.match.status !== shownStatus) {
          shownTick = next.tick;
          shownStatus = next.match.status;
          setSnapshot(next);
        }
      },
    });
    const onChange = (state: LifecycleState) => { graphicsRef.current = state.graphics; setPage(state); };
    const runtime = bindMatchRuntime({ controls, match: current, loop, surface: stageRef.current, onChange, muted: currentMute() });
    runtimeRef.current = runtime;
    // A match started while the view is lost waits, like the one before it, for the 3D retry and the player's resume.
    if (graphicsRef.current !== "ok") runtime.rendererFailed();
    graphicsRef.current = runtime.state().graphics;
    setPage(runtime.state());
    restartRef.current = () => {
      controls.clear();
      current.restart();
      current.drainEvents();
      bus.current.events.length = 0;
      previousLock = null;
      runtime.sound.clear();
      shownTick = 0;
      shownStatus = "running";
      // A restart is a tap, so it resumes too; it stays paused while there is nothing to draw with.
      runtime.resume();
      setSnapshot(current.snapshot());
      setTrained(NO_TRAINING_DONE);
    };
    const keyDown = (event: KeyboardEvent) => {
      if (event.key === "r" || event.key === "R") { restartRef.current(); event.preventDefault(); }
    };
    window.addEventListener("keydown", keyDown);
    return () => {
      window.removeEventListener("keydown", keyDown);
      runtime.dispose();
      loop.stop();
      current.dispose();
      runtimeRef.current = null;
      restartRef.current = () => undefined;
    };
  }, [city, vehicle, difficulty, training, controls]);

  const rendererFailed = useCallback(() => runtimeRef.current?.rendererFailed(), []);
  const retryRenderer = useCallback(() => runtimeRef.current?.retry(), []);

  if (failure) return <section className="drive" aria-label="Combat city"><p role="alert" className="drive-error">The city fight could not start: {failure} <button type="button" onClick={onChangePlace}>Change place</button></p></section>;
  const player = snapshot?.vehicles.find((v) => v.playerId === PLAYER_ID);
  const hurt = snapshot && player && player.alive && snapshot.tick - player.lastHitTick < 12 && snapshot.match.status === "running";
  const result = snapshot && snapshot.match.status !== "running" ? snapshot.match : null;
  const won = result?.status === "won";
  const retryLevel = result && !training && stepDifficulty(result.difficulty, won ? "harder" : "easier");
  const retry = DIFFICULTIES.find(({ id }) => id === retryLevel);
  const toggleSound = () => {
    runtimeRef.current?.sound.setMuted(!muted);
    onSoundChange(!muted);
  };
  return <section className="drive" aria-label="Combat city">
    {snapshot && <Hud snapshot={snapshot} onRestart={() => restartRef.current()} muted={muted} onToggleSound={toggleSound} training={training ? trained : undefined} />}
    <div ref={stageRef} className="drive-stage" style={{ position: "relative", maxWidth: "none" }}>
      {match && <CityBattle city={city} match={match} bus={bus} vehicle={vehicle} page={page} onRendererFailed={rendererFailed} onRetry={retryRenderer} />}
      <div aria-hidden="true" style={{ position: "absolute", inset: 0, borderRadius: 12, pointerEvents: "none", boxShadow: hurt ? "inset 0 0 70px 18px rgba(232,60,40,0.55)" : "inset 0 0 0 0 rgba(232,60,40,0)", transition: "box-shadow 120ms ease-out" }} />
      <TouchControls controls={controls} />
      {result && <div className="results" role="dialog" aria-label="Match results">
        <p>{training ? (trainingComplete(trained) ? "Training complete" : "Training over") : won ? "Victory" : "Wrecked"}</p>
        {!training && <p className="results-level">Difficulty: {DIFFICULTIES.find((d) => d.id === result.difficulty)?.label ?? result.difficulty}</p>}
        {award && <RewardSummary store={progress} award={award} />}
        <div className="results-actions">
          <button type="button" onClick={() => restartRef.current()}>Restart</button>
          {retry && !training && <button type="button" onClick={() => onRetryDifficulty(retry.id)}>{won ? "Try" : "Retry on"} {retry.label}</button>}
          <button type="button" onClick={onChangePlace}>{training ? "Back to start" : "Change place"}</button>
        </div>
      </div>}
      {page.paused && page.graphics === "ok" && <button type="button" className="resume" onClick={() => runtimeRef.current?.resume()}>Paused — tap to resume</button>}
    </div>
    <p className="drive-hint">Tap the arena to activate sound. On a phone, drag the left side to steer (drag down to reverse) and use the buttons on the right to brake and fire; Auto gas keeps you driving. On a keyboard, WASD or arrows drive, Space fires, Q fires a missile, E uses your special, Shift is the handbrake and R restarts. A gamepad works too.</p>
  </section>;
}

export interface AppProps {
  /** Replaces the live city loader (tests). */
  loadCity?: (point: LatLon, report: (message: string) => void) => Promise<LiveCityOutcome>;
  /** Replaces the Nominatim place search (tests). */
  search?: PlaceSearch;
  /** Replaces the MapLibre map (tests). */
  createMap?: MapFactory;
}

export default function App({ loadCity = loadLiveCityInBrowser, search, createMap }: AppProps) {
  const [selected, setSelected] = useState(0);
  const vehicle = VEHICLES[selected]!;
  // One controls adapter (keys, touch, gamepad) drives the city fight.
  const controls = useDriverControls();
  const [placeSearch] = useState<PlaceSearch>(() => search ?? createPlaceSearch());
  const cityLoader = useRef(loadCity);
  cityLoader.current = loadCity;
  const [requestCity] = useState(() => createCityJobs((point, report) => cityLoader.current(point, report)));
  const [requestDriveCity] = useState((): DriveCityLoader => {
    let running: Promise<LiveCityOutcome> | null = null;
    // A tile build can outlive Leave. Wait for it before starting another World Drive request.
    const load: DriveCityLoader = (point, report, signal) => {
      if (signal.aborted) return Promise.reject(signal.reason);
      if (running) {
        const next = () => load(point, report, signal);
        return running.then(next, next);
      }
      const job = requestCity(point, report);
      running = job;
      const done = () => { running = null; };
      void job.then(done, done);
      return job;
    };
    return load;
  });
  const flow = useStartFlow({ loadCity: requestCity, loadDriveCity: requestDriveCity, pinned: PINNED_CITY, pinnedCopy });
  const { phase } = flow;
  // Progress lives here, above the match and its renderer, so neither can take it down with them.
  const [progress] = useState(() => createProgressStore());
  const [muted, setMuted] = useState(readSoundMuted);
  const changeSound = (next: boolean) => { setMuted(next); saveSoundMuted(next); };
  useEffect(() => saveOnInterruption(progress), [progress]);
  const leaveMatch = () => { progress.save(); flow.changePlace(); };
  return <main>
    <header><a className="arcade" href="https://www.oleyarcade.com/">← OleyArcade</a><span className="edition">{phase.name === "playing" ? phase.place.name : "Pick a place"}</span></header>
    {phase.name === "playing"
      ? phase.drive
        ? <Suspense fallback={<section className="drive" aria-label="Opening World Drive">
            <p role="status">Opening World Drive…</p><button type="button" onClick={flow.changePlace}>Leave</button>
          </section>}>
            <WorldDrive place={phase.place} city={phase.city} loadCity={requestDriveCity} difficulty={flow.difficulty} vehicle={vehicle} controls={controls}
              muted={muted} onSoundChange={changeSound} onLeave={flow.changePlace} onEnterCity={flow.enterDriveCity} />
          </Suspense>
        : <CombatSurface city={phase.city} place={phase.place} vehicle={vehicle} difficulty={flow.difficulty} training={phase.training} controls={controls} progress={progress} muted={muted} onSoundChange={changeSound} onChangePlace={leaveMatch} onRetryDifficulty={flow.setDifficulty} />
      : <>
        <section className="intro" aria-labelledby="title"><p className="eyebrow">The world is your arena</p><h1 id="title">WRECK<span>TERRA</span></h1><p className="lede">Take the scenic route.<br/>Leave a wreck.</p></section>
        <StartScreen flow={flow} search={placeSearch} selected={selected} onSelectVehicle={setSelected} createMap={createMap} />
        {phase.name === "start" && <Garage store={progress} />}
        <footer><strong>Every real place is an arena.</strong><p>Pick a spot on the map, choose a car and fight armed bots on its real streets, or take a World Drive through them.</p></footer>
      </>}
  </main>;
}
