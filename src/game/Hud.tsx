import type { CombatSnapshot, SpecialKind } from "../sim/contracts";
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

/** Bots and pickups around you, in the direction you are facing, so a fight in the streets is never lost behind a block. */
function Radar({ snapshot }: { snapshot: CombatSnapshot }) {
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
  return (
    <svg className="radar" viewBox="-50 -50 100 100" role="img" aria-label="Radar" style={{ width: 84, height: 84, flex: "none" }}>
      <circle r="49" fill="#0d1510" stroke="#324534" strokeWidth="1.5" />
      <circle r="24" fill="none" stroke="#243428" strokeWidth="0.8" />
      {snapshot.pickups.filter((p) => p.ready).map((p) => {
        const at = place(p.x, p.z);
        return <rect key={p.id} x={at.x - 2} y={at.y - 2} width="4" height="4" fill={p.kind === "health" ? "#53e08a" : "#ffb340"} opacity={at.far ? 0.4 : 0.9} />;
      })}
      {snapshot.vehicles.filter((v) => v.bot && v.alive).map((v) => {
        const at = place(v.x, v.z);
        return <circle key={v.playerId} cx={at.x} cy={at.y} r={at.far ? 3 : 4} fill="#e8553f" stroke={me.lockId === v.playerId ? "#ffffff" : "none"} strokeWidth="1.5" />;
      })}
      <polygon points="0,-6 4,5 0,3 -4,5" fill="#35b6ff" />
    </svg>
  );
}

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

type Player = CombatSnapshot["vehicles"][number];

/** The health label, meter and value, shared by the match HUD and the World Drive HUD. */
function HealthBlock({ player }: { player: Player }) {
  const fraction = player.health / player.maxHealth;
  return (
    <div className="hud-health">
      <span className="hud-label">Health</span>
      <div className="meter" role="meter" aria-label="Your health" aria-valuemin={0} aria-valuemax={player.maxHealth} aria-valuenow={Math.round(player.health)}>
        <div className="meter-fill" style={{ width: `${Math.round(fraction * 100)}%` }} />
      </div>
      <span className="hud-value">{Math.round(player.health)} / {player.maxHealth}</span>
    </div>
  );
}

/** Missiles, lock, special, speed and radar; the match slots its "Bots left" between the special and the speed. */
function CarStats({ snapshot, player, botsLeft }: { snapshot: CombatSnapshot; player: Player; botsLeft?: string }) {
  const ready = player.specialCooldown === 0;
  return (
    <div className="hud-row hud-stats">
      <span>Missiles {player.missiles}/{player.maxMissiles}</span>
      <span className={player.lockId ? "lock lock-on" : "lock"} aria-live="polite">{player.lockId ? "LOCKED" : "No lock"}</span>
      <span>{SPECIAL_NAMES[player.special]}: {ready ? "ready" : `${Math.ceil(player.specialCooldown / TICK_RATE)}s`}</span>
      {botsLeft !== undefined && <span>{botsLeft}</span>}
      <span>{Math.round(Math.abs(player.speed) * 3.6)} km/h</span>
      <Radar snapshot={snapshot} />
    </div>
  );
}

const isCritical = (player: Player) => player.health / player.maxHealth < 0.3 && player.alive;

/** The World Drive HUD: health, missiles, lock, special, speed and radar. A drive has no clock, restart or end banner. */
export function DriveHud({ snapshot }: { snapshot: CombatSnapshot }) {
  const player = snapshot.vehicles.find((v) => v.playerId === PLAYER_ID);
  if (!player) return null;
  return (
    <div className={`hud${isCritical(player) ? " hud-critical" : ""}`}>
      <div className="hud-row"><HealthBlock player={player} /></div>
      <CarStats snapshot={snapshot} player={player} />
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
    <div className={`hud${isCritical(player) ? " hud-critical" : ""}`}>
      <div className="hud-row">
        <HealthBlock player={player} />
        <div className="hud-clock" aria-label="Time left">{clock((match.timeLimitTicks - elapsed) / TICK_RATE)}</div>
        <div className="hud-actions">
          <SoundSwitch muted={muted} onToggle={onToggleSound} />
          <button type="button" className="restart" onClick={onRestart}>Restart</button>
        </div>
      </div>
      <CarStats snapshot={snapshot} player={player} botsLeft={`Bots left ${match.botsAlive}/${bots}`} />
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
