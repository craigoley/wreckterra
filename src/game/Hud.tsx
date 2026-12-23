import { memo } from "react";
import type { CombatSnapshot, CombatVehicleState, SpecialKind } from "../sim/contracts";
import { PLAYER_ID } from "../sim/combat";
import { TICK_RATE } from "../sim/contracts";
import { TRAINING_STEPS, type TrainingDone } from "./training";

const SPECIAL_NAMES: Record<SpecialKind, string> = { repair: "Repair kit", shockwave: "Shockwave", afterburner: "Afterburner" };

function clock(seconds: number): string {
  const whole = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

const RADAR_METRES = 160;
const RADAR_RADIUS = 46;

interface RadarMark { id: string; kind: "pickup" | "bot"; fill: string; x: number; y: number; far: boolean; locked: boolean }

function radarMarks(snapshot: CombatSnapshot): RadarMark[] | null {
  const me = snapshot.vehicles.find((v) => v.playerId === PLAYER_ID);
  if (!me) return null;
  const fx = Math.sin(me.heading);
  const fz = Math.cos(me.heading);
  const place = (x: number, z: number): { x: number; y: number; far: boolean } => {
    const dx = x - me.x;
    const dz = z - me.z;
    // Right of travel is (-fz, fx); ahead is up the screen.
    let px = ((dx * -fz + dz * fx) / RADAR_METRES) * RADAR_RADIUS;
    let py = -((dx * fx + dz * fz) / RADAR_METRES) * RADAR_RADIUS;
    const length = Math.hypot(px, py);
    const far = length > RADAR_RADIUS;
    if (far) { px = (px / length) * RADAR_RADIUS; py = (py / length) * RADAR_RADIUS; }
    return { x: px, y: py, far };
  };
  return [
    ...snapshot.pickups.filter((p) => p.ready).map((p): RadarMark => (
      { id: p.id, kind: "pickup", fill: p.kind === "health" ? "#53e08a" : "#ffb340", locked: false, ...place(p.x, p.z) })),
    ...snapshot.vehicles.filter((v) => v.bot && v.alive).map((v): RadarMark => (
      { id: v.playerId, kind: "bot", fill: "#e8553f", locked: me.lockId === v.playerId, ...place(v.x, v.z) })),
  ];
}

/** Bots and pickups around you, in the direction you are facing, so a fight in the streets is never lost behind a block. */
function Radar({ snapshot }: { snapshot: CombatSnapshot }) {
  const marks = radarMarks(snapshot);
  return marks && <RadarFace marks={marks} />;
}

const markSignature = (marks: readonly RadarMark[]) =>
  marks.map((m) => `${m.id}:${m.x.toFixed(1)},${m.y.toFixed(1)},${m.far},${m.locked}`).join(";");

/** Redrawn only when a mark moves by a tenth of a radar unit or changes state, so a steady drive does not repaint it every update. */
const RadarFace = memo(function RadarFace({ marks }: { marks: readonly RadarMark[] }) {
  return (
    <svg className="radar" viewBox="-50 -50 100 100" role="img" aria-label="Radar" style={{ width: 84, height: 84, flex: "none" }}>
      <circle r="49" fill="#0d1510" stroke="#324534" strokeWidth="1.5" />
      <circle r="24" fill="none" stroke="#243428" strokeWidth="0.8" />
      {marks.filter((m) => m.kind === "pickup").map((m) => (
        <rect key={m.id} x={m.x - 2} y={m.y - 2} width="4" height="4" fill={m.fill} opacity={m.far ? 0.4 : 0.9} />
      ))}
      {marks.filter((m) => m.kind === "bot").map((m) => (
        <circle key={m.id} cx={m.x} cy={m.y} r={m.far ? 3 : 4} fill={m.fill} stroke={m.locked ? "#ffffff" : "none"} strokeWidth="1.5" />
      ))}
      <polygon points="0,-6 4,5 0,3 -4,5" fill="#35b6ff" />
    </svg>
  );
}, (before, after) => markSignature(before.marks) === markSignature(after.marks));

/** The moves to learn in a training run, each with its done state for assistive tech. */
function TrainingChecklist({ done }: { done: TrainingDone }) {
  const left = TRAINING_STEPS.filter((step) => !done.has(step.id)).length;
  return <section className="training" aria-label="Training checklist">
    <p className="training-title">Training: {left === 0 ? "all moves learned" : `${left} to go`}</p>
    <ul className="training-steps">
      {TRAINING_STEPS.map((step) => <li key={step.id} className={done.has(step.id) ? "training-done" : undefined}>
        <span aria-hidden="true">{done.has(step.id) ? "✓" : "○"}</span> {step.label}<span className="visually-hidden">{done.has(step.id) ? ": done" : ": to do"}</span>
      </li>)}
    </ul>
  </section>;
}

function SoundSwitch({ muted, onToggle }: { muted: boolean; onToggle: () => void }) {
  return <button type="button" role="switch" aria-label="Sound" aria-checked={!muted} className="sound-switch" onClick={onToggle}>
    Sound <span aria-hidden="true">{muted ? "Off" : "On"}</span>
  </button>;
}

// Each piece takes only the values it shows, so a HUD update redraws just the pieces whose values changed.
const HealthBlock = memo(function HealthBlock({ health, maxHealth }: { health: number; maxHealth: number }) {
  const fraction = health / maxHealth;
  return (
    <div className="hud-health">
      <span className="hud-label">Health</span>
      <div className="meter" role="meter" aria-label="Your health" aria-valuemin={0} aria-valuemax={maxHealth} aria-valuenow={Math.round(health)}>
        <div className="meter-fill" style={{ width: `${Math.round(fraction * 100)}%` }} />
      </div>
      <span className="hud-value">{Math.round(health)} / {maxHealth}</span>
    </div>
  );
});

const hudClass = (player: CombatVehicleState) => `hud${player.health / player.maxHealth < 0.3 && player.alive ? " hud-critical" : ""}`;

const MissileStat = memo(function MissileStat({ missiles, maxMissiles }: { missiles: number; maxMissiles: number }) {
  return <span>Missiles {missiles}/{maxMissiles}</span>;
});

const LockStat = memo(function LockStat({ locked }: { locked: boolean }) {
  return <span className={locked ? "lock lock-on" : "lock"} aria-live="polite">{locked ? "LOCKED" : "No lock"}</span>;
});

const SpecialStat = memo(function SpecialStat({ special, cooldown }: { special: SpecialKind; cooldown: number }) {
  return <span>{SPECIAL_NAMES[special]}: {cooldown === 0 ? "ready" : `${Math.ceil(cooldown / TICK_RATE)}s`}</span>;
});

const SpeedStat = memo(function SpeedStat({ speed }: { speed: number }) {
  return <span>{Math.round(Math.abs(speed) * 3.6)} km/h</span>;
});

/** The car's own readings, shared by the match HUD and the World Drive HUD. */
function CarStats({ player }: { player: CombatVehicleState }) {
  return <>
    <MissileStat missiles={player.missiles} maxMissiles={player.maxMissiles} />
    <LockStat locked={Boolean(player.lockId)} />
    <SpecialStat special={player.special} cooldown={player.specialCooldown} />
  </>;
}

/** Everything the World Drive HUD would draw for a snapshot, as one string: equal readings draw the same HUD. */
export function driveHudReading(snapshot: CombatSnapshot): string {
  const car = snapshot.vehicles.find((v) => v.playerId === PLAYER_ID);
  if (!car) return "";
  const marks = radarMarks(snapshot) ?? [];
  return [
    car.alive, Math.round(car.health), car.maxHealth, car.missiles, car.maxMissiles, car.lockId, car.special,
    car.specialCooldown === 0 ? 0 : Math.ceil(car.specialCooldown / TICK_RATE), Math.round(Math.abs(car.speed) * 3.6),
    markSignature(marks),
  ].join("|");
}

/** What a World Drive shows of the car: health, missiles, lock, special, speed and the radar. It has no clock, restart, sound switch or end banner. */
export function DriveHud({ snapshot }: { snapshot: CombatSnapshot }) {
  const player = snapshot.vehicles.find((v) => v.playerId === PLAYER_ID);
  if (!player) return null;
  return (
    <div className={hudClass(player)}>
      <div className="hud-row">
        <HealthBlock health={player.health} maxHealth={player.maxHealth} />
      </div>
      <div className="hud-row hud-stats">
        <CarStats player={player} />
        <SpeedStat speed={player.speed} />
        <Radar snapshot={snapshot} />
      </div>
    </div>
  );
}

/** Always-visible health, ammo, special, lock and match state, with a one-tap restart. */
export function Hud({ snapshot, onRestart, muted, onToggleSound, training }: {
  snapshot: CombatSnapshot;
  /** The finished training steps; given only in a training run, which shows the checklist. */
  training?: TrainingDone;
  onRestart: () => void;
  muted: boolean;
  onToggleSound: () => void;
}) {
  const player = snapshot.vehicles.find((v) => v.playerId === PLAYER_ID);
  if (!player) return null;
  const { match } = snapshot;
  const elapsed = Math.min(snapshot.tick, match.endedTick ?? snapshot.tick);
  const bots = snapshot.vehicles.filter((v) => v.bot).length;
  return (
    <div className={hudClass(player)}>
      <div className="hud-row">
        <HealthBlock health={player.health} maxHealth={player.maxHealth} />
        <div className="hud-clock" aria-label="Time left">{clock((match.timeLimitTicks - elapsed) / TICK_RATE)}</div>
        <div className="hud-actions">
          <SoundSwitch muted={muted} onToggle={onToggleSound} />
          <button type="button" className="restart" onClick={onRestart}>Restart</button>
        </div>
      </div>
      <div className="hud-row hud-stats">
        <CarStats player={player} />
        <span>Bots left {match.botsAlive}/{bots}</span>
        <SpeedStat speed={player.speed} />
        <Radar snapshot={snapshot} />
      </div>
      {training && <TrainingChecklist done={training} />}
      {match.status !== "running" && (
        <p className={`banner banner-${match.status}`} role="status">
          {match.status === "won"
            ? match.reason === "time-limit" ? "Victory — you held out the clock." : "Victory — last car running!"
            : match.reason === "time-limit" ? "Defeat — time ran out." : "Wrecked!"}
          {" "}Tap Restart to go again.
        </p>
      )}
    </div>
  );
}
