import { expect, it } from "vitest";
import cityFile from "../../public/maps/midtown/city.json";
import { carName, followFight, NO_FIGHT, wreckLine } from "../../src/game/fight";
import { parseCity } from "../../src/maps/midtown";
import { createCityMatch, PLAYER_ID } from "../../src/sim/combat";
import { CONTRACT_VERSION, type CombatSnapshot, type SimEvent, type VehicleKind } from "../../src/sim/contracts";

const city = parseCity(cityFile);
const v = CONTRACT_VERSION;

/** The city snapshot with bot-3 as a Minelayer (or a plain gunner) of the given body at 60/100. */
function scene(kind: VehicleKind, minelayer: boolean): CombatSnapshot {
  const snapshot = structuredClone(createCityMatch(city, { seed: 3 }).snapshot()) as CombatSnapshot;
  const vehicles = snapshot.vehicles.map((car) => {
    if (car.playerId === PLAYER_ID) return { ...car, x: 0, z: 0, heading: 0, maxHealth: 100, health: 80 };
    if (car.playerId !== "bot-3") return car;
    const { role: _role, ...plain } = car;
    return { ...plain, ...(minelayer ? { role: "minelayer" as const } : {}), kind, maxHealth: 100, health: 60, alive: true };
  });
  return { ...snapshot, tick: 10, vehicles };
}

it("WRECK-T66: carName calls the Minelayer The Minelayer and a gunner of the same body by its kind", () => {
  expect(carName({ kind: "rivet", role: "minelayer" })).toBe("The Minelayer");
  expect(carName({ kind: "rivet" })).toBe("Rivet");
  expect(carName({ kind: "rivet", role: "rammer" })).toBe("The Rammer");
});

it("WRECK-T66: a wreck by the Minelayer's mine and a wreck of the Minelayer name the Minelayer", () => {
  const mineHit: SimEvent = { v, tick: 5, kind: "hit", playerId: "bot-3", targetId: PLAYER_ID, weapon: "mine", damage: 4, x: 0, z: 0 };
  const playerWrecked: SimEvent = { v, tick: 5, kind: "wrecked", playerId: PLAYER_ID, byId: "bot-3", x: 0, z: 0 };
  const hitBot: SimEvent = { v, tick: 6, kind: "hit", playerId: PLAYER_ID, targetId: "bot-3", weapon: "gun", damage: 4, x: 0, z: 10 };
  const botWrecked: SimEvent = { v, tick: 7, kind: "wrecked", playerId: "bot-3", byId: PLAYER_ID, x: 0, z: 10 };

  const layer = scene("rivet", true);
  const lost = followFight(NO_FIGHT, [mineHit, playerWrecked], layer, PLAYER_ID);
  expect(wreckLine(lost, layer, PLAYER_ID)).toBe("You drove onto The Minelayer's mine. The Minelayer had 60% left.");
  expect(followFight(NO_FIGHT, [hitBot, botWrecked], layer, PLAYER_ID).callout?.text).toBe("Minelayer wrecked");

  const gunner = scene("rivet", false);
  // WRECK-T68: bot-3 shares its body with two earlier gunners in this match, so it is the third "Dark Rivet" and carries its place number.
  const botThree = gunner.vehicles.find((car) => car.playerId === "bot-3")!;
  expect(carName(botThree, gunner.vehicles)).toBe("Dark Rivet 3");
  expect(followFight(NO_FIGHT, [hitBot, botWrecked], gunner, PLAYER_ID).callout?.text).toBe("Dark Rivet 3 wrecked");
});
