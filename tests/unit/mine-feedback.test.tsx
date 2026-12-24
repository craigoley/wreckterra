import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { effectsFromEvents } from "../../src/game/CombatEffects";
import { createMatchSound, CUES_PER_FRAME, cuesFor } from "../../src/game/sound";
import { parseCity } from "../../src/maps/midtown";
import { createCityMatch, MINE_COOLDOWN_TICKS, MINE_MAX_LIVE, PLAYER_ID } from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_RATE, type CombatAuthority, type SimEvent, type WeaponKind } from "../../src/sim/contracts";

const city = parseCity(JSON.parse(readFileSync("public/maps/midtown/city.json", "utf8")));
const parked = { ...city.spawns[0]!, vx: 0, vz: 0 };
const noLock = { before: null, after: null };
const stamp = { v: CONTRACT_VERSION, tick: 1 } as const;

/** One tick with the car braking in place and `mine` as asked; returns the events it caused. */
function tick(match: CombatAuthority, mine: boolean): SimEvent[] {
  match.submitInput({ v: CONTRACT_VERSION, tick: match.snapshot().tick, playerId: PLAYER_ID, steer: 0, throttle: 0, brake: true, mine });
  match.advance(1 / TICK_RATE);
  return match.drainEvents();
}
const laid = (events: SimEvent[]) => events.filter((e) => e.kind === "mine-laid");

const hitWith = (weapon: WeaponKind, targetId: string, playerId: string, x = 5, z = 7): SimEvent => ({ ...stamp, kind: "hit", playerId, targetId, weapon, damage: 35, x, z });
const mineHit = (targetId: string, playerId: string, x?: number, z?: number): SimEvent => hitWith("mine", targetId, playerId, x, z);

it("WRECK-T41: laying a mine emits one mine-laid event and a refused press emits none", () => {
  const match = createCityMatch(city, { seed: 5, freeDrive: { start: parked } });
  expect(laid(tick(match, false))).toEqual([]);
  const first = laid(tick(match, true));
  const mine = match.snapshot().mines![0]!;
  expect(first).toHaveLength(1);
  expect(first[0]).toMatchObject({ kind: "mine-laid", playerId: PLAYER_ID, x: mine.x, z: mine.z });

  // Holding the button during the cooldown lays nothing.
  for (let i = 1; i < MINE_COOLDOWN_TICKS; i += 1) expect(laid(tick(match, true))).toEqual([]);

  // At the cap, the press that ends each cooldown is refused too.
  const capped = createCityMatch(city, { seed: 5, freeDrive: { start: parked } });
  const all: SimEvent[] = [];
  for (let i = 0; i < 3 * MINE_COOLDOWN_TICKS + 60; i += 1) all.push(...tick(capped, true));
  expect(capped.snapshot().mines).toHaveLength(MINE_MAX_LIVE);
  expect(laid(all)).toHaveLength(MINE_MAX_LIVE);

  // A wrecked car lays nothing: standing still gets the player wrecked, and the press after that is refused.
  const doomed = createCityMatch(city, { seed: 5 });
  let wrecked = false;
  for (let i = 0; i < 6000 && !wrecked; i += 1) wrecked = tick(doomed, false).some((e) => e.kind === "wrecked" && e.playerId === PLAYER_ID);
  expect(wrecked).toBe(true);
  for (let i = 0; i < 5; i += 1) expect(laid(tick(doomed, true))).toEqual([]);
});

it("WRECK-T41: a laid mine and a mine blast each get their own capped cue", () => {
  const mineLaid = (playerId: string): SimEvent => ({ ...stamp, kind: "mine-laid", playerId, x: 1, z: 2 });
  expect(cuesFor([mineLaid(PLAYER_ID)], PLAYER_ID, noLock)).toEqual([{ kind: "mine-laid", volume: 0.75, pitch: 1 }]);
  expect(cuesFor([mineLaid("bot-1")], PLAYER_ID, noLock)).toEqual([]);

  // A blast is its own cue, never the plain hit: full volume on the player, quieter on a bot and far away.
  const onPlayer = cuesFor([mineHit(PLAYER_ID, "bot-1")], PLAYER_ID, noLock);
  expect(onPlayer.map(({ kind }) => kind)).toEqual(["mine-blast"]);
  expect(onPlayer[0]!.volume).toBe(1);
  const byPlayer = cuesFor([mineHit("bot-1", PLAYER_ID)], PLAYER_ID, noLock);
  expect(byPlayer).toEqual([{ kind: "mine-blast", volume: 0.75, pitch: 1 }]);
  const scene = { vehicles: [{ playerId: PLAYER_ID, x: 0, z: 0 }], pickups: [] };
  const [near, far] = [10, 200].map((x) => cuesFor([mineHit("bot-2", "bot-1", x, 0)], PLAYER_ID, noLock, scene)[0]!);
  expect([near.kind, far.kind]).toEqual(["mine-blast", "mine-blast"]);
  expect(near.volume).toBeGreaterThan(far.volume);
  expect(far.volume).toBeLessThan(onPlayer[0]!.volume);

  // A gun hit is still the plain hit.
  const gun = hitWith("gun", "bot-1", PLAYER_ID);
  expect(cuesFor([gun], PLAYER_ID, noLock).map(({ kind }) => kind)).toEqual(["hit"]);

  const busy = cuesFor(Array<SimEvent>(CUES_PER_FRAME + 4).fill(mineHit("bot-2", "bot-1", 10, 0)), PLAYER_ID, noLock, scene);
  expect(busy).toHaveLength(CUES_PER_FRAME);

  // Played, they make sound; with sound muted they reach no audio node.
  const node = () => ({ connect: vi.fn(), disconnect: vi.fn() });
  const param = () => ({ value: 1, setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() });
  const source = () => ({ ...node(), start: vi.fn(), stop: vi.fn(), onended: null });
  const audio = {
    state: "running", currentTime: 10, sampleRate: 24000, destination: node(),
    createGain: vi.fn(() => ({ ...node(), gain: param() })),
    createOscillator: vi.fn(() => ({ ...source(), frequency: param() })),
    createBuffer: vi.fn((_c: number, length: number) => ({ getChannelData: () => new Float32Array(length) })),
    createBufferSource: vi.fn(source),
  };
  const cues = [...cuesFor([mineLaid(PLAYER_ID)], PLAYER_ID, noLock), ...onPlayer];
  createMatchSound({ context: () => audio as unknown as AudioContext, muted: true }).playCues(cues);
  expect(audio.createGain).not.toHaveBeenCalled();
  expect(audio.createOscillator).not.toHaveBeenCalled();
  expect(audio.createBufferSource).not.toHaveBeenCalled();
  createMatchSound({ context: () => audio as unknown as AudioContext, muted: false }).playCues(cues);
  expect(audio.createOscillator).toHaveBeenCalled();
});

it("WRECK-T41: a mine blast shows an explosion where the mine was", () => {
  expect(effectsFromEvents([mineHit("bot-1", PLAYER_ID, 12, -3)])).toEqual([{ kind: "explosion", tick: 1, x: 12, z: -3 }]);
  const gun = hitWith("gun", "bot-1", PLAYER_ID, 4, 5);
  const missile = hitWith("missile", "bot-1", PLAYER_ID, 8, 9);
  expect(effectsFromEvents([gun, missile]).map(({ kind, x, z }) => [kind, x, z])).toEqual([["sparks", 4, 5], ["explosion", 8, 9]]);
  expect(effectsFromEvents([{ ...stamp, kind: "mine-laid", playerId: PLAYER_ID, x: 1, z: 1 }])).toEqual([]);
});
