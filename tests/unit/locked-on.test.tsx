import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import cityFile from "../../public/maps/midtown/city.json";
import { NO_FIGHT, type FightLog } from "../../src/game/fight";
import { DriveHud, Hud } from "../../src/game/Hud";
import { lockedOnPlayer } from "../../src/game/incoming";
import { parseCity } from "../../src/maps/midtown";
import { createCityMatch, PLAYER_ID } from "../../src/sim/combat";
import type { CombatSnapshot, CombatVehicleState, MissileState } from "../../src/sim/contracts";

afterEach(cleanup);

const city = parseCity(cityFile);
const opening = structuredClone(createCityMatch(city, { seed: 3 }).snapshot()) as CombatSnapshot;

type Bot = Partial<Pick<CombatVehicleState, "x" | "z" | "lockId" | "missiles" | "alive" | "role" | "kind">>;

/**
 * A still player at 0,0 facing +z (its right is -x), with only the bots given by id, each a plain gunner with a
 * missile that is not locked on anyone unless the override says so.
 */
function scene(bots: Record<string, Bot>, options: { playerAlive?: boolean; missiles?: MissileState[] } = {}): CombatSnapshot {
  const snapshot = structuredClone(opening);
  const template = snapshot.vehicles.find((car) => car.bot && car.role === undefined) ?? snapshot.vehicles.find((car) => car.bot)!;
  const player = snapshot.vehicles.find((car) => car.playerId === PLAYER_ID)!;
  const vehicles: CombatVehicleState[] = [
    { ...player, x: 0, z: 0, heading: 0, alive: options.playerAlive ?? true },
    ...Object.entries(bots).map(([id, bot]) => {
      const { role: _role, ...gunner } = template;
      const { role, ...rest } = bot;
      return { ...gunner, playerId: id, bot: true, alive: true, x: 0, z: -50, heading: 0, lockId: null, missiles: 2, ...rest, ...(role ? { role } : {}) } as CombatVehicleState;
    }),
  ];
  return { ...snapshot, vehicles, missiles: options.missiles ?? [] };
}

const hud = (snapshot: CombatSnapshot) => <Hud snapshot={snapshot} onRestart={vi.fn()} muted onToggleSound={vi.fn()} />;
const rings = (container: HTMLElement) => container.querySelectorAll(".radar-locking").length;
const line = (container: HTMLElement) => container.querySelector(".lock-warning")!;

it("WRECK-T61: the finder returns only bots with missiles that are locked onto the player, nearest first", () => {
  const rivet = { kind: "rivet" as const, lockId: PLAYER_ID };
  const found = lockedOnPlayer(scene({ "bot-1": { ...rivet, z: -30 } }), PLAYER_ID);
  expect(found).toEqual([{ id: "bot-1", name: "Rivet", angle: 180, metres: 30 }]);

  const snapshot = scene({
    far: { ...rivet, z: 80, kind: "voltage" },
    near: { ...rivet, z: -20 },
    other: { ...rivet, lockId: "far" },
    empty: { ...rivet, missiles: 0 },
    wrecked: { ...rivet, alive: false },
    rammer: { ...rivet, role: "rammer" },
    minelayer: { ...rivet, role: "minelayer" },
    idle: { kind: "rivet" },
  });
  expect(lockedOnPlayer(snapshot, PLAYER_ID).map((locker) => locker.id)).toEqual(["near", "far"]);
  expect(lockedOnPlayer(snapshot, PLAYER_ID).map((locker) => locker.name)).toEqual(["Rivet", "Voltage"]);
  expect(lockedOnPlayer(snapshot, PLAYER_ID)[1]).toMatchObject({ angle: 0, metres: 80 });
  expect(lockedOnPlayer(scene({ side: { ...rivet, x: -30, z: 0 } }), PLAYER_ID)[0]!.angle).toBe(90);

  // The player's own lock is not a bot's lock on the player.
  const own = scene({ "bot-1": { kind: "rivet" } });
  own.vehicles.find((car) => car.playerId === PLAYER_ID)!.lockId = "bot-1";
  expect(lockedOnPlayer(own, PLAYER_ID)).toEqual([]);

  // A wrecked or missing player car gives nothing to warn of.
  expect(lockedOnPlayer(scene({ "bot-1": rivet }, { playerAlive: false }), PLAYER_ID)).toEqual([]);
  const missing = scene({ "bot-1": rivet });
  expect(lockedOnPlayer({ ...missing, vehicles: missing.vehicles.filter((car) => car.playerId !== PLAYER_ID) }, PLAYER_ID)).toEqual([]);
});

it("WRECK-T61: the match HUD names the bot locked onto the player, rings it on the radar and clears when the lock is gone", () => {
  const rivet = { kind: "rivet" as const, lockId: PLAYER_ID };
  const view = render(hud(scene({ "bot-1": { kind: "rivet" } })));
  expect(line(view.container).hasAttribute("hidden")).toBe(true);
  expect(rings(view.container)).toBe(0);

  view.rerender(hud(scene({ "bot-1": rivet })));
  const warning = screen.getByText("Rivet has a lock on you");
  expect(warning.className).toContain("lock-warning");
  expect(warning.getAttribute("aria-live")).toBe("polite");
  expect(warning.hasAttribute("hidden")).toBe(false);
  expect(rings(view.container)).toBe(1);

  view.rerender(hud(scene({ "bot-1": rivet, "bot-2": { ...rivet, kind: "voltage", z: 40 } })));
  expect(screen.getByText("2 cars have a lock on you")).toBeTruthy();
  expect(rings(view.container)).toBe(2);

  view.rerender(hud(scene({ "bot-1": { kind: "rivet", lockId: null }, "bot-2": { kind: "voltage", lockId: null } })));
  expect(screen.queryByText(/have a lock on you|has a lock on you/)).toBeNull();
  expect(line(view.container).hasAttribute("hidden")).toBe(true);
  expect(rings(view.container)).toBe(0);
});

it("WRECK-T61: the lock warning gives way to Missile incoming! while a missile flies at the player", () => {
  const missile: MissileState = { id: 1, ownerId: "bot-1", targetId: PLAYER_ID, x: -30, z: 0, heading: 0 };
  const view = render(hud(scene({ "bot-1": { kind: "rivet", lockId: PLAYER_ID } }, { missiles: [missile] })));
  expect(screen.getByText("Missile incoming!")).toBeTruthy();
  expect(screen.queryByText("Rivet has a lock on you")).toBeNull();
  expect(line(view.container).hasAttribute("hidden")).toBe(true);
  expect(rings(view.container)).toBe(1);
});

it("WRECK-T61: the lock line drops below the ring while a hurt arrow from ahead is on it", () => {
  const tick = opening.tick;
  const hurt = (fromId: string): FightLog => ({ ...NO_FIGHT, hurts: [{ fromId, tick }] });
  const lane = (container: HTMLElement) => line(container).getAttribute("data-lane");
  const ahead = scene({ "bot-1": { kind: "rivet", lockId: PLAYER_ID, z: 40 }, "bot-2": { kind: "voltage", z: -40 } });

  // No arrow, and an arrow from behind, leave the line where it was.
  const view = render(<Hud snapshot={ahead} fight={NO_FIGHT} onRestart={vi.fn()} muted onToggleSound={vi.fn()} />);
  expect(lane(view.container)).toBe("below-ram");
  view.rerender(<Hud snapshot={ahead} fight={hurt("bot-2")} onRestart={vi.fn()} muted onToggleSound={vi.fn()} />);
  expect(lane(view.container)).toBe("below-ram");

  // A fresh arrow from ahead, from the locker or from any other car, moves it clear of the ring.
  view.rerender(<Hud snapshot={ahead} fight={hurt("bot-1")} onRestart={vi.fn()} muted onToggleSound={vi.fn()} />);
  expect(lane(view.container)).toBe("below-ring");
  expect(screen.getByText("Rivet has a lock on you").hasAttribute("hidden")).toBe(false);
  const other = scene({ "bot-1": { kind: "rivet", lockId: PLAYER_ID, z: -40 }, "bot-2": { kind: "voltage", z: 40 } });
  view.rerender(<Hud snapshot={other} fight={hurt("bot-2")} onRestart={vi.fn()} muted onToggleSound={vi.fn()} />);
  expect(lane(view.container)).toBe("below-ring");

  // The same in World Drive.
  view.rerender(<DriveHud snapshot={ahead} fight={hurt("bot-1")} />);
  expect(lane(view.container)).toBe("below-ring");
  view.rerender(<DriveHud snapshot={ahead} fight={NO_FIGHT} />);
  expect(lane(view.container)).toBe("below-ram");
});

it("WRECK-T61: World Drive names the bot locked onto the car", () => {
  const view = render(<DriveHud snapshot={scene({ "bot-1": { kind: "voltage", lockId: PLAYER_ID } })} />);
  expect(screen.getByText("Voltage has a lock on you")).toBeTruthy();
  expect(rings(view.container)).toBe(1);
  view.rerender(<DriveHud snapshot={scene({ "bot-1": { kind: "voltage", lockId: null } })} />);
  expect(screen.queryByText("Voltage has a lock on you")).toBeNull();
  expect(rings(view.container)).toBe(0);
});
