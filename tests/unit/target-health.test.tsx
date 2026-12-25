import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import cityFile from "../../public/maps/midtown/city.json";
import { FIGHT, followFight, NO_FIGHT, targetLine, type FightLog } from "../../src/game/fight";
import { DriveHud, Hud } from "../../src/game/Hud";
import { parseCity } from "../../src/maps/midtown";
import { createCityMatch, PLAYER_ID } from "../../src/sim/combat";
import { CONTRACT_VERSION, type CombatSnapshot, type CombatVehicleState, type SimEvent } from "../../src/sim/contracts";

afterEach(cleanup);

const city = parseCity(cityFile);
const v = CONTRACT_VERSION;
const opening = structuredClone(createCityMatch(city, { seed: 3 }).snapshot()) as CombatSnapshot;

type Override = Partial<Pick<CombatVehicleState, "health" | "alive" | "role" | "kind" | "lockId">>;

/** A still player at 0,0 with only the bots given by id, each at 38 of 100 health unless the override says otherwise. */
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

const hit = (tick: number, targetId: string, damage = 12, playerId = PLAYER_ID): SimEvent => ({ v, tick, kind: "hit", playerId, targetId, weapon: "gun", damage, x: 0, z: 30 });
const follow = (events: SimEvent[], snapshot: CombatSnapshot, log: FightLog = NO_FIGHT) => followFight(log, events, snapshot, PLAYER_ID);

it("WRECK-T65: the target is the locked car, else the car last hit", () => {
  const bots = { "bot-1": {}, "bot-2": {} };
  const log = follow([hit(100, "bot-1")], scene(100, bots));
  expect(log.lastTarget).toEqual({ id: "bot-1", tick: 100, damage: 12 });

  // The lock wins over the last hit.
  expect(targetLine(log, scene(101, bots, { lockId: "bot-2" }), PLAYER_ID)?.id).toBe("bot-2");
  // With no lock, the car last hit is the target until FIGHT.targetTicks pass.
  expect(targetLine(log, scene(101, bots), PLAYER_ID)?.id).toBe("bot-1");
  expect(targetLine(log, scene(100 + FIGHT.targetTicks - 1, bots), PLAYER_ID)?.id).toBe("bot-1");
  expect(targetLine(log, scene(100 + FIGHT.targetTicks, bots), PLAYER_ID)).toBeNull();
  // Nothing hit, nothing locked.
  expect(targetLine(NO_FIGHT, scene(101, bots), PLAYER_ID)).toBeNull();
  // A wrecked target, or a wrecked or missing player, gives none.
  expect(targetLine(log, scene(101, { "bot-1": { alive: false }, "bot-2": {} }), PLAYER_ID)).toBeNull();
  expect(targetLine(log, scene(101, { "bot-1": {}, "bot-2": { alive: false } }, { lockId: "bot-2" }), PLAYER_ID)).toBeNull();
  expect(targetLine(log, scene(101, bots, { alive: false }), PLAYER_ID)).toBeNull();
  expect(targetLine(log, { ...scene(101, bots), vehicles: [] }, PLAYER_ID)).toBeNull();
  // A bot hitting another bot, or the player, sets no target.
  expect(follow([hit(100, "bot-1", 12, "bot-2")], scene(100, bots)).lastTarget).toBeUndefined();
  expect(follow([hit(100, PLAYER_ID, 12, "bot-2")], scene(100, bots)).lastTarget).toBeUndefined();
  // A new match forgets the target.
  expect(follow([{ v, tick: 0, kind: "spawned", playerId: PLAYER_ID }], scene(0, bots), log).lastTarget).toBeUndefined();
  // A World Drive handoff shows the next square's tick-0 snapshot with the old log: a hit from a later tick than the
  // snapshot is another match's, so a car with the reused id is not the target, whatever the age or the hit's distance.
  const old = follow([hit(500, "bot-1")], scene(500, bots));
  for (const tick of [0, 1, 250, 499]) expect(targetLine(old, scene(tick, bots), PLAYER_ID)).toBeNull();
  // Its lock still names the car.
  expect(targetLine(old, scene(0, bots, { lockId: "bot-2" }), PLAYER_ID)?.id).toBe("bot-2");
});

it("WRECK-T65: the target line gives the hit's damage for a second and the health left", () => {
  const bots = { "bot-1": { health: 37.2 }, "bot-2": { role: "rammer" as const, health: 0.2 } };
  const log = follow([hit(100, "bot-1", 12.4)], scene(100, bots));
  expect(targetLine(log, scene(101, bots), PLAYER_ID)).toEqual({ id: "bot-1", name: "Rivet", health: 38, maxHealth: 100, damage: 12 });
  expect(targetLine(log, scene(100 + FIGHT.damageTicks - 1, bots), PLAYER_ID)?.damage).toBe(12);
  expect(targetLine(log, scene(100 + FIGHT.damageTicks, bots), PLAYER_ID)).toMatchObject({ health: 38, damage: null });
  // The damage belongs to the car that took it: a locked car that was not hit shows none.
  expect(targetLine(log, scene(101, bots, { lockId: "bot-2" }), PLAYER_ID)).toMatchObject({ id: "bot-2", name: "The Rammer", health: 1, damage: null });
  // Health is never below 0.
  expect(targetLine(log, scene(101, { "bot-1": { health: -3 } }), PLAYER_ID)?.health).toBe(0);
  // A hit from an earlier match (a later tick than the snapshot) is never fresh damage on a locked car with the reused id.
  const old = follow([hit(500, "bot-1", 12)], scene(500, bots));
  expect(targetLine(old, scene(0, bots, { lockId: "bot-1" }), PLAYER_ID)).toMatchObject({ id: "bot-1", damage: null });
  expect(targetLine(old, scene(499, bots, { lockId: "bot-1" }), PLAYER_ID)).toMatchObject({ id: "bot-1", damage: null });
});

it("WRECK-T65: the match HUD and World Drive show the target's name, health bar and last damage", () => {
  const bots = { "bot-1": {} };
  const log = follow([hit(100, "bot-1")], scene(100, bots));
  const huds = [
    (snapshot: CombatSnapshot) => <Hud snapshot={snapshot} fight={log} onRestart={vi.fn()} muted onToggleSound={vi.fn()} />,
    (snapshot: CombatSnapshot) => <DriveHud snapshot={snapshot} fight={log} />,
  ];
  for (const draw of huds) {
    const view = render(draw(scene(101, bots)));
    const panel = screen.getByLabelText("Target");
    expect(within(panel).getByText("Rivet")).toBeTruthy();
    const meter = within(panel).getByRole("meter");
    expect(meter.getAttribute("aria-valuenow")).toBe("38");
    expect(meter.getAttribute("aria-valuemax")).toBe("100");
    expect(panel.textContent).toContain("38 / 100");
    expect(panel.textContent).toContain("−12");

    // A second on, the damage is gone and the health stays.
    view.rerender(draw(scene(100 + FIGHT.damageTicks, bots)));
    expect(screen.getByLabelText("Target").textContent).toContain("38 / 100");
    expect(screen.getByLabelText("Target").textContent).not.toContain("−12");

    // With no target, no panel.
    view.rerender(draw(scene(100 + FIGHT.targetTicks, bots)));
    expect(screen.queryByLabelText("Target")).toBeNull();
    cleanup();
  }

  // The name is not the player's "Health" label, which the narrow-phone rule hides.
  render(huds[1]!(scene(101, bots)));
  expect(within(screen.getByLabelText("Target")).getByText("Rivet").classList.contains("hud-label")).toBe(false);
  cleanup();

  // The bar is red from the car's real health ratio, not the rounded-up number, and a hurt player's red does not reach it.
  const redOf = (snapshot: CombatSnapshot) => {
    render(huds[1]!(snapshot));
    const fill = within(screen.getByLabelText("Target")).getByRole("meter").querySelector<HTMLElement>(".meter-fill")!;
    const colour = fill.style.background;
    cleanup();
    return colour;
  };
  const healthy = redOf(scene(101, { "bot-1": { health: 38 } }));
  const red = redOf(scene(101, { "bot-1": { health: 29.5 } }));
  expect(red).not.toBe(healthy);
  expect(redOf(scene(101, { "bot-1": { health: 30 } }))).toBe(healthy);
  expect(redOf(scene(101, { "bot-1": { health: 38 } }, { health: 5 }))).toBe(healthy);
  expect(redOf(scene(101, { "bot-1": { health: 20 } }, { health: 80 }))).toBe(red);
});
