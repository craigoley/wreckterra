import { lazy, memo, Suspense, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";
import cityFile from "../public/maps/midtown/city.json";
import { Garage, RewardSummary } from "./game/Garage";
import { currentCall, followFight, MEDALS, NO_FIGHT, wreckLine, type FightLog, type Medal } from "./game/fight";
import { FightSummary, Hud, PausePanel } from "./game/Hud";
import { NO_TRAINING_DONE, trainingComplete, trainingSteps, type TrainingDone } from "./game/training";
import type { DrivingControls } from "./game/input";
import { RUNNING, type GraphicsState, type LifecycleState } from "./game/lifecycle";
import { usePauseKeys } from "./game/pause";
import type { Crash } from "./game/crashes";
import { cuesFor, readSoundMuted, saveSoundMuted } from "./game/sound";
import { minesOut, TouchControls } from "./game/TouchControls";
import { bindMatchRuntime, CityBattle, useDriverControls, VEHICLES, type MatchRuntimeHandle, type Vehicle } from "./game/VehicleScene";
import { toCommand } from "./input/intent";
import { cityCacheKey, createIndexedDbStore, type LatLon } from "./maps/city-cache";
import type { CityData } from "./maps/city-compiler";
import { createCityJobs } from "./maps/city-jobs";
import { parseCity } from "./maps/midtown";
import { createOffThreadCityBuild } from "./maps/off-thread-city";
import { savesData } from "./maps/data-saver";
import { findPinnedCity, loadPinnedCity } from "./maps/pinned-cities";
import { fullerCity, loadLiveCity, type LiveCityOutcome, type TileRequest } from "./maps/tile-city";
import { createProgressStore, saveOnInterruption, type ProgressStore } from "./progress/profile";
import { earnedMedals, MEDAL_ORDER, MEDALS_KEY, readMedalBook, recordMedals, saveMedalBook } from "./progress/medals";
import { nextGoal } from "./progress/next-goal";
import { placeWins, readPlaceBook, recordPlaceWin, savePlaceBook } from "./progress/place-bests";
import { awardMatch, carCosmetics, newMatchId, type Award } from "./progress/rewards";
import { createCityMatch, MATCH_TICKS, PLAYER_ID } from "./sim/combat";
import { CONTRACT_VERSION, TICK_RATE, type CombatAuthority, type CombatSnapshot } from "./sim/contracts";
import { pushEvents, startLoop, type EventBus } from "./sim/world";
import { refusePagePinch } from "./ui/page-zoom";
import { createPlaceSearch, type Place, type PlaceSearch } from "./ui/place-search";
import { DIFFICULTIES, stepDifficulty, type Difficulty } from "./sim/difficulty";
import { challengeUrl, compareTimes, formatRaceTime, readChallenge, shareChallenge, type Challenge, type ShareOutcome } from "./ui/challenge";
import { StartScreen, SUGGESTED_PLACES, useStartFlow, type DriveCityLoader, type MapFactory, type StartFlow } from "./ui/StartScreen";

const MATCH_SEED = 20261124;
/** Redraw the HUD this often (in ticks); the 3D view reads the match every frame regardless. */
const HUD_EVERY_TICKS = 4;
/** The HUD beside the 3D view redraws many times a second; the view itself only when its own props change. */
const Battle = memo(CityBattle);
const WorldDrive = lazy(() => import("./game/WorldDrive"));
const offThreadBuild = createOffThreadCityBuild();

/** The compiled Midtown district ships inside the app; it is what a refused place falls back to, offline too. */
const PINNED_CITY: CityData | null = (() => {
  try { return parseCity(cityFile); }
  catch { return null; }
})();

/** Build a live city for a picked point from OpenFreeMap tiles, caching it on the device and reporting progress. */
async function loadLiveCityInBrowser(point: LatLon, report: (message: string) => void, waiting?: Promise<void>) {
  report("Preparing the map tile loader…");
  const cache = createIndexedDbStore();
  const nobody = new Promise<void>(() => undefined);
  const behindTheMatch = (request: TileRequest) => offThreadBuild(request, () => undefined, nobody);
  const outcome = await loadLiveCity(point, {
    cache, ...(waiting ? { waiting } : {}),
    prepare: (request, behind) => (behind ? behindTheMatch(request) : offThreadBuild(request, report, waiting)),
  });
  if (!outcome.ok || outcome.from !== "network" || !outcome.city.source.unfinished) return outcome;
  // The player had waited long enough and plays without some of the detail. It is worked out behind the match, for the next one.
  const fuller = loadLiveCity(point, { cache, prepare: behindTheMatch }).then((kept) => (kept.ok ? kept.fuller ?? fullerCity(kept) : null), () => null);
  return { ...outcome, fuller };
}

/** A place must stay picked this long before it is built ahead, so trying spots on the map costs nothing. */
const AHEAD_AFTER_MS = 800;

/**
 * Build the picked place while the player chooses a car, so Play starts at once. Only a place the map already shows: a
 * favourite's saved spot is sent nowhere before Play. A phone set to save data loads nothing ahead.
 */
function usePlaceAhead({ phase, picked, mapPicked }: StartFlow, request: ReturnType<typeof createCityJobs> | null): void {
  const { lat, lon } = mapPicked.place;
  const wanted = request !== null && phase.name === "start" && picked === mapPicked;
  useEffect(() => {
    if (!wanted || savesData()) return undefined;
    // A failure here is not shown: Play asks again and tells the player.
    const timer = setTimeout(() => { request!({ lat, lon }, () => undefined, true).catch(() => undefined); }, AHEAD_AFTER_MS);
    return () => clearTimeout(timer);
  }, [wanted, lat, lon, request]);
}

/** The player reached for the map or the search: look up the map files now, which names no place. */
const getReadyForPlace = (): void => { if (!savesData()) offThreadBuild.getReady(); };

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

/** What the medal book said about one rewarded match: the medals it earned for the first time, and all earned so far. */
interface MedalNote { matchId: string; fresh: readonly Medal[]; earned: ReadonlySet<Medal> }

/** Keep the medals of each rewarded match in the device's medal book, once per match id, however often the results redraw. */
function useMedalBook(award: Award | null, fight: FightLog): MedalNote | null {
  const [note, setNote] = useState<MedalNote | null>(null);
  const matchId = award?.record.id;
  useEffect(() => {
    if (matchId === undefined) { setNote(null); return; }
    // Read the book fresh each time: another tab may have added to it, and a match already recorded changes nothing.
    const book = readMedalBook();
    // Without this match's own entry, so running the effect twice for one match still calls its medals new.
    const before = earnedMedals({ byMatch: Object.fromEntries(Object.entries(book.byMatch).filter(([id]) => id !== matchId)) });
    const next = recordMedals(book, matchId, fight.medals);
    if (next !== book) saveMedalBook(next);
    const earned = earnedMedals(next);
    setNote({ matchId, fresh: MEDAL_ORDER.filter((medal) => earned.has(medal) && !before.has(medal)), earned });
    // Keyed on the match id alone: the fight log of a finished match no longer changes.
  }, [matchId]);
  // Another tab saving to the shared book moves the earned set, so the next medal offered is never one already won.
  // The first-time notices of this match stay as they were; medals only ever join the set.
  useEffect(() => {
    if (matchId === undefined) return undefined;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== MEDALS_KEY) return;
      const saved = earnedMedals(readMedalBook());
      setNote((current) => {
        if (!current || current.matchId !== matchId || MEDAL_ORDER.every((medal) => !saved.has(medal) || current.earned.has(medal))) return current;
        return { ...current, earned: new Set([...current.earned, ...saved]) };
      });
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [matchId]);
  return note?.matchId === matchId ? note : null;
}

/** The player's earlier wins at a picked place with this car and level, as the book held them before this match. */
interface PlaceNote { matchId: string; earlier: readonly number[] }

/**
 * At a place with no tour name, keep each won match in the device's place book once per match id and say which wins
 * came before it. The book is read once per award, before this win is recorded, so a win is never its own earlier best.
 */
function usePlaceBook(award: Award | null, place: Place, vehicle: Vehicle, training: boolean): PlaceNote | null {
  const [note, setNote] = useState<PlaceNote | null>(null);
  const matchId = award?.record.id;
  useEffect(() => {
    const record = award?.record;
    if (matchId === undefined || !record || training || record.passport !== null || record.difficulty === null) { setNote(null); return; }
    const book = readPlaceBook();
    const key = cityCacheKey(place);
    const earlier = placeWins(book, key, vehicle.id, record.difficulty, matchId);
    if (record.outcome === "won") {
      const next = recordPlaceWin(book, matchId, { place: key, vehicle: vehicle.id, difficulty: record.difficulty, ticks: record.ticks });
      if (next !== book) savePlaceBook(next);
    }
    setNote({ matchId, earlier });
    // Keyed on the match id alone: the place, car and level of a finished match no longer change.
  }, [matchId]);
  return note?.matchId === matchId ? note : null;
}

const VERDICT_LABEL ={ beaten: "Beaten", "not-beaten": "Not beaten", tied: "Tied" } as const;

function levelLabel(level: Difficulty): string {
  return DIFFICULTIES.find(({ id }) => id === level)?.label ?? level;
}

type SnapshotCar = CombatSnapshot["vehicles"][number];

/** A car's health as a whole percent of its own maximum. */
function healthPercent(car: SnapshotCar | undefined): number {
  return car && car.maxHealth > 0 ? Math.round((100 * car.health) / car.maxHealth) : 0;
}

/** The bot still running with the most health: the car the player had to beat when the clock ended. */
function bestBot(snapshot: CombatSnapshot): SnapshotCar | undefined {
  let best: SnapshotCar | undefined;
  for (const car of snapshot.vehicles) {
    if (car.bot && car.alive && (!best || car.health / car.maxHealth > best.health / best.maxHealth)) best = car;
  }
  return best;
}

const sameNames = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((name, i) => name === b[i]);

function CombatSurface({ city, place, vehicle, difficulty, training, challenge, controls, progress, muted, onSoundChange, onChangePlace, onRetryDifficulty, onPlayPlace, onStartOver }: {
  city: CityData;
  place: Place;
  vehicle: Vehicle;
  difficulty: Difficulty;
  /** A training run: targets that never fire, a checklist, and no reward. */
  training: boolean;
  /** The accepted challenge for exactly this place, car and level; absent when there is none to compare. */
  challenge?: Challenge;
  controls: DrivingControls;
  progress: ProgressStore;
  muted: boolean;
  onSoundChange: (muted: boolean) => void;
  onChangePlace: () => void;
  onRetryDifficulty: (level: Difficulty) => void;
  /** Start a match at a curated place with the car and level already chosen. */
  onPlayPlace: (place: Place) => void;
  /** The match is about to start over. True when the place itself changes, which starts a new match by itself. */
  onStartOver: () => boolean;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const runtimeRef = useRef<MatchRuntimeHandle | null>(null);
  const currentMute = useEffectEvent(() => muted);
  const restartRef = useRef<() => void>(() => undefined);
  const bus = useRef<EventBus>({ events: [] });
  // The match with the city it is fought in, so the view never draws one with the other's.
  const [scene, setScene] = useState<{ match: CombatAuthority; city: CityData } | null>(null);
  // What the car has earned, read when a match starts and again on Restart, and never while one runs.
  const [cosmetics, setCosmetics] = useState<readonly string[]>([]);
  const match = scene?.match ?? null;
  const startOver = useEffectEvent(onStartOver);
  const [snapshot, setSnapshot] = useState<CombatSnapshot | null>(null);
  const [restarted, setRestarted] = useState(false);
  const [fight, setFight] = useState<FightLog>(NO_FIGHT);
  const [page, setPage] = useState<LifecycleState>(RUNNING);
  // A new match (a retry on another level) gets a new runtime, which cannot hear the old canvas come back.
  const graphicsRef = useRef<GraphicsState>("ok");
  const [failure, setFailure] = useState<string | null>(null);
  const award = useMatchReward(progress, snapshot, vehicle, place, training);
  const medalNote = useMedalBook(award, fight);
  const placeNote = usePlaceBook(award, place, vehicle, training);
  // The goal follows the saved profile, so a win saved from another tab moves it as it moves RewardSummary.
  const { profile } = useSyncExternalStore(progress.subscribe, progress.state, progress.state);
  const [trained, setTrained] = useState<TrainingDone>(NO_TRAINING_DONE);
  const [shared, setShared] = useState<{ outcome: ShareOutcome; url: string } | null>(null);
  const status = snapshot?.match.status;
  // A new play (a restart or a retry) has no link shared yet.
  useEffect(() => setShared(null), [status]);

  useEffect(() => {
    let current: CombatAuthority;
    try { current = createCityMatch(city, { seed: MATCH_SEED, playerVehicle: vehicle.id, difficulty, training }); }
    catch (error) { setFailure(error instanceof Error ? error.message : "The combat simulation could not start."); return undefined; }
    setFailure(null);
    setRestarted(false);
    setTrained(NO_TRAINING_DONE);
    setCosmetics((was) => sameNames(was, carCosmetics(progress.state().profile, vehicle.id)) ? was : carCosmetics(progress.state().profile, vehicle.id));
    setScene({ match: current, city });
    setSnapshot(current.snapshot());
    bus.current.events.length = 0;
    let shownTick = 0;
    let shownStatus = current.snapshot().match.status;
    let log = NO_FIGHT;
    setFight(log);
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
        runtime.sound.engine(next.match.status === "running" ? next.vehicles[0]! : null);
        previousLock = lock;
        log = followFight(log, events, next, PLAYER_ID);
        pushEvents(bus.current, events);
        if (training) setTrained((done) => trainingSteps(done, events, next, PLAYER_ID));
        if (next.tick - shownTick >= HUD_EVERY_TICKS || next.tick < shownTick || next.match.status !== shownStatus) {
          shownTick = next.tick;
          shownStatus = next.match.status;
          setSnapshot(next);
          setFight(log);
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
      if (startOver()) return;
      setRestarted(true);
      current.restart();
      setCosmetics((was) => sameNames(was, carCosmetics(progress.state().profile, vehicle.id)) ? was : carCosmetics(progress.state().profile, vehicle.id));
      current.drainEvents();
      bus.current.events.length = 0;
      previousLock = null;
      log = NO_FIGHT;
      setFight(log);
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
  const hearCrash = useCallback((crashes: readonly Crash[]) => runtimeRef.current?.crash(crashes), []);
  // A finished match has nothing to hold. The runtime refuses the rest: a held match, or a view that is lost.
  const pause = () => { if (match?.snapshot().match.status === "running") runtimeRef.current?.hold(); };
  const resume = () => { runtimeRef.current?.resume(); };
  usePauseKeys(() => (page.paused ? resume() : pause()));

  if (failure) return <section className="drive" aria-label="Combat city"><p role="alert" className="drive-error">The city fight could not start: {failure} <button type="button" onClick={onChangePlace}>Change place</button></p></section>;
  const player = snapshot?.vehicles.find((v) => v.playerId === PLAYER_ID);
  const hurt = snapshot && player && player.alive && snapshot.tick - player.lastHitTick < 12 && snapshot.match.status === "running";
  const result = snapshot && snapshot.match.status !== "running" ? snapshot.match : null;
  const won = result?.status === "won";
  // The wreck that ends a match gets its call too: the results wait for it, but never while the match is held.
  const lastCall = !!snapshot && !page.paused && currentCall(fight, snapshot.tick) !== null;
  const onClock = !training && result?.reason === "time-limit";
  const wreckedBy = result && !training && !won && !onClock && snapshot ? wreckLine(fight, snapshot, PLAYER_ID) : null;
  const retryLevel = result && !training && stepDifficulty(result.difficulty, won ? "harder" : "easier");
  const retry = DIFFICULTIES.find(({ id }) => id === retryLevel);
  const endedTick = won && !training ? result.endedTick : null;
  const myTicks = endedTick !== null && endedTick >= 1 && endedTick <= MATCH_TICKS ? endedTick : null;
  // One next thing to try. A training run, an accepted challenge's own comparison and a place with no tour name before the place book is read offer none.
  const goal = result && award && !training && !challenge ? nextGoal(profile, award.record, SUGGESTED_PLACES.map((p) => p.name), medalNote?.earned, award.record.passport === null ? placeNote?.earlier : undefined) : null;
  const goalPlace = goal?.kind === "city" ? SUGGESTED_PLACES.find((p) => p.name === goal.place) : undefined;
  const shareLink = () => {
    if (myTicks === null || !result) return;
    const time = formatRaceTime(myTicks);
    const url = challengeUrl(window.location.href, { place, vehicle: vehicle.id, difficulty: result.difficulty, ticks: myTicks });
    const text = `Beat my ${time} at ${place.name} in ${vehicle.name} on ${levelLabel(result.difficulty)} in Wreckterra.`;
    void shareChallenge(url, text).then((outcome) => setShared({ outcome, url }));
  };
  const toggleSound = () => {
    runtimeRef.current?.sound.setMuted(!muted);
    onSoundChange(!muted);
  };
  // Use match time so a slow first render leaves time to read the hint.
  const seconds = (snapshot?.tick ?? 0) / TICK_RATE;
  const fadeHint = restarted || seconds >= 9 ? "all" : seconds >= 4 ? "touch" : undefined;
  return <section className="drive" aria-label="Combat city">
    {snapshot && <Hud snapshot={snapshot} fight={fight} onRestart={() => restartRef.current()} muted={muted} onToggleSound={toggleSound} onPause={page.paused || result ? undefined : pause} training={training ? trained : undefined} ramps={match?.layout.ramps} />}
    <div ref={stageRef} className="drive-stage">
      {scene && <Battle city={scene.city} match={scene.match} bus={bus} vehicle={vehicle} page={page} onRendererFailed={rendererFailed} onRetry={retryRenderer} cosmetics={cosmetics} onCrash={hearCrash} />}
      <div aria-hidden="true" style={{ position: "absolute", inset: 0, zIndex: 1, pointerEvents: "none", boxShadow: hurt ? "inset 0 0 70px 18px rgba(232,60,40,0.55)" : "inset 0 0 0 0 rgba(232,60,40,0)", transition: "box-shadow 120ms ease-out" }} />
      <TouchControls controls={controls} car={player} mines={minesOut(snapshot)} />
      {result && !lastCall && <div className={`results results-${training ? "training" : won ? "won" : "lost"}`} role="dialog" aria-label="Match results">
        <p className="results-title">{training ? (trainingComplete(trained) ? "Training complete" : "Training over") : won ? "Victory" : onClock ? "Time's up" : "Wrecked"}</p>
        {wreckedBy && <p className="results-reason results-wrecked-by">{wreckedBy}</p>}
        {onClock && <p className="results-reason">{won ? "Time ran out and your car was the healthiest." : `The healthiest car wins when time runs out. Yours had ${healthPercent(player)}%, the healthiest bot ${healthPercent(snapshot ? bestBot(snapshot) : undefined)}%.`}</p>}
        {!training && <p className="results-level">Difficulty: {levelLabel(result.difficulty)}</p>}
        {challenge && !training && <p className="results-challenge">{`Challenge time ${formatRaceTime(challenge.ticks)}`}</p>}
        {myTicks !== null && <p className="results-challenge">{challenge ? `Your time ${formatRaceTime(myTicks)} · ${VERDICT_LABEL[compareTimes(myTicks, challenge.ticks)]}` : `Your time ${formatRaceTime(myTicks)}`}</p>}
        {!training && medalNote?.fresh.map((medal) => <p key={medal} className="results-new-medal">{`New medal: ${MEDALS[medal].name}`}</p>)}
        {goal?.kind === "medal" && <p className="results-next-medal">{`Next medal: ${MEDALS[goal.medal].name} — ${MEDALS[goal.medal].how}`}</p>}
        {goal?.kind === "best" && <p className="results-best">{`${goal.newBest ? "New best here" : "Your best here"}: ${formatRaceTime(goal.ticks)}`}</p>}
        {!training && <FightSummary fight={fight} />}
        {award && <RewardSummary store={progress} award={award} />}
        {myTicks !== null && <div className="results-share">
          <button type="button" onClick={shareLink}>Challenge a friend</button>
          <small className="share-hint">The link shows {place.name} on the map.</small>
          {shared?.outcome === "copied" && <p role="status" className="share-status">Link copied</p>}
          {shared?.outcome === "manual" && <input type="text" readOnly aria-label="Challenge link" className="share-link" value={shared.url} onFocus={(event) => event.currentTarget.select()} />}
        </div>}
        <div className="results-actions">
          {goalPlace && <button type="button" onClick={() => onPlayPlace(goalPlace)}>{`Play ${goalPlace.name}`}</button>}
          {goal?.kind === "medal" && <button type="button" onClick={() => restartRef.current()}>{`Go for ${MEDALS[goal.medal].name}`}</button>}
          {goal?.kind === "best" && <button type="button" onClick={() => restartRef.current()}>{`Beat ${formatRaceTime(goal.ticks)}`}</button>}
          <button type="button" onClick={() => restartRef.current()}>Restart</button>
          {retry && !training && <button type="button" onClick={() => { onStartOver(); onRetryDifficulty(retry.id); }}>{won ? "Try" : "Retry on"} {retry.label}</button>}
          <button type="button" onClick={onChangePlace}>{training ? "Back to start" : "Change place"}</button>
        </div>
      </div>}
      {page.paused && page.graphics === "ok" && <PausePanel onResume={resume} onLeave={onChangePlace} leaveLabel="Leave the match" />}
    </div>
    <p className="drive-hint" data-fade={fadeHint}>
      {!training && snapshot && <strong className="drive-goal">Wreck all {snapshot.vehicles.filter((v) => v.bot).length} bots.</strong>}
      <span className="drive-keys">Click the street for sound. WASD or arrows drive, Space fires, Q fires a missile, E uses your special, R drops a mine and Shift is the handbrake. Escape or P pauses. A gamepad works too.</span>
    </p>
  </section>;
}

/** The accepted challenge, only while the match playing is exactly its place, car and level (and not a training run). */
function sameMatch(challenge: Challenge | null, phase: { name: string; place?: Place; training?: boolean }, vehicle: Vehicle, level: Difficulty): Challenge | undefined {
  if (!challenge || phase.name !== "playing" || phase.training || !phase.place) return undefined;
  const same = phase.place.lat === challenge.place.lat && phase.place.lon === challenge.place.lon && vehicle.id === challenge.vehicle && level === challenge.difficulty;
  return same ? challenge : undefined;
}

export interface AppProps {
  /** Replaces the live city loader (tests). */
  loadCity?: (point: LatLon, report: (message: string) => void, waiting?: Promise<void>) => Promise<LiveCityOutcome>;
  /** Replaces the Nominatim place search (tests). */
  search?: PlaceSearch;
  /** Replaces the MapLibre map (tests). */
  createMap?: MapFactory;
}

export default function App({ loadCity = loadLiveCityInBrowser, search, createMap }: AppProps) {
  useEffect(() => refusePagePinch(document), []);
  const [selected, setSelected] = useState(0);
  const vehicle = VEHICLES[selected]!;
  // One controls adapter (keys, touch, gamepad) drives the city fight.
  const controls = useDriverControls();
  const [placeSearch] = useState<PlaceSearch>(() => search ?? createPlaceSearch());
  const cityLoader = useRef(loadCity);
  cityLoader.current = loadCity;
  const [requestCity] = useState(() => createCityJobs((point, report, waiting) => (waiting ? cityLoader.current(point, report, waiting) : cityLoader.current(point, report))));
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
  usePlaceAhead(flow, loadCity === loadLiveCityInBrowser ? requestCity : null);
  // Progress lives here, above the match and its renderer, so neither can take it down with them.
  const [progress] = useState(() => createProgressStore());
  // A World Drive wears what the car had earned when it opened. A result another tab saves during the drive
  // shows from the next one, and a square handoff does not re-read it.
  const driving = phase.name === "playing" && phase.drive;
  const driveCosmetics = useMemo(() => (driving ? carCosmetics(progress.state().profile, vehicle.id) : []), [driving, progress, vehicle.id]);
  const [muted, setMuted] = useState(readSoundMuted);
  const changeSound = (next: boolean) => { setMuted(next); saveSoundMuted(next); };
  useEffect(() => saveOnInterruption(progress), [progress]);
  const leaveMatch = () => { progress.save(); flow.changePlace(); };
  // The same car and level, a new place: pick it, then press Play for it, as accepting a challenge does.
  const playPlace = (place: Place) => { progress.save(); flow.pick(place, true); flow.play(place); };
  // A challenge link is read once, on mount. Reading it starts nothing: only Accept does.
  const [offer] = useState(() => typeof window === "undefined" ? null : readChallenge(window.location.search));
  const [offerOpen, setOfferOpen] = useState(true);
  const [accepted, setAccepted] = useState<Challenge | null>(null);
  const acceptChallenge = (challenge: Challenge) => {
    setSelected(Math.max(0, VEHICLES.findIndex((item) => item.id === challenge.vehicle)));
    flow.setDifficulty(challenge.difficulty);
    flow.pick(challenge.place, true);
    flow.play(challenge.place);
    setAccepted(challenge);
    setOfferOpen(false);
  };
  const challengeCar = offer && offer !== "invalid" ? VEHICLES.find((item) => item.id === offer.vehicle) : undefined;
  return <main>
    <header><a className="arcade" href="https://www.oleyarcade.com/">← OleyArcade</a><span className="edition">{phase.name === "playing" ? phase.place.name : "Pick a place"}</span></header>
    {phase.name === "playing"
      ? phase.drive
        ? <Suspense fallback={<section className="drive" aria-label="Opening World Drive">
            <p role="status">Opening World Drive…</p><button type="button" onClick={flow.changePlace}>Leave</button>
          </section>}>
            <WorldDrive place={phase.place} city={phase.city} loadCity={requestDriveCity} difficulty={flow.difficulty} vehicle={vehicle} cosmetics={driveCosmetics} controls={controls}
              muted={muted} onSoundChange={changeSound} onLeave={flow.changePlace} onEnterCity={flow.enterDriveCity} />
          </Suspense>
        : <CombatSurface city={phase.city} place={phase.place} vehicle={vehicle} difficulty={flow.difficulty} training={phase.training} challenge={sameMatch(accepted, phase, vehicle, flow.difficulty)} controls={controls} progress={progress} muted={muted} onSoundChange={changeSound} onChangePlace={leaveMatch} onRetryDifficulty={flow.setDifficulty} onPlayPlace={playPlace} onStartOver={flow.takeFuller} />
      : <>
        <section className="intro" aria-labelledby="title"><p className="eyebrow">The world is your arena</p><h1 id="title">WRECK<span>TERRA</span></h1><p className="lede">Take the scenic route. <br/>Leave a wreck.</p></section>
        {phase.name === "start" && offerOpen && offer === "invalid" && <section className="challenge" aria-label="Challenge">
          <p role="alert">This challenge link could not be read.</p>
          <div className="challenge-actions"><button type="button" onClick={() => setOfferOpen(false)}>Dismiss</button></div>
        </section>}
        {phase.name === "start" && offerOpen && offer && offer !== "invalid" && <section className="challenge" aria-label="Challenge">
          <p>{`Challenge: beat ${formatRaceTime(offer.ticks)} at ${offer.place.name} in ${challengeCar?.name ?? offer.vehicle} on ${levelLabel(offer.difficulty)}`}</p>
          <div className="challenge-actions">
            <button type="button" onClick={() => acceptChallenge(offer)}>Accept</button>
            <button type="button" onClick={() => setOfferOpen(false)}>Not now</button>
          </div>
        </section>}
        <StartScreen flow={flow} search={placeSearch} selected={selected} onSelectVehicle={setSelected} createMap={createMap}
          onSeekPlace={loadCity === loadLiveCityInBrowser ? getReadyForPlace : undefined} />
        {phase.name === "start" && <Garage store={progress} />}
        <footer><strong>Every real place is an arena.</strong><p>Pick a spot on the map, choose a car and fight armed bots on its real streets, or take a World Drive through them.</p></footer>
      </>}
  </main>;
}
