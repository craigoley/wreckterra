import { readFileSync } from "node:fs";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import cityFile from "../../public/maps/midtown/city.json";
import { FIGHT, followFight, hitByLine, NO_FIGHT, type FightLog } from "../../src/game/fight";
import { DriveHud, Hud } from "../../src/game/Hud";
import { parseCity } from "../../src/maps/midtown";
import { createCityMatch, PLAYER_ID } from "../../src/sim/combat";
import { CONTRACT_VERSION, type CombatSnapshot, type CombatVehicleState, type SimEvent, type WeaponKind } from "../../src/sim/contracts";

afterEach(cleanup);

const city = parseCity(cityFile);
const v = CONTRACT_VERSION;
const opening = structuredClone(createCityMatch(city, { seed: 3 }).snapshot()) as CombatSnapshot;

type Override = Partial<Pick<CombatVehicleState, "health" | "alive" | "role" | "kind" | "lockId">>;

/** A still player at 0,0 with only the bots given by id. */
function scene(tick: number, bots: Record<string, Override>, player: Override = {}): CombatSnapshot {
  const snapshot = structuredClone(opening);
  const me = snapshot.vehicles.find((car) => car.playerId === PLAYER_ID)!;
  const template = snapshot.vehicles.find((car) => car.bot && car.role === undefined) ?? snapshot.vehicles.find((car) => car.bot)!;
  const { role: _role, ...gunner } = template;
  const vehicles: CombatVehicleState[] = [
    { ...me, x: 0, z: 0, heading: 0, alive: true, ...player },
    ...Object.entries(bots).map(([id, bot]) => {
      const { role, ...rest } = bot;
      return { ...gunner, playerId: id, bot: true, alive: true, x: 0, z: 30, heading: 0, lockId: null, maxHealth: 100, health: 38, kind: "rivet" as const, ...rest, ...(role ? { role } : {}) } as CombatVehicleState;
    }),
  ];
  return { ...snapshot, tick, vehicles };
}

const hit = (tick: number, targetId: string, damage: number, playerId: string, weapon: WeaponKind = "gun"): SimEvent => ({ v, tick, kind: "hit", playerId, targetId, weapon, damage, x: 0, z: 30 });
const follow = (events: SimEvent[], snapshot: CombatSnapshot, log: FightLog = NO_FIGHT) => followFight(log, events, snapshot, PLAYER_ID);
const bots = { "bot-1": {}, "bot-2": {} };

it("WRECK-T67: the fight log keeps the last car that hit the player, adding up its hits for two seconds", () => {
  const first = follow([hit(100, PLAYER_ID, 6, "bot-1")], scene(100, bots));
  expect(first.hitBy).toEqual({ fromId: "bot-1", weapon: "gun", damage: 6, tick: 100 });

  // The same car again a few ticks later adds up.
  const second = follow([hit(104, PLAYER_ID, 6, "bot-1")], scene(104, bots), first);
  expect(second.hitBy).toEqual({ fromId: "bot-1", weapon: "gun", damage: 12, tick: 104 });

  // Another car replaces it.
  const other = follow([hit(106, PLAYER_ID, 24, "bot-2", "missile")], scene(106, bots), second);
  expect(other.hitBy).toEqual({ fromId: "bot-2", weapon: "missile", damage: 24, tick: 106 });

  // The same car after FIGHT.hitByTicks starts a new total.
  const later = follow([hit(104 + FIGHT.hitByTicks, PLAYER_ID, 5, "bot-1")], scene(104 + FIGHT.hitByTicks, bots), second);
  expect(later.hitBy).toEqual({ fromId: "bot-1", weapon: "gun", damage: 5, tick: 104 + FIGHT.hitByTicks });

  // A hit from a later tick than this one (an earlier match) never adds up.
  const old = follow([hit(500, PLAYER_ID, 6, "bot-1")], scene(500, bots));
  expect(follow([hit(3, PLAYER_ID, 6, "bot-1")], scene(3, bots), old).hitBy?.damage).toBe(6);

  // The player's own hits and own mine leave it alone.
  expect(follow([hit(107, "bot-1", 12, PLAYER_ID)], scene(107, bots), second).hitBy).toEqual(second.hitBy);
  expect(follow([hit(107, PLAYER_ID, 30, PLAYER_ID, "mine")], scene(107, bots), second).hitBy).toEqual(second.hitBy);
  expect(follow([hit(107, PLAYER_ID, 30, PLAYER_ID, "mine")], scene(107, bots)).hitBy).toBeUndefined();

  // The marks and the last hurt weapon are updated as before.
  expect(second.hurts).toEqual([{ fromId: "bot-1", tick: 104 }]);
  expect(second.lastHurtBy).toEqual({ "bot-1": "gun" });

  // A new match forgets it.
  expect(follow([{ v, tick: 0, kind: "spawned", playerId: PLAYER_ID }], scene(0, bots), second).hitBy).toBeUndefined();
});

it("WRECK-T67: the hit-by line names the attacking car with its weapon plus damage then clears after two seconds", () => {
  const line = (log: FightLog, snapshot: CombatSnapshot) => hitByLine(log, snapshot, PLAYER_ID);
  const gun = follow([hit(100, PLAYER_ID, 6, "bot-1"), hit(102, PLAYER_ID, 6.2, "bot-1")], scene(102, bots));
  expect(line(gun, scene(103, bots))).toBe("Rivet's guns −12");
  expect(line(gun, scene(102 + FIGHT.hitByTicks - 1, bots))).toBe("Rivet's guns −12");
  expect(line(gun, scene(102 + FIGHT.hitByTicks, bots))).toBeNull();

  const ram = follow([hit(100, PLAYER_ID, 22, "bot-1", "ram")], scene(100, { "bot-1": { role: "rammer" } }));
  expect(line(ram, scene(101, { "bot-1": { role: "rammer" } }))).toBe("The Rammer rammed you −22");

  const mine = follow([hit(100, PLAYER_ID, 30, "bot-1", "mine")], scene(100, { "bot-1": { role: "minelayer" } }));
  expect(line(mine, scene(101, { "bot-1": { role: "minelayer" } }))).toBe("The Minelayer's mine −30");

  const missile = follow([hit(100, PLAYER_ID, 24, "bot-1", "missile")], scene(100, { "bot-1": { kind: "voltage" } }));
  expect(line(missile, scene(101, { "bot-1": { kind: "voltage" } }))).toBe("Voltage's missile −24");
  const special = follow([hit(100, PLAYER_ID, 18, "bot-1", "special")], scene(100, bots));
  expect(line(special, scene(101, bots))).toBe("Rivet's shockwave −18");

  // Nothing to show: no hit, a wrecked or missing player, a car no longer in the snapshot, or a hit from a later tick.
  expect(line(NO_FIGHT, scene(101, bots))).toBeNull();
  expect(line(gun, scene(103, bots, { alive: false }))).toBeNull();
  expect(line(gun, { ...scene(103, bots), vehicles: [] })).toBeNull();
  expect(line(gun, scene(103, { "bot-2": {} }))).toBeNull();
  expect(line(gun, scene(50, bots))).toBeNull();
});

it("WRECK-T67: the match HUD and World Drive say who just hit the player", () => {
  const log = follow([hit(100, PLAYER_ID, 18, "bot-1")], scene(100, bots));
  const huds = [
    (snapshot: CombatSnapshot) => <Hud snapshot={snapshot} fight={log} onRestart={vi.fn()} muted onToggleSound={vi.fn()} />,
    (snapshot: CombatSnapshot) => <DriveHud snapshot={snapshot} fight={log} />,
  ];
  // The shipped stylesheet is applied, so the line's real cascade can be read.
  const sheet = document.createElement("style");
  sheet.textContent = readFileSync("src/styles.css", "utf8");
  document.head.append(sheet);
  for (const draw of huds) {
    const view = render(draw(scene(101, bots)));
    const line = screen.getByLabelText("Hit by");
    expect(line.textContent).toBe("Rivet's guns −18");
    expect(line.getAttribute("aria-live")).toBeNull();

    // It hangs under the car panel out of flow: an in-flow row would grow the HUD grid's auto rows and move the radar down.
    const style = getComputedStyle(line);
    expect(style.position).toBe("absolute");
    expect(style.top).toBe("100%");
    expect(getComputedStyle(line.parentElement!).position).toBe("relative");
    expect(line.parentElement!.classList.contains("hud-car")).toBe(true);

    view.rerender(draw(scene(100 + FIGHT.hitByTicks, bots)));
    expect(screen.queryByLabelText("Hit by")).toBeNull();
    cleanup();
  }
  sheet.remove();

  // With no hit at all, neither shows it.
  render(<Hud snapshot={scene(101, bots)} onRestart={vi.fn()} muted onToggleSound={vi.fn()} />);
  expect(screen.queryByLabelText("Hit by")).toBeNull();
  cleanup();
  render(<DriveHud snapshot={scene(101, bots)} />);
  expect(screen.queryByLabelText("Hit by")).toBeNull();
});
