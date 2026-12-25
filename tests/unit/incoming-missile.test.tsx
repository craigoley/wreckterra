import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import cityFile from "../../public/maps/midtown/city.json";
import { DriveHud, Hud } from "../../src/game/Hud";
import { incomingMissiles } from "../../src/game/incoming";
import { createMatchSound, cuesFor, CUES_PER_FRAME } from "../../src/game/sound";
import { parseCity } from "../../src/maps/midtown";
import { createCityMatch, PLAYER_ID } from "../../src/sim/combat";
import { CONTRACT_VERSION, type CombatSnapshot, type MissileState, type SimEvent } from "../../src/sim/contracts";

afterEach(cleanup);

const city = parseCity(cityFile);
const stamp = { v: CONTRACT_VERSION, tick: 1 };
const noLock = { before: null, after: null };

// Built once: a city match is costly to create, and every scene starts from the same opening snapshot.
const opening = structuredClone(createCityMatch(city, { seed: 3 }).snapshot()) as CombatSnapshot;

/** A still player at 0,0 facing +z (its right is -x), with the given missiles in the air. */
function scene(missiles: MissileState[], alive = true): CombatSnapshot {
  const snapshot = structuredClone(opening);
  const vehicles = snapshot.vehicles.map((car) => (car.playerId === PLAYER_ID ? { ...car, x: 0, z: 0, heading: 0, alive } : car));
  return { ...snapshot, vehicles, missiles };
}
const missile = (id: number, ownerId: string, targetId: string | null, x: number, z: number): MissileState => ({ id, ownerId, targetId, x, z, heading: 0 });
const atPlayer = (id: number, x: number, z: number) => missile(id, "bot-1", PLAYER_ID, x, z);

const hud = (snapshot: CombatSnapshot, muted = true) => <Hud snapshot={snapshot} onRestart={vi.fn()} muted={muted} onToggleSound={vi.fn()} />;
const marks = (container: HTMLElement) => container.querySelectorAll(".incoming-mark").length;
const dots = (container: HTMLElement) => container.querySelectorAll(".radar-missile").length;

it("WRECK-T57: the finder returns only missiles flying at the player and puts the nearest first", () => {
  const snapshot = scene([
    atPlayer(1, 0, 60),
    missile(2, "bot-2", PLAYER_ID, 0, -20),
    missile(3, "bot-1", "bot-2", 0, 5),
    missile(4, PLAYER_ID, "bot-1", 0, 10),
    missile(5, "bot-3", null, 0, 8),
  ]);
  expect(incomingMissiles(snapshot, PLAYER_ID).map((m) => m.id)).toEqual([2, 1]);
  expect(incomingMissiles(snapshot, PLAYER_ID)[0]).toEqual({ id: 2, ownerId: "bot-2", angle: 180, metres: 20 });
  expect(incomingMissiles(scene([atPlayer(6, -30, 0)]), PLAYER_ID)).toEqual([{ id: 6, ownerId: "bot-1", angle: 90, metres: 30 }]);
  expect(incomingMissiles(scene([atPlayer(7, 0, 40)]), PLAYER_ID)[0]!.angle).toBe(0);
  expect(incomingMissiles(scene([atPlayer(8, 40, 0)]), PLAYER_ID)[0]!.angle).toBe(-90);
  // Wrecked or missing car: nothing to warn.
  expect(incomingMissiles(scene([atPlayer(1, 0, 60)], false), PLAYER_ID)).toEqual([]);
  const missing = { ...scene([atPlayer(1, 0, 60)]), vehicles: scene([]).vehicles.filter((car) => car.playerId !== PLAYER_ID) };
  expect(incomingMissiles(missing, PLAYER_ID)).toEqual([]);
});

it("WRECK-T57: the match HUD warns of a missile flying at the player, points at it and clears when it is gone", () => {
  const view = render(hud(scene([])));
  expect(screen.queryByText("Missile incoming!")).toBeNull();
  expect(marks(view.container)).toBe(0);
  expect(dots(view.container)).toBe(0);

  view.rerender(hud(scene([atPlayer(1, -30, 0)])));
  const warning = screen.getByText("Missile incoming!");
  expect(warning.className).toContain("missile-warning");
  expect(warning.getAttribute("aria-live")).toBe("assertive");
  expect(warning.hasAttribute("hidden")).toBe(false);
  expect(marks(view.container)).toBe(1);
  expect(view.container.querySelector(".incoming-mark")!.getAttribute("transform")).toBe("rotate(90)");
  expect(dots(view.container)).toBe(1);
  expect(warning.getAttribute("data-lane")).toBe("below-ram");

  // A bot firing nearly head-on draws its arrow at the top of the ring, over where the text sits in a short window:
  // the text must drop below the ring, which no arrow reaches.
  view.rerender(hud(scene([atPlayer(3, -4, 45)])));
  expect(marks(view.container)).toBe(1);
  expect(Math.abs(Number(view.container.querySelector(".incoming-mark")!.getAttribute("transform")!.match(/-?\d+/)![0]))).toBeLessThan(10);
  expect(screen.getByText("Missile incoming!").getAttribute("data-lane")).toBe("below-ring");

  // A missile aimed at another bot warns of nothing.
  view.rerender(hud(scene([missile(2, "bot-1", "bot-2", -30, 0)])));
  expect(screen.queryByText("Missile incoming!")).toBeNull();
  expect(marks(view.container)).toBe(0);
  expect(dots(view.container)).toBe(0);
  expect(view.container.querySelector(".missile-warning")!.hasAttribute("hidden")).toBe(true);
});

it("WRECK-T57: World Drive warns of a missile flying at the car", () => {
  const view = render(<DriveHud snapshot={scene([atPlayer(1, 0, -25)])} />);
  expect(screen.getByText("Missile incoming!")).toBeTruthy();
  expect(marks(view.container)).toBe(1);
  expect(dots(view.container)).toBe(1);
  view.rerender(<DriveHud snapshot={scene([])} />);
  expect(screen.queryByText("Missile incoming!")).toBeNull();
  expect(dots(view.container)).toBe(0);
});

it("WRECK-T57: the warning text leaves the top of the ring whenever an arrow can reach it", () => {
  const lane = (container: HTMLElement) => container.querySelector(".missile-warning")!.getAttribute("data-lane");
  // Every bearing from which a missile can come, 5 degrees apart, on one mounted HUD. The bearing does not
  // depend on range, so each bearing takes the next of several ranges in turn and every range is still met.
  const ranges = [15, 40, 90];
  const view = render(hud(scene([])));
  const seen = new Set<string>();
  for (let step = 0, degrees = 0; degrees < 360; step += 1, degrees += 5) {
    const radians = (degrees * Math.PI) / 180;
    const metres = ranges[step % ranges.length]!;
    view.rerender(hud(scene([atPlayer(1, -Math.sin(radians) * metres, Math.cos(radians) * metres)])));
    expect(marks(view.container), `${degrees} degrees at ${metres} m`).toBe(1);
    const angle = Number(view.container.querySelector(".incoming-mark")!.getAttribute("transform")!.match(/-?\d+/)![0]);
    const ahead = Math.abs(angle) <= 50;
    expect(lane(view.container), `${degrees} degrees at ${metres} m`).toBe(ahead ? "below-ring" : "below-ram");
    seen.add(lane(view.container)!);
  }
  // The sweep reached both lanes, so neither branch went untested.
  expect([...seen].sort()).toEqual(["below-ram", "below-ring"]);
  // A second missile from ahead moves the text even when the nearest one is behind.
  view.rerender(hud(scene([atPlayer(1, 0, -20), atPlayer(2, 0, 50)])));
  expect(lane(view.container)).toBe("below-ring");
});

const parameter = () => ({ value: 1, setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() });
const audioNode = () => ({ connect: vi.fn(), disconnect: vi.fn() });
const sourceNode = () => ({ ...audioNode(), start: vi.fn(), stop: vi.fn(), onended: null });
function fakeAudio() {
  return {
    state: "running" as AudioContextState,
    currentTime: 10,
    sampleRate: 24000,
    destination: audioNode(),
    createGain: vi.fn(() => ({ ...audioNode(), gain: parameter() })),
    createOscillator: vi.fn(() => ({ ...sourceNode(), frequency: parameter() })),
    createBuffer: vi.fn((_channels: number, length: number) => ({ getChannelData: () => new Float32Array(length) })),
    createBufferSource: vi.fn(sourceNode),
  };
}
type Audio = ReturnType<typeof fakeAudio>;
type Cue = Parameters<ReturnType<typeof createMatchSound>["playCues"]>[0][number];

const botLaunch: SimEvent = { ...stamp, kind: "missile-launched", playerId: "bot-1", targetId: PLAYER_ID };
const ownLaunch: SimEvent = { ...stamp, kind: "missile-launched", playerId: PLAYER_ID, targetId: "bot-1" };
const kinds = (events: SimEvent[], scene?: Parameters<typeof cuesFor>[3]) => cuesFor(events, PLAYER_ID, noLock, scene).map(({ kind }) => kind);

it("WRECK-T57: a bot missile launched at the player plays one incoming tone and the player's own missile does not", () => {
  expect(kinds([botLaunch]).sort()).toEqual(["incoming", "missile-launched"]);
  expect(kinds([ownLaunch])).toEqual(["missile-launched"]);
  expect(kinds([{ ...botLaunch, targetId: "bot-2" }])).toEqual(["missile-launched"]);
  expect(kinds([{ ...botLaunch, targetId: null }])).toEqual(["missile-launched"]);

  // Under the cap the warning is not crowded out by thirteen louder-or-equal events.
  const scene = { vehicles: [{ playerId: PLAYER_ID, x: 0, z: 0 }], pickups: [] };
  const crowd: SimEvent[] = Array.from({ length: 13 }, () => ({ ...stamp, kind: "shot", playerId: "bot-2", x: 5, z: 5, toX: 5, toZ: 30 }));
  const busy = kinds([...crowd, botLaunch], scene);
  expect(busy).toHaveLength(CUES_PER_FRAME);
  expect(busy.filter((kind) => kind === "incoming")).toHaveLength(1);
  expect(kinds([botLaunch, ...crowd], scene)).toContain("incoming");

  // Its oscillator signature is its own.
  const audio = fakeAudio();
  const sound = createMatchSound({ context: () => audio as unknown as AudioContext, muted: false });
  const signature = (kind: Cue["kind"]) => {
    audio.createOscillator.mockClear();
    audio.createBufferSource.mockClear();
    sound.playCues([{ kind, volume: 1, pitch: 1 }]);
    const tones = audio.createOscillator.mock.results.map(({ value }) => ({ type: value.type, calls: value.frequency.setValueAtTime.mock.calls, ramps: value.frequency.exponentialRampToValueAtTime.mock.calls }));
    return JSON.stringify({ tones, bursts: audio.createBufferSource.mock.calls.length });
  };
  const others: Cue["kind"][] = ["shot", "missile-launched", "hit", "wrecked", "pickup", "special", "launch", "impact", "won", "lost", "lock", "mine-laid", "mine-blast"];
  const mine = signature("incoming");
  expect(JSON.parse(mine).tones.length).toBeGreaterThan(0);
  for (const kind of others) expect(signature(kind), kind).not.toBe(mine);
});

it("WRECK-T57: with the sound off the warning still shows and no tone plays", () => {
  const audio: Audio = fakeAudio();
  const sound = createMatchSound({ context: () => audio as unknown as AudioContext, muted: true });
  const scenery = scene([atPlayer(1, 0, -25)]);
  sound.playCues(cuesFor([botLaunch], PLAYER_ID, noLock, scenery));
  expect(audio.createOscillator).not.toHaveBeenCalled();
  expect(audio.createBufferSource).not.toHaveBeenCalled();

  render(hud(scenery, true));
  expect(screen.getByText("Missile incoming!")).toBeTruthy();
  cleanup();
  // Muted and head-on: the text still shows, clear of the arrow at the top of the ring.
  render(hud(scene([atPlayer(2, -4, 45)]), true));
  expect(screen.getByText("Missile incoming!").getAttribute("data-lane")).toBe("below-ring");
  expect(screen.getByText("Missile incoming!").hasAttribute("hidden")).toBe(false);
  cleanup();
  render(hud(scenery, true));
  expect(screen.getByRole("switch", { name: "Sound" }).getAttribute("aria-checked")).toBe("false");

  // The same cue is heard once the sound is on.
  const loud = createMatchSound({ context: () => audio as unknown as AudioContext, muted: false });
  loud.playCues(cuesFor([botLaunch], PLAYER_ID, noLock, scenery));
  expect(audio.createOscillator).toHaveBeenCalled();
});
