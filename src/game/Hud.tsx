import { memo } from "react";
import type { CombatSnapshot, CombatVehicleState, Ramp, SpecialKind } from "../sim/contracts";
import { MINE_MAX_LIVE, PLAYER_ID } from "../sim/combat";
import { TICK_RATE } from "../sim/contracts";
import { minesOut } from "./TouchControls";
import { accuracy, currentCall, hitByLine, hurtMarks, MEDALS, NO_FIGHT, targetLine, type FightLog } from "./fight";
import { incomingMissiles, lockedOnPlayer } from "./incoming";
import { TRAINING_STEPS, type TrainingDone } from "./training";

const SPECIAL_NAMES: Record<SpecialKind, string> = { repair: "Repair kit", shockwave: "Shockwave", afterburner: "Afterburner" };

function clock(seconds: number): string {
  const whole = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

const RADAR_METRES = 160;
const RADAR_RADIUS = 46;

interface RadarMark { id: string; pickup: "health" | "other" | null; x: number; y: number; far: boolean; locked: boolean; rammer?: boolean; minelayer?: boolean; missile?: boolean; lockingYou?: boolean; ramp?: boolean; angle?: number }

/** Where a point of the arena sits on the radar, relative to the car; clamped to the rim, with `far` set, beyond RADAR_METRES. */
function radarPlace(me: CombatVehicleState, x: number, z: number): { x: number; y: number; far: boolean } {
  const fx = Math.sin(me.heading);
  const fz = Math.cos(me.heading);
  const dx = x - me.x;
  const dz = z - me.z;
  // Right of travel is (-fz, fx); ahead is up the screen.
  let px = ((dx * -fz + dz * fx) / RADAR_METRES) * RADAR_RADIUS;
  let py = -((dx * fx + dz * fz) / RADAR_METRES) * RADAR_RADIUS;
  const length = Math.hypot(px, py);
  const far = length > RADAR_RADIUS;
  if (far) { px = (px / length) * RADAR_RADIUS; py = (py / length) * RADAR_RADIUS; }
  return { x: px, y: py, far };
}

/**
 * Where each jump ramp sits on the radar, with its heading relative to the car's in degrees clockwise, folded into -90 to 90
 * because a ramp works both ways. A ramp with no heading counts as heading 0. Empty with no player car.
 */
export function rampMarks(snapshot: CombatSnapshot, ramps: readonly Ramp[]): { id: string; x: number; y: number; far: boolean; angle: number }[] {
  const me = snapshot.vehicles.find((v) => v.playerId === PLAYER_ID);
  if (!me) return [];
  return ramps.map((ramp, index) => {
    // The sim's heading turns from +z towards +x, which the radar draws anticlockwise (right of travel is -x at heading 0).
    const turned = ((((-(ramp.heading ?? 0) + me.heading) * 180) / Math.PI) % 180 + 180) % 180;
    return { id: `ramp-${index}`, ...radarPlace(me, ramp.x, ramp.z), angle: turned > 90 ? turned - 180 : turned };
  });
}

/** Where each ready pickup, living bot and jump ramp sits on the radar, relative to the car; null with no player car. */
function radarMarks(snapshot: CombatSnapshot, ramps: readonly Ramp[] = []): RadarMark[] | null {
  const me = snapshot.vehicles.find((v) => v.playerId === PLAYER_ID);
  if (!me) return null;
  const place = (x: number, z: number) => radarPlace(me, x, z);
  const lockers = new Set(lockedOnPlayer(snapshot, PLAYER_ID).map((locker) => locker.id));
  return [
    ...rampMarks(snapshot, ramps).map((mark) => ({ ...mark, pickup: null, locked: false, ramp: true })),
    ...snapshot.pickups.filter((p) => p.ready).map((p) => ({ id: p.id, pickup: p.kind === "health" ? "health" as const : "other" as const, ...place(p.x, p.z), locked: false })),
    ...snapshot.vehicles.filter((v) => v.bot && v.alive).map((v) => ({ id: v.playerId, pickup: null, ...place(v.x, v.z), locked: me.lockId === v.playerId, ...(v.role === "rammer" ? { rammer: true } : {}), ...(v.role === "minelayer" ? { minelayer: true } : {}), ...(lockers.has(v.playerId) ? { lockingYou: true } : {}) })),
    ...incomingMissiles(snapshot, PLAYER_ID).flatMap((incoming) => {
      const missile = snapshot.missiles.find((m) => m.id === incoming.id);
      return missile ? [{ id: `missile-${incoming.id}`, pickup: null, ...place(missile.x, missile.z), locked: false, missile: true }] : [];
    }),
  ];
}

/** Draws the marks; skipped while every mark is exactly where it was, so a steady drive does not redraw the radar. */
const RadarView = memo(function RadarView({ marks }: { marks: RadarMark[] }) {
  return (
    <svg className="radar" viewBox="-50 -50 100 100" role="img" aria-label="Radar">
      <circle r="49" fill="#0d1510" stroke="#324534" strokeWidth="1.5" />
      <circle r="24" fill="none" stroke="#243428" strokeWidth="0.8" />
      {marks.filter((m) => m.ramp).map((m) => (
        <polygon key={m.id} role="img" aria-label="Jump ramp" points={`${m.x},${m.y - 3.5} ${m.x + 3.5},${m.y + 3.5} ${m.x},${m.y + 1.5} ${m.x - 3.5},${m.y + 3.5}`} transform={`rotate(${m.angle ?? 0} ${m.x} ${m.y})`} fill="#ffd21a" stroke="#1d2126" strokeWidth="1" strokeLinejoin="round" opacity={m.far ? 0.45 : 1} />
      ))}
      {marks.filter((m) => m.pickup).map((m) => (
        <rect key={m.id} x={m.x - 2} y={m.y - 2} width="4" height="4" fill={m.pickup === "health" ? "#53e08a" : "#ffb340"} opacity={m.far ? 0.4 : 0.9} />
      ))}
      {marks.filter((m) => !m.pickup && !m.missile && !m.ramp).map((m) => m.rammer ? (
        <polygon key={m.id} role="img" aria-label="Rammer" points={`${m.x},${m.y - 6} ${m.x + 5},${m.y} ${m.x},${m.y + 6} ${m.x - 5},${m.y}`} fill="#ffc21a" stroke={m.locked ? "#ffffff" : "#1d2126"} strokeWidth="1.5" opacity={m.far ? 0.7 : 1} />
      ) : m.minelayer ? (
        <rect key={m.id} role="img" aria-label="Minelayer" x={m.x - 4.5} y={m.y - 4.5} width="9" height="9" fill="#ffb000" stroke={m.locked ? "#ffffff" : "#1d2126"} strokeWidth="1.5" opacity={m.far ? 0.7 : 1} />
      ) : (
        <circle key={m.id} cx={m.x} cy={m.y} r={m.far ? 3 : 4} fill="#e8553f" stroke={m.locked ? "#ffffff" : "none"} strokeWidth="1.5" />
      ))}
      {marks.filter((m) => m.lockingYou).map((m) => (
        <circle key={`locking-${m.id}`} className="radar-locking" role="img" aria-label="Locking on you" cx={m.x} cy={m.y} r="7.5" fill="none" stroke="#ff2a1a" strokeWidth="1.6" />
      ))}
      {marks.filter((m) => m.missile).map((m) => (
        <circle key={m.id} className="radar-missile" role="img" aria-label="Missile" cx={m.x} cy={m.y} r={m.far ? 2 : 2.6} fill="#ff2a1a" stroke="#ffffff" strokeWidth="0.8" />
      ))}
      <polygon points="0,-6 4,5 0,3 -4,5" fill="#35b6ff" />
    </svg>
  );
}, (before, after) => before.marks.length === after.marks.length && before.marks.every((m, i) => {
  const n = after.marks[i]!;
  return m.id === n.id && m.pickup === n.pickup && m.x === n.x && m.y === n.y && m.far === n.far && m.locked === n.locked && m.rammer === n.rammer && m.minelayer === n.minelayer && m.missile === n.missile && m.lockingYou === n.lockingYou && m.ramp === n.ramp && m.angle === n.angle;
}));

/** Bots, pickups and jump ramps around you, in the direction you are facing, so a fight in the streets is never lost behind a block. */
function Radar({ snapshot, ramps }: { snapshot: CombatSnapshot; ramps?: readonly Ramp[] }) {
  const marks = radarMarks(snapshot, ramps);
  return marks && <RadarView marks={marks} />;
}

const RAM_WARNING_RANGE_M = 40;
const RAM_WARNING_CONE = 0.5;

/** "Rammer charging!" while a live Rammer burns its afterburner within range and heading at the player's car. */
function RamWarning({ snapshot }: { snapshot: CombatSnapshot }) {
  const me = snapshot.vehicles.find((v) => v.playerId === PLAYER_ID);
  const charging = !!me && me.alive && snapshot.vehicles.some((v) => {
    if (v.role !== "rammer" || !v.alive || v.boost <= 0) return false;
    const dx = me.x - v.x;
    const dz = me.z - v.z;
    if (Math.hypot(dx, dz) > RAM_WARNING_RANGE_M) return false;
    let off = Math.atan2(dx, dz) - v.heading;
    while (off > Math.PI) off -= Math.PI * 2;
    while (off < -Math.PI) off += Math.PI * 2;
    return Math.abs(off) <= RAM_WARNING_CONE;
  });
  return <p className="ram-warning" aria-live="assertive" hidden={!charging}>{charging ? "Rammer charging!" : ""}</p>;
}

/** "Missile incoming!" while a bot's missile is flying at the player's car. */
function MissileWarning({ snapshot }: { snapshot: CombatSnapshot }) {
  const missiles = incomingMissiles(snapshot, PLAYER_ID);
  const flying = missiles.length > 0;
  // A missile coming from ahead draws its arrow at the top of the ring, where the text would sit in a short window:
  // then the text drops below the ring, which no arrow ever reaches.
  const lane = missiles.some((missile) => Math.abs(missile.angle) <= AHEAD_ARROW_DEGREES) ? "below-ring" : "below-ram";
  return <p className="missile-warning" data-lane={lane} aria-live="assertive" hidden={!flying}>{flying ? "Missile incoming!" : ""}</p>;
}

/** "<name> has a lock on you" while a bot that can fire holds a lock on the car; "Missile incoming!" takes over once one flies. */
function LockWarning({ snapshot, fight = NO_FIGHT }: { snapshot: CombatSnapshot; fight?: FightLog }) {
  const lockers = incomingMissiles(snapshot, PLAYER_ID).length > 0 ? [] : lockedOnPlayer(snapshot, PLAYER_ID);
  const text = lockers.length === 0 ? "" : lockers.length === 1 ? `${lockers[0]!.name} has a lock on you` : `${lockers.length} cars have a lock on you`;
  // A fresh hurt arrow from ahead (a gunner that keeps its lock while it hits) lands on the top of the ring, where the
  // text would sit: then the text drops below the ring, which no arrow ever reaches.
  const lane = hurtMarks(fight, snapshot, PLAYER_ID).some((mark) => Math.abs(mark.angle) <= AHEAD_ARROW_DEGREES) ? "below-ring" : "below-ram";
  return <p className="lock-warning" data-lane={lane} aria-live="polite" hidden={lockers.length === 0}>{text}</p>;
}

/** How far either side of straight ahead an arrow can still reach the text's usual place under the Rammer warning. */
const AHEAD_ARROW_DEGREES = 50;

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

export function SoundSwitch({ muted, onToggle }: { muted: boolean; onToggle: () => void }) {
  return <button type="button" role="switch" aria-label="Sound" aria-checked={!muted} className="sound-switch" onClick={onToggle}>
    Sound <span aria-hidden="true">{muted ? "Off" : "On"}</span>
  </button>;
}

export function PauseButton({ onPause }: { onPause: () => void }) {
  return <button type="button" className="pause" aria-label="Pause" onClick={onPause}><span className="pause-bars" aria-hidden="true" /></button>;
}

/** What covers the arena while the match is held: carry on, or leave it. */
export function PausePanel({ onResume, onLeave, leaveLabel }: { onResume: () => void; onLeave?: () => void; leaveLabel?: string }) {
  return <div className="paused">
    <button type="button" className="resume" autoFocus onClick={onResume}>Paused — tap to resume</button>
    {onLeave && <button type="button" className="paused-leave" onClick={onLeave}>{leaveLabel}</button>}
  </div>;
}

/** The health label, the meter and the value, shared by the match and the World Drive. */
const HealthBlock = memo(function HealthBlock({ health, maxHealth }: { health: number; maxHealth: number }) {
  return (
    <div className="hud-health">
      <span className="hud-label">Health</span>
      <div className="meter" role="meter" aria-label="Your health" aria-valuemin={0} aria-valuemax={maxHealth} aria-valuenow={Math.round(health)}>
        <div className="meter-fill" style={{ width: `${Math.round((health / maxHealth) * 100)}%` }} />
      </div>
      <span className="hud-value">{Math.round(health)} / {maxHealth}</span>
    </div>
  );
});

const MissilesStat = memo(function MissilesStat({ missiles, maxMissiles }: { missiles: number; maxMissiles: number }) {
  return <span>Missiles {missiles}/{maxMissiles}</span>;
});

const LockStat = memo(function LockStat({ locked }: { locked: boolean }) {
  return <span className={locked ? "lock lock-on" : "lock"} aria-live="polite">{locked ? "LOCKED" : "No lock"}</span>;
});

const SpecialStat = memo(function SpecialStat({ special, cooldown }: { special: SpecialKind; cooldown: number }) {
  return <span>{SPECIAL_NAMES[special]}: {cooldown === 0 ? "ready" : `${Math.ceil(cooldown / TICK_RATE)}s`}</span>;
});

/** "Mine: ready" until the car lays one, then the whole seconds until the next is ready, or that every mine is out. */
const MineStat = memo(function MineStat({ cooldown, mines }: { cooldown: number | undefined; mines: number }) {
  return <span>Mine: {!cooldown ? (mines >= MINE_MAX_LIVE ? `${mines} out` : "ready") : `${Math.ceil(cooldown / TICK_RATE)}s`}</span>;
});

const SpeedStat = memo(function SpeedStat({ speed }: { speed: number }) {
  return <span>{Math.round(Math.abs(speed) * 3.6)} km/h</span>;
});

const isCritical = (player: CombatVehicleState) => player.health / player.maxHealth < 0.3 && player.alive;

/** A red mark on a ring around the car for each attacker that has just hit it, turned towards that attacker. */
function HurtRing({ snapshot, fight }: { snapshot: CombatSnapshot; fight: FightLog }) {
  const marks = hurtMarks(fight, snapshot, PLAYER_ID);
  if (marks.length === 0) return null;
  return <svg className="hurt-ring" viewBox="-50 -50 100 100" aria-hidden="true">
    {marks.map((mark) => <path key={mark.id} d="M-15 -43A45.5 45.5 0 0 1 15 -43L0 -49.5Z" transform={`rotate(${mark.angle})`} opacity={Math.min(1, mark.fresh * 1.6)} />)}
  </svg>;
}

/** A red arrow on the same ring for each missile flying at the car, turned towards that missile. */
function IncomingRing({ snapshot }: { snapshot: CombatSnapshot }) {
  const missiles = incomingMissiles(snapshot, PLAYER_ID);
  if (missiles.length === 0) return null;
  return <svg className="incoming-ring" viewBox="-50 -50 100 100" aria-hidden="true">
    {missiles.map((missile) => <path key={missile.id} className="incoming-mark" d="M-11 -40L0 -49.5L11 -40L4 -40L4 -34L-4 -34L-4 -40Z" transform={`rotate(${missile.angle})`} />)}
  </svg>;
}

/** What the driver just did: a car wrecked, or the name of the medal it earned. */
const Callout = memo(function Callout({ text, medal }: { text: string | null; medal: boolean }) {
  return <p className="callout" role="status">{text && <span key={text} className={medal ? "callout-medal" : undefined}>{text}</span>}</p>;
});

function FightOverlay({ snapshot, fight }: { snapshot: CombatSnapshot; fight: FightLog }) {
  const shown = currentCall(fight, snapshot.tick);
  return <>
    <HurtRing snapshot={snapshot} fight={fight} />
    <IncomingRing snapshot={snapshot} />
    <Callout text={shown?.text ?? null} medal={shown?.medal ?? false} />
  </>;
}

/** The numbers of a finished match, and the medals it earned. */
export function FightSummary({ fight }: { fight: FightLog }) {
  const aim = accuracy(fight);
  const medals = [...new Set(fight.medals)].map((id) => ({ id, times: fight.medals.filter((other) => other === id).length }));
  return <div className="results-fight">
    <dl>
      <div><dt>Wrecks</dt><dd>{fight.wrecks}</dd></div>
      <div><dt>Accuracy</dt><dd>{aim === null ? "–" : `${aim}%`}</dd></div>
      <div><dt>Damage</dt><dd>{Math.round(fight.damage)}</dd></div>
    </dl>
    {medals.length > 0 && <ul aria-label="Medals">
      {medals.map(({ id, times }) => <li key={id} title={MEDALS[id].how}>{MEDALS[id].name}{times > 1 && ` ×${times}`}</li>)}
    </ul>}
  </div>;
}

/** The car the player has locked or just hit: its name, a health bar and the damage of the last hit. Text and a bar, no motion. */
function TargetPanel({ snapshot, fight }: { snapshot: CombatSnapshot; fight: FightLog }) {
  const target = targetLine(fight, snapshot, PLAYER_ID);
  if (!target) return null;
  // Red from the car's real health, not the rounded-up whole number shown: 29.5 of 100 is below 30 %.
  const car = snapshot.vehicles.find((other) => other.playerId === target.id);
  const low = !!car && car.maxHealth > 0 && car.health / car.maxHealth < 0.3;
  return <section className="hud-target" aria-label="Target" style={{ marginTop: ".35rem", padding: ".3rem .6rem .4rem", background: "rgba(12, 18, 15, .66)", borderLeft: `4px solid ${low ? "#ff5a45" : "#e8553f"}`, fontSize: ".85rem", fontWeight: 600 }}>
    <div style={{ display: "flex", justifyContent: "space-between", gap: ".5rem" }}>
      <span className="hud-target-name" style={{ fontSize: ".7rem", fontWeight: 600, letterSpacing: ".12em", textTransform: "uppercase", color: "#c9d4c2" }}>{target.name}</span>
      {target.damage !== null && <span className="hud-target-damage" style={{ color: "#ffd21a" }}>−{target.damage}</span>}
    </div>
    <div className="meter" role="meter" aria-label={`${target.name} health`} aria-valuemin={0} aria-valuemax={target.maxHealth} aria-valuenow={target.health}>
      <div className="meter-fill" style={{ width: `${Math.round((target.health / target.maxHealth) * 100)}%`, transition: "none", background: low ? "#ff5a45" : "#6fd48a" }} />
    </div>
    <span className="hud-value" style={{ fontSize: "1rem" }}>{target.health} / {target.maxHealth}</span>
  </section>;
}

/** Who just hit the player's car, with what and for how much. Plain text with no motion and no live region: a stream of gun hits must not flood a screen reader. */
function HitByLine({ snapshot, fight }: { snapshot: CombatSnapshot; fight: FightLog }) {
  const line = hitByLine(fight, snapshot, PLAYER_ID);
  return line === null ? null : <p className="hud-hit-by" aria-label="Hit by">{line}</p>;
}

/** The car's own state, in the top left corner: health over the weapons, and under them the target. */
function CarPanel({ player, mines, snapshot, fight }: { player: CombatVehicleState; mines: number; snapshot: CombatSnapshot; fight: FightLog }) {
  return <div className="hud-car">
    <HealthBlock health={player.health} maxHealth={player.maxHealth} />
    <div className="hud-stats">
      <MissilesStat missiles={player.missiles} maxMissiles={player.maxMissiles} />
      <LockStat locked={!!player.lockId} />
      <SpecialStat special={player.special} cooldown={player.specialCooldown} />
      <MineStat cooldown={player.mineCooldown} mines={mines} />
    </div>
    <TargetPanel snapshot={snapshot} fight={fight} />
    <HitByLine snapshot={snapshot} fight={fight} />
  </div>;
}

/** Where the others are and how fast the car goes, in the top right corner. */
function ScanPanel({ snapshot, player, ramps }: { snapshot: CombatSnapshot; player: CombatVehicleState; ramps?: readonly Ramp[] }) {
  return <div className="hud-scan">
    <Radar snapshot={snapshot} ramps={ramps} />
    <div className="hud-stats"><SpeedStat speed={player.speed} /></div>
  </div>;
}

/** The car's health, missiles, lock, special, speed and radar for a World Drive: no clock, Restart, sound switch, bot count or banner. */
export function DriveHud({ snapshot, fight = NO_FIGHT }: { snapshot: CombatSnapshot; fight?: FightLog }) {
  const player = snapshot.vehicles.find((v) => v.playerId === PLAYER_ID);
  if (!player) return null;
  return (
    <div className={`hud${isCritical(player) ? " hud-critical" : ""}`}>
      <CarPanel player={player} mines={minesOut(snapshot)} snapshot={snapshot} fight={fight} />
      <ScanPanel snapshot={snapshot} player={player} />
      <MissileWarning snapshot={snapshot} />
      <LockWarning snapshot={snapshot} fight={fight} />
      <FightOverlay snapshot={snapshot} fight={fight} />
    </div>
  );
}

/** Health, ammo, special, lock and match state, laid over the edges of the arena, with the pause, sound and restart buttons. */
export function Hud({ snapshot, fight = NO_FIGHT, onRestart, muted, onToggleSound, onPause, training, ramps }: {
  snapshot: CombatSnapshot;
  fight?: FightLog;
  /** The finished training steps; given only in a training run, which shows the checklist. */
  training?: TrainingDone;
  /** The match's jump ramps, marked on the radar; absent where there are none. */
  ramps?: readonly Ramp[];
  onRestart: () => void;
  muted: boolean;
  onToggleSound: () => void;
  /** Absent while there is nothing to pause: the match is held or over. */
  onPause?: () => void;
}) {
  const player = snapshot.vehicles.find((v) => v.playerId === PLAYER_ID);
  if (!player) return null;
  const { match } = snapshot;
  const elapsed = Math.min(snapshot.tick, match.endedTick ?? snapshot.tick);
  const bots = snapshot.vehicles.filter((v) => v.bot).length;
  return (
    <div className={`hud${isCritical(player) ? " hud-critical" : ""}`}>
      <CarPanel player={player} mines={minesOut(snapshot)} snapshot={snapshot} fight={fight} />
      <div className="hud-match">
        <div className="hud-clock" aria-label="Time left">{clock((match.timeLimitTicks - elapsed) / TICK_RATE)}</div>
        <div className="hud-stats"><span>Bots left {match.botsAlive}/{bots}</span></div>
        <RamWarning snapshot={snapshot} />
      </div>
      <MissileWarning snapshot={snapshot} />
      <LockWarning snapshot={snapshot} fight={fight} />
      <div className="hud-actions">
        {onPause && <PauseButton onPause={onPause} />}
        <SoundSwitch muted={muted} onToggle={onToggleSound} />
        <button type="button" className="restart" onClick={onRestart}>Restart</button>
      </div>
      <ScanPanel snapshot={snapshot} player={player} ramps={ramps} />
      <FightOverlay snapshot={snapshot} fight={fight} />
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
