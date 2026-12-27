import { useCallback, useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { toCommand } from "../input/intent";
import type { CityData } from "../maps/city-compiler";
import { OPENMAPTILES_ATTRIBUTION } from "../maps/tile-city";
import {
  carryOver, createCellLattice, handoffFor, HANDOFF_HYSTERESIS_M, MAX_SQUARES_IN_MEMORY,
  reanchorLattice, WORLD_DRIVE_RADIUS_CELLS, type WorldCell,
} from "../maps/world-cells";
import {
  carriedCondition, createCityMatch, ENCOUNTER_BOTS, FOLLOW_RADIUS_M, MAX_BOTS, PLAYER_ID,
  type CityMatchAuthority, type Follower,
} from "../sim/combat";
import type { CombatAuthority, CombatSnapshot, CombatVehicleState } from "../sim/contracts";
import type { Difficulty } from "../sim/difficulty";
import { pushEvents, startLoop, type EventBus } from "../sim/world";
import type { Place } from "../ui/place-search";
import type { DriveCityLoader } from "../ui/StartScreen";
import type { FrameShift } from "./ChaseCamera";
import type { Crash } from "./crashes";
import type { DrivingControls } from "./input";
import { RUNNING, type LifecycleState } from "./lifecycle";
import { followFight, NO_FIGHT, wreckLine, type FightLog } from "./fight";
import { DriveHud, PauseButton, PausePanel, SoundSwitch } from "./Hud";
import { usePauseKeys } from "./pause";
import { cuesFor } from "./sound";
import { minesOut, TouchControls } from "./TouchControls";
import { bindMatchRuntime, CityBattle, type MatchRuntimeHandle, type Vehicle } from "./VehicleScene";
import { hypot } from "../sim/exact-math";

const PREFETCH_M = 120;
const LOADING = { message: "Loading the next streets…" };
/** How many ticks pass between HUD snapshots, as in a match. */
const HUD_EVERY_TICKS = 4;

interface WorldDriveProps {
  place: Place;
  city: CityData;
  loadCity: DriveCityLoader;
  difficulty?: Difficulty;
  vehicle: Vehicle;
  /** The cosmetics the car has earned, drawn on the player's car in every square of the drive. */
  cosmetics?: readonly string[];
  controls: DrivingControls;
  muted: boolean;
  onSoundChange(muted: boolean): void;
  onLeave(): void;
  onEnterCity(city: CityData): void;
}

interface Scene { city: CityData; match: CityMatchAuthority; key: number; shift: FrameShift | null }
interface Edge { message: string; retry?: WorldCell }

/** The snapshot the HUD shows, outside React state so a HUD update re-renders only the HUD, not the 3D view beside it. */
interface HudFeed {
  snapshot: CombatSnapshot | null;
  fight: FightLog;
  listeners: Set<() => void>;
}

function useHudFeed(feed: HudFeed): CombatSnapshot | null {
  return useSyncExternalStore(
    (listener) => { feed.listeners.add(listener); return () => { feed.listeners.delete(listener); }; },
    () => feed.snapshot,
  );
}

function LiveDriveHud({ feed }: { feed: HudFeed }) {
  const snapshot = useHudFeed(feed);
  return snapshot && <DriveHud snapshot={snapshot} fight={feed.fight} />;
}

function LiveTouchControls({ feed, controls }: { feed: HudFeed; controls: DrivingControls }) {
  const snapshot = useHudFeed(feed);
  return <TouchControls controls={controls} car={snapshot?.vehicles.find((car) => car.playerId === PLAYER_ID)} mines={minesOut(snapshot)} />;
}

function prefetchDirection(position: { x: number; z: number }, stepMetres: { x: number; z: number }) {
  const eastWest = stepMetres.x / 2 + HANDOFF_HYSTERESIS_M - Math.abs(position.x);
  const northSouth = stepMetres.z / 2 + HANDOFF_HYSTERESIS_M - Math.abs(position.z);
  if (Math.min(eastWest, northSouth) > PREFETCH_M) return null;
  return eastWest <= northSouth ? { di: Math.sign(position.x), dj: 0 } : { di: 0, dj: Math.sign(position.z) };
}

function encounterSeed(seed: number, key: string): number {
  for (let i = 0; i < key.length; i += 1) seed = Math.imul(seed, 31) + key.charCodeAt(i);
  return seed >>> 0;
}

/**
 * The living bots on the car's tail, nearest first, carried over the same square line as the car.
 * One whose carried place is outside the next square's bounds stays behind; at most `room` follow.
 */
function followersFor(
  bots: readonly CombatVehicleState[],
  car: { x: number; z: number },
  from: WorldCell["offset"],
  to: WorldCell["offset"],
  next: CityData,
  room: number,
): Follower[] {
  const { minX, maxX, minZ, maxZ } = next.bounds;
  return bots
    .filter((bot) => bot.bot && bot.alive)
    .map((bot) => ({ bot, gap: hypot(bot.x - car.x, bot.z - car.z) }))
    .filter(({ gap }) => gap <= FOLLOW_RADIUS_M)
    .sort((a, b) => a.gap - b.gap)
    .map(({ bot }) => ({ bot, at: carryOver(bot, from, to) }))
    .filter(({ at }) => at.x > minX && at.x < maxX && at.z > minZ && at.z < maxZ)
    .slice(0, Math.max(0, room))
    .map(({ bot, at }) => ({
      kind: bot.kind, x: at.x, z: at.z, heading: bot.heading, speed: bot.speed, condition: carriedCondition(bot),
    }));
}

function createDrive(
  { place, city, loadCity, vehicle, difficulty }: Pick<WorldDriveProps, "place" | "city" | "loadCity" | "vehicle" | "difficulty">,
  showEdge: (edge: Edge | null) => void,
  enter: (scene: Scene, crossed: boolean) => void,
) {
  let lattice = createCellLattice(place);
  const first = lattice.neighbourCell(0, 0);
  if (!first.ok) throw new Error(first.reason);
  const options = { seed: 20261124, playerVehicle: vehicle.id, difficulty };
  let match = createCityMatch(city, { ...options, freeDrive: {} });
  let active = first;
  const built = new Map([[active.key, city]]);
  const met = new Set([active.key]);
  const failures = new Map<string, { message: string; retryable: boolean }>();
  const lifetime = new AbortController();
  let pending = false;
  let target: WorldCell | null = null;
  let shown: Edge | null = null;
  let sceneKey = 0;
  enter({ city, match, key: sceneKey, shift: null }, false);

  function show(edge: Edge | null) {
    if (edge?.message === shown?.message && edge?.retry?.key === shown?.retry?.key) return;
    shown = edge;
    showEdge(edge);
  }

  function replaceMatch(square: CityData, nextMatch: CityMatchAuthority, shift: FrameShift | null) {
    match.dispose();
    match = nextMatch;
    target = null;
    show(null);
    enter({ city: square, match, key: ++sceneKey, shift }, shift !== null);
  }

  function remember(key: string, square: CityData) {
    built.delete(key);
    if (built.size >= MAX_SQUARES_IN_MEMORY) {
      for (const old of built.keys()) {
        if (old === active.key) continue;
        built.delete(old);
        break;
      }
    }
    built.set(key, square);
  }

  function showTarget(next: WorldCell) {
    const failure = failures.get(next.key);
    if (built.has(next.key)) show(null);
    else if (failure) show({ message: failure.message, retry: failure.retryable ? next : undefined });
    else show(LOADING);
  }

  async function request(next: WorldCell) {
    if (lifetime.signal.aborted || pending) return;
    pending = true;
    failures.delete(next.key);
    show(LOADING);
    try {
      const outcome = await loadCity(next.center, () => undefined, lifetime.signal);
      if (lifetime.signal.aborted) return;
      if (outcome.ok) remember(next.key, outcome.city);
      else failures.set(next.key, { message: outcome.reason, retryable: outcome.kind === "retryable" });
    } catch (error) {
      if (!lifetime.signal.aborted) {
        failures.set(next.key, { message: `The city could not be built (${error instanceof Error ? error.message : String(error)}).`, retryable: true });
      }
    } finally {
      pending = false;
      if (!lifetime.signal.aborted && target?.key === next.key) showTarget(next);
    }
  }

  return {
    // Keep one page lifecycle, input binding and audio context while the local match changes.
    authority: {
      get layout() { return match.layout; },
      snapshot: () => match.snapshot(),
      advance: (seconds) => match.advance(seconds),
      submitInput: (input) => match.submitInput(input),
      drainEvents: () => match.drainEvents(),
      restart: () => match.restart(),
      dispose() {
        lifetime.abort();
        built.clear();
        match.dispose();
      },
    } satisfies CombatAuthority,
    stream(player: CombatVehicleState) {
      const position = match.playerMotion();
      let crossing = handoffFor(position, active.stepMetres);
      const direction = crossing ?? prefetchDirection(position, active.stepMetres);
      target = null;
      if (!direction) { show(null); return; }
      const { di, dj } = direction;
      const i = active.i + di;
      const j = active.j + dj;
      let next = lattice.neighbourCell(i, j);
      if (!next.ok && (Math.abs(i) > WORLD_DRIVE_RADIUS_CELLS || Math.abs(j) > WORLD_DRIVE_RADIUS_CELLS)) {
        const anchored = reanchorLattice(active, place.name);
        if (!anchored.ok) { show({ message: anchored.reason }); return; }
        lattice = anchored.lattice;
        active = anchored.cell;
        next = lattice.neighbourCell(di, dj);
        // The new longitude step can move the handoff line within the same square.
        crossing = handoffFor(position, active.stepMetres);
      }
      if (!next.ok) { show({ message: next.reason }); return; }
      target = next;
      const square = built.get(next.key);
      if (crossing?.di === di && crossing.dj === dj && square) {
        const start = carryOver(position, active.offset, next.offset);
        const freeDrive = { start, condition: carriedCondition(player) };
        const tail = match.snapshot().vehicles;
        let nextMatch: CityMatchAuthority;
        try {
          nextMatch = met.has(next.key)
            ? createCityMatch(square, {
                ...options,
                freeDrive: { ...freeDrive, followers: followersFor(tail, position, active.offset, next.offset, square, MAX_BOTS) },
              })
            : createCityMatch(square, {
                ...options,
                seed: encounterSeed(options.seed, next.key),
                freeDrive: {
                  ...freeDrive,
                  encounter: { bots: ENCOUNTER_BOTS },
                  followers: followersFor(tail, position, active.offset, next.offset, square, MAX_BOTS - ENCOUNTER_BOTS),
                },
              });
        } catch (error) {
          built.delete(next.key);
          failures.set(next.key, {
            message: error instanceof Error ? error.message : "The next square could not start.",
            retryable: true,
          });
          showTarget(next);
          return;
        }
        active = next;
        met.add(next.key);
        remember(next.key, square);
        replaceMatch(square, nextMatch, { x: start.x - position.x, z: start.z - position.z });
      } else {
        showTarget(next);
        if (!square && !failures.has(next.key)) void request(next);
      }
    },
    retry(next: WorldCell) {
      if (target?.key === next.key && failures.get(next.key)?.retryable) void request(next);
    },
    driveOn() {
      const square = built.get(active.key)!;
      replaceMatch(square, createCityMatch(square, { ...options, freeDrive: {} }), null);
    },
  };
}

export default function WorldDrive(props: WorldDriveProps) {
  const { controls, vehicle, muted, onSoundChange, onLeave } = props;
  const stageRef = useRef<HTMLDivElement>(null);
  const runtimeRef = useRef<MatchRuntimeHandle | null>(null);
  const driveRef = useRef<ReturnType<typeof createDrive> | null>(null);
  const bus = useRef<EventBus>({ events: [] });
  const [scene, setScene] = useState<Scene | null>(null);
  const [page, setPage] = useState<LifecycleState>(RUNNING);
  const [edge, setEdge] = useState<Edge | null>(null);
  const [wrecked, setWrecked] = useState(false);
  const [wreckedBy, setWreckedBy] = useState<string | null>(null);
  const [wrecks, setWrecks] = useState(0);
  const [failure, setFailure] = useState<string | null>(null);
  const hudFeed = useRef<HudFeed>({ snapshot: null, fight: NO_FIGHT, listeners: new Set() });
  const notifyEntered = useEffectEvent((city: CityData) => props.onEnterCity(city));

  const startDrive = useEffectEvent(() => {
    // The snapshot the HUD last showed: a new scene's match starts a fresh cadence.
    let shownTick = 0;
    let shownAlive = true;
    // The bot the car held a lock on in the last frame: a lock cues only when it starts, as in a city match.
    let previousLock: string | null = null;
    const showHud = (snapshot: CombatSnapshot) => {
      shownTick = snapshot.tick;
      shownAlive = snapshot.vehicles[0]!.alive;
      hudFeed.current.snapshot = snapshot;
      for (const listener of hudFeed.current.listeners) listener();
    };
    let drive: ReturnType<typeof createDrive>;
    try {
      drive = createDrive(props, setEdge, (next, crossed) => {
        bus.current.events.length = 0;
        // A new square's match has its own bots, so its first lock cues again.
        previousLock = null;
        setScene(next);
        showHud(next.match.snapshot());
        if (crossed) notifyEntered(next.city);
      });
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "The driving simulation could not start.");
      return undefined;
    }

    driveRef.current = drive;
    const { authority } = drive;
    const loop = startLoop(authority, {
      sample: (target) => {
        const now = authority.snapshot();
        const intent = controls.sample(undefined, { tick: now.tick, speed: now.vehicles[0]!.speed });
        target.submitInput(toCommand(intent, now.tick, PLAYER_ID));
      },
      onFrame: (frame, ticks) => {
        if (ticks > 0) controls.consume();
        const events = authority.drainEvents();
        const snapshot = frame as CombatSnapshot;
        const lock = snapshot.vehicles.find((car) => car.playerId === PLAYER_ID)?.lockId ?? null;
        runtime.sound.playCues(cuesFor(events, PLAYER_ID, { before: previousLock, after: lock }, snapshot));
        runtime.sound.engine(snapshot.vehicles[0]!);
        previousLock = lock;
        hudFeed.current.fight = followFight(hudFeed.current.fight, events, snapshot, PLAYER_ID);
        pushEvents(bus.current, events);
        let credited = 0;
        for (const event of events) {
          if (event.kind !== "wrecked") continue;
          if (event.playerId === PLAYER_ID) { setWreckedBy(wreckLine(hudFeed.current.fight, snapshot, PLAYER_ID)); setWrecked(true); }
          else if (event.byId === PLAYER_ID && snapshot.vehicles.some((car) => car.bot && car.playerId === event.playerId)) credited += 1;
        }
        if (credited > 0) setWrecks((count) => count + credited);
        const player = snapshot.vehicles[0]!;
        // Before streaming: a square handoff enters a new scene, whose own snapshot must be the one left showing.
        if (snapshot.tick - shownTick >= HUD_EVERY_TICKS || snapshot.tick < shownTick || player.alive !== shownAlive) showHud(snapshot);
        if (player.alive) drive.stream(player);
      },
    });
    const runtime = bindMatchRuntime({ controls, match: authority, loop, surface: stageRef.current, onChange: setPage, muted });
    runtimeRef.current = runtime;
    return () => {
      runtime.dispose();
      loop.stop();
      authority.dispose();
      runtimeRef.current = null;
      driveRef.current = null;
    };
  });
  useEffect(() => startDrive(), []);

  const rendererFailed = useCallback(() => runtimeRef.current?.rendererFailed(), []);
  const retryRenderer = useCallback(() => runtimeRef.current?.retry(), []);
  const hearCrash = useCallback((crashes: readonly Crash[]) => runtimeRef.current?.crash(crashes), []);
  const toggleSound = () => {
    runtimeRef.current?.sound.setMuted(!muted);
    onSoundChange(!muted);
  };
  const driveOn = () => {
    driveRef.current?.driveOn();
    controls.clear();
    setWrecked(false);
    setWreckedBy(null);
  };
  const retry = edge?.retry;
  const pause = () => { if (!wrecked) runtimeRef.current?.hold(); };
  const resume = () => { runtimeRef.current?.resume(); };
  usePauseKeys(() => (page.paused ? resume() : pause()));

  return <section className="drive world-drive" aria-label="World Drive">
    <div className="world-drive-actions">
      <h2 className="visually-hidden">World Drive</h2>
      {!wrecked && !page.paused && <PauseButton onPause={pause} />}
      <SoundSwitch muted={muted} onToggle={toggleSound} />
      <button type="button" onClick={onLeave}>Leave</button>
    </div>
    {failure && <p role="alert" className="drive-error">{failure}</p>}
    <p className="world-drive-tally" aria-live="polite">Wrecked on this drive: {wrecks}</p>
    <LiveDriveHud feed={hudFeed.current} />
    <div ref={stageRef} className="drive-stage world-drive-stage">
      {scene && <CityBattle city={scene.city} match={scene.match} shift={scene.shift} bus={bus} vehicle={vehicle} page={page} onRendererFailed={rendererFailed} onRetry={retryRenderer} cosmetics={props.cosmetics} onCrash={hearCrash} />}
      {scene && !wrecked && <LiveTouchControls feed={hudFeed.current} controls={controls} />}
      {wrecked && !page.paused && <div className="world-drive-wrecked">
        <p role="status">Wrecked</p>
        {wreckedBy && <p className="world-drive-wrecked-by">{wreckedBy}</p>}
        <button type="button" onClick={driveOn}>Drive on</button>
      </div>}
      {page.paused && page.graphics === "ok" && <PausePanel onResume={resume} />}
    </div>
    {!wrecked && <div className="world-drive-edge">
      <p role="status">{edge?.message}</p>
      {retry && <button type="button" onClick={() => driveRef.current?.retry(retry)}>Retry</button>}
    </div>}
    <p className="world-drive-credit">{OPENMAPTILES_ATTRIBUTION}</p>
  </section>;
}
