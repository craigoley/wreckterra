import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parseCity } from "../../src/maps/midtown";
import { createCityMatch, PLAYER_ID, SHOCKWAVE_DAMAGE, type CityMatchAuthority } from "../../src/sim/combat";
import { CONTRACT_VERSION, TICK_SECONDS, type SimEvent } from "../../src/sim/contracts";
import { difficultyRules, type Difficulty } from "../../src/sim/difficulty";

const midtown = parseCity(JSON.parse(readFileSync("public/maps/midtown/city.json", "utf8")));
type Hit = Extract<SimEvent, { kind: "hit" }>;

/** The player parked on the first spawn, and one rivet-bodied bot `gap` metres ahead of it; a rivet's special is the shockwave. */
function duel(level: Difficulty, gap: number, playerVehicle?: "rivet"): CityMatchAuthority {
  const spawn = midtown.spawns[0]!;
  return createCityMatch(midtown, {
    seed: 5,
    difficulty: level,
    playerVehicle,
    freeDrive: {
      start: { ...spawn, vx: 0, vz: 0 },
      followers: [{
        kind: "rivet", x: spawn.x + Math.sin(spawn.heading) * gap, z: spawn.z + Math.cos(spawn.heading) * gap,
        heading: spawn.heading + Math.PI, speed: 0, condition: { health: 150, missiles: 0, specialCooldown: 0 },
      }],
    },
  });
}

function step(match: CityMatchAuthority, special = false): SimEvent[] {
  match.submitInput({ v: CONTRACT_VERSION, playerId: PLAYER_ID, tick: match.snapshot().tick, steer: 0, throttle: 0, brake: true, special });
  match.advance(TICK_SECONDS);
  return match.drainEvents();
}

const specialHits = (events: SimEvent[]) => events.filter((e): e is Hit => e.kind === "hit" && e.weapon === "special");

it("WRECK-T74: a bot's shockwave deals level-scaled damage on every level", () => {
  const dealt = new Set<number>();
  for (const level of ["easy", "normal", "hard"] as const) {
    const match = duel(level, 5);
    const bot = match.snapshot().vehicles.find((v) => v.playerId !== PLAYER_ID)!;
    expect(bot).toMatchObject({ bot: true, alive: true, special: "shockwave" });
    let found: Hit | undefined;
    let drop = 0;
    for (let t = 0; t < 900 && !found; t += 1) {
      const before = match.snapshot().vehicles.find((v) => v.playerId === PLAYER_ID)!.health;
      const events = step(match);
      const hit = specialHits(events).find((e) => e.playerId === bot.playerId && e.targetId === PLAYER_ID);
      if (!hit) continue;
      found = hit;
      // Other bot weapons in the same tick also cost health, so add up every hit on the player that tick.
      const taken = events.filter((e): e is Hit => e.kind === "hit" && e.targetId === PLAYER_ID).reduce((sum, e) => sum + e.damage, 0);
      drop = before - match.snapshot().vehicles.find((v) => v.playerId === PLAYER_ID)!.health;
      expect(drop).toBeCloseTo(taken, 6);
    }
    expect(found).toBeDefined();
    const expected = Math.round(SHOCKWAVE_DAMAGE * difficultyRules(level).botDamageScale);
    expect(found!.damage).toBe(expected);
    expect(drop).toBeGreaterThanOrEqual(expected);
    expect(expected).toBeLessThan(SHOCKWAVE_DAMAGE);
    dealt.add(expected);
  }
  // Easy gives 5, not 22, and each level scales it differently.
  expect([...dealt]).toContain(5);
  expect(dealt.size).toBe(3);
});

it("WRECK-T74: the player's shockwave still deals full damage", () => {
  for (const level of ["easy", "hard"] as const) {
    const match = duel(level, 5, "rivet");
    expect(match.snapshot().vehicles.find((v) => v.playerId === PLAYER_ID)).toMatchObject({ special: "shockwave" });
    const events = step(match, true);
    const hits = specialHits(events).filter((e) => e.playerId === PLAYER_ID);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ targetId: "bot-1", weapon: "special", damage: SHOCKWAVE_DAMAGE });
  }
});
