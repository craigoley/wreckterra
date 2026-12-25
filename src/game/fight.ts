/**
 * What a fight looks like from the driver's seat: who is hitting the car and from where, what the driver has
 * just done well, and the numbers the results screen shows. No React and no simulation state: it only folds the
 * events a match emits, and a snapshot, so a replay of the same match always tells the same story.
 */
import { TICK_RATE, type CombatSnapshot, type SimEvent, type VehicleKind, type WeaponKind } from "../sim/contracts";

export type Medal = "triple" | "double" | "trap" | "long" | "close" | "untouched";

/** The special wrecks, the hardest first: one wreck is called by the first that fits. */
export const MEDALS: Readonly<Record<Medal, { name: string; how: string }>> = {
  triple: { name: "Triple wreck", how: "three wrecks in a row" },
  double: { name: "Double wreck", how: "two wrecks in a row" },
  trap: { name: "Mine trap", how: "a wreck with a mine" },
  long: { name: "Long shot", how: "a wreck from far away" },
  close: { name: "Close call", how: "a wreck with your car nearly gone" },
  untouched: { name: "Hardly a scratch", how: "a win with most of your health left" },
};

export const FIGHT = {
  /** Wrecks this close together count as a row. */
  rowTicks: 8 * TICK_RATE,
  longShotM: 40,
  closeCallHealth: 0.25,
  untouchedHealth: 0.75,
  /** How long the screen shows where a hit came from, and what the driver just did. */
  hurtTicks: 66,
  calloutTicks: 130,
  /** How long the car the driver last hit stays the target once nothing is locked, and how long its last damage shows. */
  targetTicks: 3 * TICK_RATE,
  damageTicks: TICK_RATE,
  /** How long the screen names the car that just hit the player; hits by the same car inside it add up. */
  hitByTicks: 2 * TICK_RATE,
} as const;

/** A hit on the player's car. The mark follows the attacker while it shows. */
export interface Hurt { fromId: string; tick: number }

export interface FightLog {
  shots: number;
  shotsHit: number;
  damage: number;
  wrecks: number;
  medals: readonly Medal[];
  hurts: readonly Hurt[];
  callout: { text: string; medal: boolean; tick: number } | null;
  /** The player's last hit on each car: how a wreck is judged. */
  lastHit: Readonly<Record<string, { weapon: WeaponKind; metres: number }>>;
  wreckTicks: readonly number[];
  /** The weapon of the last hit on the player from each source, the player's own mine included. */
  lastHurtBy: Readonly<Record<string, WeaponKind>>;
  /** The car and weapon that wrecked the player; null until a wreck, and when nothing is to blame. */
  wreckedBy: { id: string; weapon: WeaponKind } | null;
  /** The car the player hit last, when, and for how much: the target when nothing is locked. */
  lastTarget?: { id: string; tick: number; damage: number };
  /** The last car that hit the player, with its weapon and the damage of its burst: hits by the same car within FIGHT.hitByTicks add up. */
  hitBy?: { fromId: string; weapon: WeaponKind; damage: number; tick: number };
}

export const NO_FIGHT: FightLog = { shots: 0, shotsHit: 0, damage: 0, wrecks: 0, medals: [], hurts: [], callout: null, lastHit: {}, wreckTicks: [], lastHurtBy: {}, wreckedBy: null };

const CAR_NAMES: Record<VehicleKind, string> = { switchback: "Switchback", rivet: "Rivet", voltage: "Voltage" };

/** How a car is painted: its own kind's colour, the rival purple, or either of those darkened for a twin. */
export type CarShade = "plain" | "rival" | "dark" | "dark-rival";

/**
 * The name and paint shade of every car in a match, alive or wrecked, so a name never changes mid-match and no two cars share one.
 * The Rammer and the Minelayer keep their own names and looks (in rival purple when they drive the player's kind, as ever). A gunner is named by its kind, "Rival " in front when it drives the
 * player's kind. Going through the gunners by id, one whose name an earlier gunner has takes "Dark " in front and a darker shade
 * (a third of the same name also gets its place number, so the names stay different).
 */
export function fleetLooks(
  fleet: readonly { id: string; kind: VehicleKind; bot?: boolean; role?: "rammer" | "minelayer" }[],
): Record<string, { name: string; shade: CarShade }> {
  const mine = fleet.find((entry) => !entry.bot)?.kind;
  const looks: Record<string, { name: string; shade: CarShade }> = {};
  const gunners: { id: string; name: string; rival: boolean }[] = [];
  for (const entry of fleet) {
    if (!entry.bot) looks[entry.id] = { name: CAR_NAMES[entry.kind], shade: "plain" };
    else if (entry.role) looks[entry.id] = { name: entry.role === "rammer" ? "The Rammer" : "The Minelayer", shade: entry.kind === mine ? "rival" : "plain" };
    else {
      const rival = entry.kind === mine;
      gunners.push({ id: entry.id, name: `${rival ? "Rival " : ""}${CAR_NAMES[entry.kind]}`, rival });
    }
  }
  gunners.sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
  const seen = new Map<string, number>();
  for (const gunner of gunners) {
    const before = seen.get(gunner.name) ?? 0;
    seen.set(gunner.name, before + 1);
    if (before === 0) looks[gunner.id] = { name: gunner.name, shade: gunner.rival ? "rival" : "plain" };
    else looks[gunner.id] = { name: `Dark ${gunner.name}${before > 1 ? ` ${before + 1}` : ""}`, shade: gunner.rival ? "dark-rival" : "dark" };
  }
  return looks;
}

/** The match's cars as fleetLooks reads them: the snapshot's `playerId` is the id. */
function looksAmong(among: readonly { playerId: string; kind: VehicleKind; bot: boolean; role?: "rammer" | "minelayer" }[]): Record<string, { name: string; shade: CarShade }> {
  return fleetLooks(among.map((car) => ({ id: car.playerId, kind: car.kind, bot: car.bot, ...(car.role ? { role: car.role } : {}) })));
}

/**
 * What the screen calls a car: "The Rammer" or "The Minelayer" for those roles, else the name of its kind. Given the match's cars
 * (`among`, the snapshot's vehicles) it is the name fleetLooks gives that car, so no other car in the match shares it.
 */
export function carName(
  car: { kind: VehicleKind; role?: "rammer" | "minelayer"; playerId?: string },
  among?: readonly { playerId: string; kind: VehicleKind; bot: boolean; role?: "rammer" | "minelayer" }[],
): string {
  const own = among && car.playerId !== undefined ? looksAmong(among)[car.playerId]?.name : undefined;
  if (own !== undefined) return own;
  if (car.role === "rammer") return "The Rammer";
  return car.role === "minelayer" ? "The Minelayer" : CAR_NAMES[car.kind];
}

function medalFor(log: FightLog, targetId: string, tick: number, health: number): Medal | null {
  const row = log.wreckTicks.filter((at) => tick - at <= FIGHT.rowTicks).length;
  if (row >= 2) return "triple";
  if (row === 1) return "double";
  const hit = log.lastHit[targetId];
  if (hit?.weapon === "mine") return "trap";
  if (hit && hit.metres >= FIGHT.longShotM) return "long";
  return health < FIGHT.closeCallHealth ? "close" : null;
}

/** The next log after a frame. A `spawned` event for the player is a fresh match, so the log starts again. */
export function followFight(previous: FightLog, events: readonly SimEvent[], snapshot: CombatSnapshot, playerId: string): FightLog {
  const player = snapshot.vehicles.find((car) => car.playerId === playerId);
  if (!player || events.length === 0) return previous;
  let log = previous;
  for (const event of events) {
    if (event.kind === "hit" && event.targetId === playerId) log = { ...log, lastHurtBy: { ...log.lastHurtBy, [event.playerId]: event.weapon } };
    if (event.kind === "spawned" && event.playerId === playerId) log = NO_FIGHT;
    else if (event.kind === "shot" && event.playerId === playerId) log = { ...log, shots: log.shots + 1 };
    else if (event.kind === "hit" && event.targetId === playerId && event.playerId !== playerId) {
      const others = log.hurts.filter((hurt) => hurt.fromId !== event.playerId && event.tick - hurt.tick < FIGHT.hurtTicks);
      const before = log.hitBy;
      const burst = before && before.fromId === event.playerId && event.tick - before.tick >= 0 && event.tick - before.tick < FIGHT.hitByTicks;
      const hitBy = { fromId: event.playerId, weapon: event.weapon, damage: (burst ? before.damage : 0) + event.damage, tick: event.tick };
      log = { ...log, hurts: [...others, { fromId: event.playerId, tick: event.tick }], hitBy };
    } else if (event.kind === "hit" && event.playerId === playerId && event.targetId !== playerId) {
      const metres = Math.hypot(event.x - player.x, event.z - player.z);
      log = {
        ...log,
        shotsHit: log.shotsHit + (event.weapon === "gun" ? 1 : 0),
        damage: log.damage + event.damage,
        lastHit: { ...log.lastHit, [event.targetId]: { weapon: event.weapon, metres } },
        lastTarget: { id: event.targetId, tick: event.tick, damage: event.damage },
      };
    } else if (event.kind === "wrecked" && event.playerId === playerId) {
      const weapon = event.byId === null ? undefined : log.lastHurtBy[event.byId];
      log = { ...log, wreckedBy: event.byId !== null && weapon ? { id: event.byId, weapon } : null };
    } else if (event.kind === "wrecked" && event.byId === playerId && event.playerId !== playerId) {
      const medal = medalFor(log, event.playerId, event.tick, player.health / player.maxHealth);
      const wrecked = snapshot.vehicles.find((car) => car.playerId === event.playerId);
      const name = wrecked?.role === "rammer" ? "Rammer" : wrecked?.role === "minelayer" ? "Minelayer" : wrecked ? carName(wrecked, snapshot.vehicles) : "Car";
      log = {
        ...log,
        wrecks: log.wrecks + 1,
        wreckTicks: [...log.wreckTicks, event.tick].slice(-2),
        medals: medal ? [...log.medals, medal] : log.medals,
        callout: { text: medal ? MEDALS[medal].name : `${name} wrecked`, medal: medal !== null, tick: event.tick },
      };
    } else if (event.kind === "match-ended" && event.status === "won" && player.health / player.maxHealth >= FIGHT.untouchedHealth) {
      log = { ...log, medals: [...log.medals, "untouched"] };
    }
  }
  return log;
}

/** Who wrecked the player's car, with what, and how much health that car had left. Null when the car was not wrecked by anyone. */
export function wreckLine(log: FightLog, snapshot: CombatSnapshot, playerId: string): string | null {
  const by = log.wreckedBy;
  if (!by) return null;
  if (by.id === playerId) return by.weapon === "mine" ? "Your own mine wrecked you." : "You wrecked your own car.";
  const car = snapshot.vehicles.find((other) => other.playerId === by.id);
  const name = car ? carName(car, snapshot.vehicles) : "Another car";
  const what: Record<WeaponKind, string> = {
    gun: `${name}'s guns wrecked you.`,
    missile: `${name}'s missile wrecked you.`,
    special: `${name}'s shockwave wrecked you.`,
    mine: `You drove onto ${name}'s mine.`,
    ram: `${name} rammed you.`,
  };
  const left = car?.alive && car.maxHealth > 0 ? ` ${name} had ${Math.round((100 * car.health) / car.maxHealth)}% left.` : "";
  return `${what[by.weapon]}${left}`;
}

/**
 * Who hit the player's car last, with what and for how much ("Rivet's guns −12"), for FIGHT.hitByTicks after the hit.
 * Null with no hit, once it is old (or from an earlier match), when the car it names is gone, and with no player car or a wrecked one.
 */
export function hitByLine(log: FightLog, snapshot: CombatSnapshot, playerId: string): string | null {
  const by = log.hitBy;
  if (!by) return null;
  const me = snapshot.vehicles.find((car) => car.playerId === playerId);
  if (!me?.alive) return null;
  const age = snapshot.tick - by.tick;
  if (age < 0 || age >= FIGHT.hitByTicks) return null;
  const car = snapshot.vehicles.find((other) => other.playerId === by.fromId);
  if (!car) return null;
  const name = carName(car, snapshot.vehicles);
  const damage = Math.round(by.damage);
  const what: Record<WeaponKind, string> = {
    gun: `${name}'s guns`,
    missile: `${name}'s missile`,
    special: `${name}'s shockwave`,
    mine: `${name}'s mine`,
    ram: `${name} rammed you`,
  };
  return `${what[by.weapon]} −${damage}`;
}

/**
 * The car the HUD shows as the target: the living car the player's missile would home on, else the living car the player hit
 * in the last FIGHT.targetTicks. Its health is whole and never below 0; `damage` is the last hit's, for FIGHT.damageTicks only.
 * Null with no player car or a wrecked one, and with no target.
 */
export function targetLine(log: FightLog, snapshot: CombatSnapshot, playerId: string): { id: string; name: string; health: number; maxHealth: number; damage: number | null } | null {
  const me = snapshot.vehicles.find((car) => car.playerId === playerId);
  if (!me?.alive) return null;
  // A hit from the future belongs to an earlier match (a World Drive square hands over with the old log and tick 0): it is never fresh.
  const last = log.lastTarget;
  const age = last ? snapshot.tick - last.tick : -1;
  const id = me.lockId ?? (last && age >= 0 && age < FIGHT.targetTicks ? last.id : null);
  const car = id === null ? undefined : snapshot.vehicles.find((other) => other.playerId === id);
  if (!car?.alive || car.playerId === playerId) return null;
  const fresh = last?.id === car.playerId && age >= 0 && age < FIGHT.damageTicks;
  return { id: car.playerId, name: carName(car, snapshot.vehicles), health: Math.max(0, Math.ceil(car.health)), maxHealth: car.maxHealth, damage: fresh ? Math.round(last.damage) : null };
}

/** The call on the screen now. It plays out in full, also when the wreck that earned it ended the match. */
export function currentCall(log: FightLog, tick: number): FightLog["callout"] {
  return log.callout && tick - log.callout.tick < FIGHT.calloutTicks ? log.callout : null;
}

/** Shots that hit, as a whole percentage; null before the first shot. */
export function accuracy(log: FightLog): number | null {
  return log.shots === 0 ? null : Math.min(100, Math.round((log.shotsHit / log.shots) * 100));
}

/** Degrees clockwise from straight ahead of the car to each attacker that has just hit it, and how fresh the hit is (1 to 0). */
export function hurtMarks(log: FightLog, snapshot: CombatSnapshot, playerId: string): { id: string; angle: number; fresh: number }[] {
  const me = snapshot.vehicles.find((car) => car.playerId === playerId);
  if (!me?.alive) return [];
  return log.hurts.flatMap((hurt) => {
    const from = snapshot.vehicles.find((car) => car.playerId === hurt.fromId);
    const fresh = 1 - (snapshot.tick - hurt.tick) / FIGHT.hurtTicks;
    if (!from || fresh <= 0 || fresh > 1) return [];
    const dx = from.x - me.x;
    const dz = from.z - me.z;
    const ahead = dx * Math.sin(me.heading) + dz * Math.cos(me.heading);
    const right = dz * Math.sin(me.heading) - dx * Math.cos(me.heading);
    return [{ id: hurt.fromId, angle: Math.round((Math.atan2(right, ahead) * 180) / Math.PI), fresh }];
  });
}
