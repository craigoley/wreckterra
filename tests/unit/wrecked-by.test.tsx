import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import cityFile from "../../public/maps/midtown/city.json";
import App from "../../src/App";
import { followFight, NO_FIGHT, wreckLine, type FightLog } from "../../src/game/fight";
import WorldDrive from "../../src/game/WorldDrive";
import { useDriverControls, VEHICLES, type CityBattleProps } from "../../src/game/VehicleScene";
import { parseCity } from "../../src/maps/midtown";
import type { LiveCityOutcome } from "../../src/maps/tile-city";
import { createCityMatch, PLAYER_ID, type CityMatchAuthority } from "../../src/sim/combat";
import { CONTRACT_VERSION, type CombatAuthority, type CombatSnapshot, type MatchReason, type SimEvent, type VehicleKind, type WeaponKind } from "../../src/sim/contracts";
import type { MapFactory } from "../../src/ui/StartScreen";

const drawn = vi.hoisted(() => ({ current: null as CityBattleProps | null, made: [] as unknown[] }));
vi.mock("../../src/game/CityScene", () => ({ CityScene: () => <canvas /> }));
vi.mock(import("../../src/game/VehicleScene"), async (original) => ({
  ...await original(),
  CityBattle: (props: CityBattleProps) => { drawn.current = props; return <canvas aria-label="Rendered city" />; },
}));
vi.mock("../../src/sim/combat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/sim/combat")>();
  return {
    ...actual,
    createCityMatch: vi.fn((...args: Parameters<typeof actual.createCityMatch>) => {
      const match = actual.createCityMatch(...args);
      drawn.made.push(match);
      return match;
    }),
  };
});

afterEach(() => {
  cleanup();
  drawn.current = null;
  drawn.made.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const city = parseCity(cityFile);
const v = CONTRACT_VERSION;
const NAMES: Record<VehicleKind, string> = { switchback: "Switchback", rivet: "Rivet", voltage: "Voltage" };

/** The city snapshot with the cars the test names: bot-1 as `kind` with `percent` health, bot-4 the Rammer. */
function scene(kind: VehicleKind, percent: number, options: { rammer?: boolean; tick?: number } = {}): CombatSnapshot {
  const snapshot = structuredClone(createCityMatch(city, { seed: 3 }).snapshot()) as CombatSnapshot;
  const vehicles = snapshot.vehicles.map((car) => {
    if (car.playerId === PLAYER_ID) return { ...car, x: 0, z: 0, heading: 0 };
    if (car.playerId === "bot-1") return { ...car, kind, maxHealth: 100, health: percent, alive: percent > 0 };
    if (car.playerId === "bot-4" && options.rammer) return { ...car, role: "rammer" as const, maxHealth: 100, health: percent, alive: percent > 0 };
    return car;
  });
  return { ...snapshot, tick: options.tick ?? 10, vehicles };
}
const struck = (tick: number, by: string, weapon: WeaponKind): SimEvent => ({ v, tick, kind: "hit", playerId: by, targetId: PLAYER_ID, weapon, damage: 4, x: 0, z: 0 });
const wrecked = (tick: number, byId: string | null): SimEvent => ({ v, tick, kind: "wrecked", playerId: PLAYER_ID, byId, x: 0, z: 0 });
const follow = (events: SimEvent[], snapshot = scene("rivet", 35), log: FightLog = NO_FIGHT) => followFight(log, events, snapshot, PLAYER_ID);

it("WRECK-T59: the fight log remembers which car wrecked the player and with what", () => {
  // The last weapon wins: guns first, then the missile that finished the car, a frame later.
  const first = follow([struck(2, "bot-1", "gun")]);
  expect(first.wreckedBy).toBeNull();
  const log = follow([struck(9, "bot-1", "missile"), wrecked(9, "bot-1")], scene("rivet", 35), first);
  expect(log.wreckedBy).toEqual({ id: "bot-1", weapon: "missile" });
  // The ring is unchanged: one mark, from the bot.
  expect(log.hurts.map((hurt) => hurt.fromId)).toEqual(["bot-1"]);

  expect(follow([struck(5, "bot-4", "ram"), wrecked(5, "bot-4")], scene("rivet", 35, { rammer: true })).wreckedBy).toEqual({ id: "bot-4", weapon: "ram" });

  // The player's own mine is recorded, and still draws no mark on the ring.
  const own = follow([struck(5, PLAYER_ID, "mine"), wrecked(5, PLAYER_ID)]);
  expect(own.wreckedBy).toEqual({ id: PLAYER_ID, weapon: "mine" });
  expect(own.hurts).toEqual([]);

  expect(follow([wrecked(5, null)]).wreckedBy).toBeNull();

  // A bot wrecked by the player is not the player's wreck.
  const botWreck: SimEvent = { v, tick: 5, kind: "wrecked", playerId: "bot-1", byId: PLAYER_ID, x: 0, z: 20 };
  expect(follow([botWreck]).wreckedBy).toBeNull();

  // A new match clears it.
  expect(follow([{ v, tick: 0, kind: "spawned", playerId: PLAYER_ID }], scene("rivet", 35), log).wreckedBy).toBeNull();
});

it("WRECK-T59: the wreck line names the car, the weapon and the health that car had left", () => {
  const line = (events: SimEvent[], snapshot: CombatSnapshot) => wreckLine(follow(events, snapshot), snapshot, PLAYER_ID);
  const rivet = scene("rivet", 35);
  expect(line([struck(5, "bot-1", "missile"), wrecked(5, "bot-1")], rivet)).toBe("Rivet's missile wrecked you. Rivet had 35% left.");
  expect(line([struck(5, "bot-1", "gun"), wrecked(5, "bot-1")], rivet)).toBe("Rivet's guns wrecked you. Rivet had 35% left.");
  expect(line([struck(5, "bot-1", "special"), wrecked(5, "bot-1")], scene("voltage", 60))).toBe("Voltage's shockwave wrecked you. Voltage had 60% left.");
  expect(line([struck(5, "bot-4", "ram"), wrecked(5, "bot-4")], scene("rivet", 80, { rammer: true }))).toBe("The Rammer rammed you. The Rammer had 80% left.");
  // A wrecked attacker gets no second sentence.
  expect(line([struck(5, "bot-1", "mine"), wrecked(5, "bot-1")], scene("voltage", 0))).toBe("You drove onto Voltage's mine.");
  expect(line([struck(5, PLAYER_ID, "mine"), wrecked(5, PLAYER_ID)], rivet)).toBe("Your own mine wrecked you.");
  expect(line([struck(5, PLAYER_ID, "gun"), wrecked(5, PLAYER_ID)], rivet)).toBe("You wrecked your own car.");
  expect(wreckLine(NO_FIGHT, rivet, PLAYER_ID)).toBeNull();
});

const map: MapFactory = async () => ({ show: () => undefined, destroy: () => undefined });

async function playCity() {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  vi.stubGlobal("WebGL2RenderingContext", class {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ getExtension: () => null } as never);
  const loadCity = vi.fn(async (): Promise<LiveCityOutcome> => ({ ok: true, city, from: "cache", stats: null, notes: [] }));
  render(<App loadCity={loadCity} createMap={map} />);
  fireEvent.click(screen.getByRole("radio", { name: /Normal/ }));
  fireEvent.click(screen.getByRole("button", { name: /Rivet/ }));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Play" })); });
  const match = drawn.made.at(-1) as CombatAuthority;
  expect(match.snapshot().match.status).toBe("running");
  return match;
}

/** The match ends with the player's car at `player`% and bot-1 (a Rivet or whatever it is) at `bot`%. */
function end(match: CombatAuthority, ending: { status: "won" | "lost"; reason: MatchReason; player: number; bot: number }, events: SimEvent[]) {
  const real = match.snapshot.bind(match);
  vi.spyOn(match, "snapshot").mockImplementation(() => {
    const snapshot = real();
    const vehicles = snapshot.vehicles.map((car) => {
      if (car.playerId === PLAYER_ID) return { ...car, health: ending.player, maxHealth: 100, alive: ending.player > 0 };
      if (car.playerId === "bot-1") return { ...car, health: ending.bot, maxHealth: 100, alive: ending.bot > 0 };
      return car;
    });
    return { ...snapshot, vehicles, match: { ...snapshot.match, status: ending.status, reason: ending.reason, endedTick: snapshot.tick } };
  });
  vi.spyOn(match, "drainEvents").mockReturnValueOnce(events).mockReturnValue([]);
  act(() => { vi.advanceTimersByTime(160); });
}

it("WRECK-T59: the results of a match lost to a wreck say who wrecked the car", async () => {
  const match = await playCity();
  const name = NAMES[match.snapshot().vehicles.find((car) => car.playerId === "bot-1")!.kind];
  end(match, { status: "lost", reason: "wrecked", player: 0, bot: 35 }, [struck(5, "bot-1", "missile"), wrecked(5, "bot-1")]);
  const dialog = within(screen.getByRole("dialog", { name: "Match results" }));
  expect(dialog.getByText("Wrecked")).toBeTruthy();
  expect(dialog.getByText(`${name}'s missile wrecked you. ${name} had 35% left.`).className).toContain("results-wrecked-by");
  expect(dialog.queryByText(/healthiest/)).toBeNull();
});

it("WRECK-T59: a match lost on the clock or won shows no wreck line", async () => {
  const clock = await playCity();
  end(clock, { status: "lost", reason: "time-limit", player: 13, bot: 40 }, [struck(5, "bot-1", "missile")]);
  const lost = within(screen.getByRole("dialog", { name: "Match results" }));
  expect(lost.getByText("Time's up")).toBeTruthy();
  expect(document.querySelector(".results-wrecked-by")).toBeNull();
  expect(lost.queryByText(/wrecked you/)).toBeNull();
  cleanup();
  drawn.made.length = 0;

  const win = await playCity();
  end(win, { status: "won", reason: "last-car-running", player: 60, bot: 0 }, [struck(5, "bot-1", "missile")]);
  const won = within(screen.getByRole("dialog", { name: "Match results" }));
  expect(won.getByText("Victory")).toBeTruthy();
  expect(document.querySelector(".results-wrecked-by")).toBeNull();
});

it("WRECK-T59: the World Drive wreck panel says who wrecked the car, and Drive on clears it", async () => {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  function TestDrive() {
    const controls = useDriverControls();
    return <WorldDrive place={{ lat: 41.8819, lon: -87.6278, name: "The Loop" }} city={city} loadCity={vi.fn(async (): Promise<LiveCityOutcome> => ({ ok: true, city, from: "cache", stats: null, notes: [] }))}
      vehicle={VEHICLES[0]} controls={controls} muted onSoundChange={() => undefined} onLeave={() => undefined} onEnterCity={() => undefined} />;
  }
  render(<TestDrive />);
  await screen.findByLabelText("Rendered city");
  const match = drawn.current!.match as CityMatchAuthority;
  const real = match.snapshot.bind(match);
  vi.spyOn(match, "snapshot").mockImplementation(() => {
    const snapshot = real();
    const bot = { ...snapshot.vehicles[0]!, playerId: "bot-1", bot: true, kind: "rivet" as const, health: 35, maxHealth: 100, alive: true };
    return { ...snapshot, vehicles: [...snapshot.vehicles, bot] };
  });
  vi.spyOn(match, "drainEvents").mockReturnValueOnce([struck(5, "bot-1", "missile"), wrecked(5, "bot-1")]).mockReturnValue([]);
  expect(screen.queryByText("Wrecked", { exact: true })).toBeNull();
  act(() => { vi.advanceTimersByTime(160); });

  expect(screen.getByText("Wrecked", { exact: true })).toBeTruthy();
  expect(screen.getByText("Rivet's missile wrecked you. Rivet had 35% left.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Drive on" }));
  expect(screen.queryByText(/wrecked you/)).toBeNull();
  expect(screen.queryByText("Wrecked", { exact: true })).toBeNull();
});
