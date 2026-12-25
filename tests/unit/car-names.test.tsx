import { expect, it } from "vitest";
import cityFile from "../../public/maps/midtown/city.json";
import { fleetPaint } from "../../src/game/CityScene";
import { carName, fleetLooks, followFight, hitByLine, NO_FIGHT, targetLine, wreckLine } from "../../src/game/fight";
import { lockedOnPlayer } from "../../src/game/incoming";
import { parseCity } from "../../src/maps/midtown";
import { createCityMatch, PLAYER_ID } from "../../src/sim/combat";
import { CONTRACT_VERSION, type CombatSnapshot, type SimEvent, type VehicleKind } from "../../src/sim/contracts";

const city = parseCity(cityFile);
const v = CONTRACT_VERSION;
const colors = { switchback: "#e88b43", rivet: "#9dad88", voltage: "#b2cfde" };
const PLAIN_NAME = { switchback: "Switchback", rivet: "Rivet", voltage: "Voltage" } as const;

const me = (kind: VehicleKind) => ({ id: PLAYER_ID, kind, bot: false });
const gunner = (n: number, kind: VehicleKind) => ({ id: `bot-${n}`, kind, bot: true });

it("WRECK-T68: no two cars in a match share a name, and a bot driving the player's car is called Rival", () => {
  const names = (fleet: Parameters<typeof fleetLooks>[0]) => fleetLooks(fleet);
  const crowd = names([
    me("switchback"),
    gunner(1, "rivet"),
    gunner(2, "rivet"),
    { id: "bot-3", kind: "rivet", bot: true, role: "minelayer" },
    { id: "bot-4", kind: "rivet", bot: true, role: "rammer" },
  ]);
  expect(["bot-1", "bot-2", "bot-3", "bot-4"].map((id) => crowd[id]?.name)).toEqual(["Rivet", "Dark Rivet", "The Minelayer", "The Rammer"]);
  expect(crowd[PLAYER_ID]).toEqual({ name: "Switchback", shade: "plain" });

  const rivals = names([me("switchback"), gunner(1, "switchback"), gunner(2, "switchback")]);
  expect([rivals["bot-1"]?.name, rivals["bot-2"]?.name]).toEqual(["Rival Switchback", "Dark Rival Switchback"]);

  const mixed = names([me("switchback"), gunner(1, "rivet"), gunner(2, "voltage")]);
  expect([mixed["bot-1"]?.name, mixed["bot-2"]?.name]).toEqual(["Rivet", "Voltage"]);

  // The lower id keeps the name whatever order the fleet lists them in, and bot-10 comes after bot-9.
  const shuffled = names([gunner(10, "rivet"), me("voltage"), gunner(9, "rivet")]);
  expect([shuffled["bot-9"]?.name, shuffled["bot-10"]?.name]).toEqual(["Rivet", "Dark Rivet"]);

  // A third of one name still gets a name of its own.
  const three = names([me("voltage"), gunner(1, "rivet"), gunner(2, "rivet"), gunner(3, "rivet")]);
  expect(new Set(["bot-1", "bot-2", "bot-3"].map((id) => three[id]?.name)).size).toBe(3);

  for (const playerVehicle of ["switchback", "rivet", "voltage"] as const) {
    for (const seed of [1, 7, 23]) {
      const vehicles = createCityMatch(city, { seed, playerVehicle }).snapshot().vehicles;
      const looks = fleetLooks(vehicles.map((car) => ({ id: car.playerId, kind: car.kind, bot: car.bot, ...(car.role ? { role: car.role } : {}) })));
      const botNames = vehicles.filter((car) => car.bot).map((car) => looks[car.playerId]!.name);
      expect(new Set(botNames).size).toBe(botNames.length);
      expect(botNames).not.toContain(PLAIN_NAME[playerVehicle]);
      // The snapshot's own cars are named the same way through carName.
      for (const car of vehicles) expect(carName(car, vehicles)).toBe(looks[car.playerId]!.name);
    }
  }
});

it("WRECK-T68: a second gunner of the same car wears a darker paint than the first", () => {
  const rivets = fleetPaint([me("switchback"), gunner(1, "rivet"), gunner(2, "rivet")], colors);
  const channels = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
  expect(rivets["bot-1"]).toBe(colors.rivet);
  expect(rivets["bot-2"]).not.toBe(rivets["bot-1"]);
  channels(rivets["bot-2"]!).forEach((channel, i) => expect(channel).toBeLessThan(channels(rivets["bot-1"]!)[i]!));

  const rivals = fleetPaint([me("switchback"), gunner(1, "switchback"), gunner(2, "switchback")], colors);
  expect(rivals["bot-1"]).toBe("#8a5cc4");
  expect(rivals["bot-2"]).not.toBe("#8a5cc4");
  channels(rivals["bot-2"]!).forEach((channel, i) => expect(channel).toBeLessThan(channels("#8a5cc4")[i]!));

  for (const playerVehicle of ["switchback", "rivet", "voltage"] as const) {
    for (const seed of [1, 7, 23]) {
      const vehicles = createCityMatch(city, { seed, playerVehicle }).snapshot().vehicles;
      const fleet = vehicles.map((car) => ({ id: car.playerId, kind: car.kind, bot: car.bot, ...(car.role ? { role: car.role } : {}) }));
      const paints = fleetPaint(fleet, colors);
      const gunners = fleet.filter((entry) => entry.bot && entry.role === undefined);
      expect(new Set(gunners.map((entry) => paints[entry.id])).size).toBe(gunners.length);
      expect(fleet.filter((entry) => entry.bot && paints[entry.id] === paints[PLAYER_ID])).toEqual([]);
    }
  }
});

/** The city snapshot with the player at the origin in a switchback, bot-1 and bot-2 both Rivet gunners, bot-2 locked on the player. */
function twins(): CombatSnapshot {
  const snapshot = structuredClone(createCityMatch(city, { seed: 3, playerVehicle: "switchback" }).snapshot()) as CombatSnapshot;
  const vehicles = snapshot.vehicles.map((car) => {
    if (car.playerId === PLAYER_ID) return { ...car, x: 0, z: 0, heading: 0, maxHealth: 100, health: 80, alive: true, lockId: "bot-2" };
    if (car.playerId !== "bot-1" && car.playerId !== "bot-2") return { ...car, x: 500, z: 500, lockId: null };
    const { role: _role, ...plain } = car;
    const z = car.playerId === "bot-1" ? 20 : 10;
    return { ...plain, kind: "rivet" as const, x: 0, z, maxHealth: 100, health: 60, alive: true, missiles: 2, lockId: car.playerId === "bot-2" ? PLAYER_ID : null };
  });
  return { ...snapshot, tick: 10, vehicles };
}

it("WRECK-T68: every hit lock target and wreck message names the twin gunner Dark Rivet", () => {
  const snapshot = twins();
  const gun = (from: string): SimEvent => ({ v, tick: 5, kind: "hit", playerId: from, targetId: PLAYER_ID, weapon: "gun", damage: 12, x: 0, z: 0 });
  const missile = (from: string): SimEvent => ({ v, tick: 5, kind: "hit", playerId: from, targetId: PLAYER_ID, weapon: "missile", damage: 12, x: 0, z: 0 });
  const playerWrecked = (by: string): SimEvent => ({ v, tick: 6, kind: "wrecked", playerId: PLAYER_ID, byId: by, x: 0, z: 0 });
  const hitBot = (id: string): SimEvent => ({ v, tick: 6, kind: "hit", playerId: PLAYER_ID, targetId: id, weapon: "gun", damage: 4, x: 0, z: 10 });
  const botWrecked = (id: string): SimEvent => ({ v, tick: 7, kind: "wrecked", playerId: id, byId: PLAYER_ID, x: 0, z: 10 });

  expect(hitByLine(followFight(NO_FIGHT, [gun("bot-2")], snapshot, PLAYER_ID), snapshot, PLAYER_ID)).toBe("Dark Rivet's guns −12");
  expect(hitByLine(followFight(NO_FIGHT, [gun("bot-1")], snapshot, PLAYER_ID), snapshot, PLAYER_ID)).toBe("Rivet's guns −12");

  const locked = lockedOnPlayer(snapshot, PLAYER_ID);
  expect(locked.map((entry) => [entry.id, entry.name])).toEqual([["bot-2", "Dark Rivet"]]);
  const bothLocked = lockedOnPlayer({ ...snapshot, vehicles: snapshot.vehicles.map((car) => (car.playerId === "bot-1" ? { ...car, lockId: PLAYER_ID } : car)) }, PLAYER_ID);
  expect(bothLocked.map((entry) => entry.name).sort()).toEqual(["Dark Rivet", "Rivet"]);

  expect(targetLine(NO_FIGHT, snapshot, PLAYER_ID)?.name).toBe("Dark Rivet");
  const aimedAtFirst = { ...snapshot, vehicles: snapshot.vehicles.map((car) => (car.playerId === PLAYER_ID ? { ...car, lockId: "bot-1" } : car)) };
  expect(targetLine(NO_FIGHT, aimedAtFirst, PLAYER_ID)?.name).toBe("Rivet");

  const lost = followFight(NO_FIGHT, [missile("bot-2"), playerWrecked("bot-2")], snapshot, PLAYER_ID);
  expect(wreckLine(lost, snapshot, PLAYER_ID)).toContain("Dark Rivet's missile wrecked you. Dark Rivet had 60% left.");
  const lostToFirst = followFight(NO_FIGHT, [missile("bot-1"), playerWrecked("bot-1")], snapshot, PLAYER_ID);
  expect(wreckLine(lostToFirst, snapshot, PLAYER_ID)).toBe("Rivet's missile wrecked you. Rivet had 60% left.");

  expect(followFight(NO_FIGHT, [hitBot("bot-2"), botWrecked("bot-2")], snapshot, PLAYER_ID).callout?.text).toBe("Dark Rivet wrecked");
  expect(followFight(NO_FIGHT, [hitBot("bot-1"), botWrecked("bot-1")], snapshot, PLAYER_ID).callout?.text).toBe("Rivet wrecked");
});
