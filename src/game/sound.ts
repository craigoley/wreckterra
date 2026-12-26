import { CITY_SPEED_SCALE } from "../maps/midtown";
import { VEHICLE_SPECS } from "../sim/arena";
import type { CombatVehicleState, SimEvent, VehicleKind } from "../sim/contracts";
import { crashCues, type Crash, type CrashMaterial } from "./crashes";
import { hasLanded, hasRelaunched } from "./landing";

export const SOUND_KEY = "wreckterra.sound.v1";
const IMPACT_SPEED = 8;
export const CUES_PER_FRAME = 6;
const MASTER_VOLUME = 0.2;

// Each voice specifies its waveform, pitch sweep in Hz, and duration and delay in seconds. For noise the first number
// is how fast it plays: lower is darker, 0 leaves it as it is.
type Voice = [wave: OscillatorType | "noise", from: number, to: number, duration: number, delay?: number];
const VOICES = {
  shot: [["square", 165, 60, 0.06], ["noise", 0, 0, 0.04]],
  "missile-launched": [["sawtooth", 95, 700, 0.18], ["noise", 0, 0, 0.17]],
  hit: [["triangle", 385, 140, 0.09], ["noise", 0, 0, 0.055]],
  wrecked: [["sine", 105, 33, 0.32], ["noise", 0, 0, 0.27]],
  pickup: [["sine", 480, 520, 0.08], ["triangle", 755, 890, 0.13, 0.06]],
  special: [["sawtooth", 210, 410, 0.11], ["triangle", 475, 135, 0.17, 0.075]],
  launch: [["triangle", 180, 470, 0.18]],
  landed: [["sine", 120, 42, 0.18], ["noise", 0, 0, 0.09]],
  impact: [["triangle", 90, 50, 0.12], ["noise", 0, 0, 0.065]],
  won: [["triangle", 392, 392, 0.14], ["triangle", 523, 523, 0.14, 0.1], ["triangle", 659, 659, 0.22, 0.2]],
  lost: [["sine", 310, 275, 0.16], ["triangle", 207, 140, 0.25, 0.13]],
  lock: [["sine", 960, 960, 0.055], ["sine", 1220, 1220, 0.055, 0.085]],
  incoming: [["square", 1480, 1180, 0.1], ["square", 1180, 740, 0.16, 0.12]],
  "mine-laid": [["square", 620, 540, 0.03], ["square", 780, 700, 0.03, 0.05], ["triangle", 520, 1250, 0.12, 0.09]],
  "mine-blast": [["sine", 150, 38, 0.5], ["triangle", 300, 70, 0.28], ["noise", 0, 0, 0.4]],
  // What a car knocks over: a few short cracks close together, which is what makes a crunch.
  "crash-wood": [["noise", 0.35, 0, 0.09], ["noise", 0.6, 0, 0.05, 0.035], ["noise", 0.3, 0, 0.09, 0.075], ["triangle", 210, 90, 0.07]],
  "crash-metal": [["triangle", 1310, 1240, 0.16], ["triangle", 2090, 2010, 0.1, 0.015], ["noise", 0.9, 0, 0.04], ["sine", 160, 80, 0.08]],
  "crash-stone": [["noise", 0.22, 0, 0.2], ["noise", 0.45, 0, 0.06, 0.06], ["sine", 95, 45, 0.14]],
  "crash-hedge": [["noise", 0.55, 0, 0.16], ["noise", 0.85, 0, 0.09, 0.05]],
  "crash-glass": [["triangle", 2600, 2400, 0.07], ["triangle", 3350, 3200, 0.08, 0.04], ["noise", 0, 0, 0.12], ["noise", 0.35, 0, 0.1]],
} satisfies Record<string, Voice[]>;

/** The shortest time between two crunches. A car goes through a fence in pieces, and each one of them would be a rattle. */
const CRASH_GAP_SECONDS = 0.07;
/** Evens out how loud the materials are: two clear notes carry further than a rustle. */
const CRASH_LOUDNESS: Partial<Record<CrashMaterial, number>> = { metal: 0.75, hedge: 1.6 };
/** No two crunches in a row sound the same. */
const CRASH_PITCH = [1, 0.88, 1.1, 0.95, 1.04];

/** The share of top speed each gear runs out at. The engine note climbs through a gear and drops at the next. */
const GEARS = [0.16, 0.33, 0.52, 0.74, 1.05];
/** A gear is held this far below the speed it was reached at, so the note does not flutter there. */
const GEAR_HOLD = 0.04;
const ENGINE_PITCH: Record<VehicleKind, number> = { switchback: 1, rivet: 0.78, voltage: 1.24 };

export interface EngineNote { gear: number; hz: number; cutoff: number; volume: number }

/** The engine's note at a speed, from the gear it is in. Drawn from the car alone, so it follows any replay. */
export function engineNote(car: Pick<CombatVehicleState, "kind" | "speed" | "boost">, gearBefore = 0): EngineNote {
  const share = Math.min(1.04, Math.abs(car.speed) / (VEHICLE_SPECS[car.kind].maxSpeed * CITY_SPEED_SCALE));
  let gear = Math.min(gearBefore, GEARS.length - 1);
  while (gear < GEARS.length - 1 && share >= GEARS[gear]!) gear += 1;
  while (gear > 0 && share < GEARS[gear - 1]! - GEAR_HOLD) gear -= 1;
  const revs = Math.min(1, share / GEARS[gear]!);
  const boost = car.boost > 0 ? 1.25 : 1;
  return { gear, hz: (38 + 62 * revs) * ENGINE_PITCH[car.kind] * boost, cutoff: (170 + 620 * revs) * boost, volume: 0.08 + 0.08 * revs };
}

interface Cue {
  kind: keyof typeof VOICES;
  volume: number;
  pitch: number;
}

type Position = { x: number; z: number };
interface SoundScene {
  vehicles: readonly (Position & { playerId: string })[];
  pickups: readonly (Position & { id: string })[];
}

/** Keep player cues ahead of nearby combat, and nearby combat ahead of distant combat. */
export function cuesFor(
  events: readonly SimEvent[],
  playerId: string,
  lock: { before: string | null; after: string | null },
  scene?: SoundScene,
): Cue[] {
  const player = scene?.vehicles.find((car) => car.playerId === playerId);
  const own: Cue[] = [];
  const remote: Cue[] = [];
  if (lock.before === null && lock.after !== null) own.push({ kind: "lock", volume: 0.85, pitch: 1 });
  for (const event of events) {
    const { kind } = event;
    if (kind === "spawned" || kind === "pickup-ready" || (kind === "impact" && event.speed < IMPACT_SPEED)) continue;
    // A bump is two paired impacts. It plays once: for the player's car, or for the first of two bots.
    if (kind === "impact" && event.otherId !== undefined && (event.otherId === playerId || (event.playerId !== playerId && event.playerId > event.otherId))) continue;
    if (kind === "match-ended") {
      if (event.status !== "running") own.unshift({ kind: event.status, volume: 0.85, pitch: 1 });
      continue;
    }
    // A bot never lays a mine in this slice, and the player cannot hear one dropped far away.
    if (kind === "mine-laid" && event.playerId !== playerId) continue;
    const voice = kind === "hit" && event.weapon === "mine" ? "mine-blast" : kind;
    // A bot's missile flying at the player's car gets a warning tone of its own, on top of the launch.
    if (kind === "missile-launched" && event.targetId === playerId && event.playerId !== playerId) own.push({ kind: "incoming", volume: 0.9, pitch: 1 });
    if (kind === "hit" && event.targetId === playerId) {
      own.push({ kind: voice, volume: 1, pitch: 0.62 });
    } else if (event.playerId === playerId || (kind === "wrecked" && event.byId === playerId)) {
      own.push({ kind: voice, volume: 0.75, pitch: 1 });
    } else {
      const origin = "x" in event && event.x !== undefined && event.z !== undefined ? { x: event.x, z: event.z }
        : kind === "pickup" ? scene?.pickups.find((pad) => pad.id === event.padId)
        : scene?.vehicles.find((car) => car.playerId === event.playerId);
      const distance = player && origin ? Math.hypot(player.x - origin.x, player.z - origin.z) : 80;
      remote.push({ kind: voice, volume: 0.55 / (1 + distance / 35), pitch: 1 });
    }
  }
  remote.sort((a, b) => b.volume - a.volume);
  return own.concat(remote).slice(0, CUES_PER_FRAME);
}

export function readSoundMuted(): boolean {
  try { return globalThis.localStorage?.getItem(SOUND_KEY) === "off"; }
  catch (error) {
    // A blocked storage getter or read falls back to the default.
    return false;
  }
}

export function saveSoundMuted(muted: boolean): void {
  try { globalThis.localStorage?.setItem(SOUND_KEY, muted ? "off" : "on"); }
  catch (error) {
    // The app still holds the current choice for this session.
  }
}

function makeNoise(context: AudioContext): AudioBuffer {
  const buffer = context.createBuffer(1, Math.ceil(context.sampleRate * 0.28), context.sampleRate);
  const samples = buffer.getChannelData(0);
  for (let i = 0; i < samples.length; i += 1) samples[i] = (Math.random() * 2 - 1) * 0.45;
  return buffer;
}

export function createMatchSound(options: { context: () => AudioContext | null; muted: boolean }) {
  let muted = options.muted;
  let master: GainNode | undefined;
  let noise: AudioBuffer | undefined;
  let failed = false;
  let engineFailed = false;
  /** The player's airtime on the last frame the engine was fed: a landing is the frame it runs out. */
  let airborne = 0;
  let motor: { voices: OscillatorNode[]; filter: BiquadFilterNode; level: GainNode; gear: number } | undefined;
  const envelopes = new Set<GainNode>();
  let lastCrash = { at: -Infinity, own: false };
  let crashCount = 0;

  function output(context: AudioContext): GainNode {
    if (!master) {
      master = context.createGain();
      master.gain.value = MASTER_VOLUME;
      master.connect(context.destination);
    }
    return master;
  }

  function stopEngine(): void {
    if (!motor) return;
    for (const voice of motor.voices) { voice.stop(); voice.disconnect(); }
    motor.filter.disconnect();
    motor.level.disconnect();
    motor = undefined;
  }

  /** Two rough voices an octave apart behind a filter that opens with the revs. */
  function startEngine(context: AudioContext): NonNullable<typeof motor> {
    const filter = context.createBiquadFilter();
    filter.type = "lowpass";
    const level = context.createGain();
    level.gain.value = 0;
    filter.connect(level);
    level.connect(output(context));
    const voices = (["sawtooth", "square"] as const).map((wave) => {
      const voice = context.createOscillator();
      voice.type = wave;
      voice.connect(filter);
      voice.start();
      return voice;
    });
    return { voices, filter, level, gear: 0 };
  }

  function clear(): void {
    for (const envelope of envelopes) envelope.disconnect();
    envelopes.clear();
    stopEngine();
    airborne = 0;
  }

  function playVoice(context: AudioContext, output: GainNode, cue: Cue, voice: Voice, time: number): void {
    const [wave, from, to, duration, delay = 0] = voice;
    const start = time + delay;
    const end = start + duration;
    let source: AudioScheduledSourceNode;
    if (wave === "noise") {
      const burst = context.createBufferSource();
      noise ??= makeNoise(context);
      burst.buffer = noise;
      if (from > 0) burst.playbackRate.value = from * cue.pitch;
      source = burst;
    } else {
      const oscillator = context.createOscillator();
      oscillator.type = wave;
      oscillator.frequency.setValueAtTime(from * cue.pitch, start);
      oscillator.frequency.exponentialRampToValueAtTime(to * cue.pitch, end);
      source = oscillator;
    }
    const envelope = context.createGain();
    envelope.gain.setValueAtTime(0.001, start);
    envelope.gain.exponentialRampToValueAtTime(cue.volume, start + 0.006);
    envelope.gain.exponentialRampToValueAtTime(0.001, end);
    source.connect(envelope);
    envelope.connect(output);
    envelopes.add(envelope);
    source.onended = () => {
      source.disconnect();
      if (envelopes.delete(envelope)) envelope.disconnect();
    };
    source.start(start);
    source.stop(end);
  }

  function playCues(cues: readonly Cue[]): void {
    if (muted || failed || cues.length === 0) return;
    const context = options.context();
    if (context?.state !== "running") return;
    try {
      const out = output(context);
      const now = context.currentTime;
      for (const cue of cues) {
        for (const voice of VOICES[cue.kind]) playVoice(context, out, cue, voice, now);
      }
    } catch (error) {
      failed = true;
      clear();
      console.warn("Combat sound could not play.", error);
    }
  }

  return {
    playCues,
    /** What the cars knocked over in one frame. One right after another is left out; only the player's own may cut in on another car's. */
    crash(crashes: readonly Crash[], me: { playerId: string; x: number; z: number }): void {
      const cues = crashCues(crashes, me);
      const context = muted || cues.length === 0 ? null : options.context();
      if (context?.state !== "running") return;
      const { own } = cues[0]!;
      if (context.currentTime - lastCrash.at < CRASH_GAP_SECONDS && (lastCrash.own || !own)) return;
      lastCrash = { at: context.currentTime, own };
      const pitch = CRASH_PITCH[crashCount++ % CRASH_PITCH.length]!;
      playCues(cues.map((cue) => ({ kind: `crash-${cue.material}` as const, volume: cue.volume * (CRASH_LOUDNESS[cue.material] ?? 1), pitch })));
    },
    /** Follow the car every frame; null, or a wreck, is silence. */
    engine(car: (Pick<CombatVehicleState, "kind" | "speed" | "boost" | "alive"> & { airborne?: number }) | null): void {
      if (muted) return;
      // A landing is felt before the engine's own checks, so a broken engine note never silences it.
      const was = airborne;
      airborne = car?.alive ? car.airborne ?? 0 : 0;
      const seen = { alive: car?.alive ?? false, airborne: car?.airborne ?? 0 };
      // A touchdown and the next launch inside one frame still thuds once.
      if (car && (hasLanded(was, seen) || hasRelaunched(was, seen))) playCues([{ kind: "landed", volume: 0.9, pitch: 1 }]);
      if (engineFailed) return;
      if (!car?.alive) { stopEngine(); return; }
      const context = options.context();
      if (context?.state !== "running") return;
      try {
        motor ??= startEngine(context);
        const note = engineNote(car, motor.gear);
        motor.gear = note.gear;
        const now = context.currentTime;
        motor.voices.forEach((voice, i) => voice.frequency.setTargetAtTime(note.hz * (i === 0 ? 2 : 1), now, 0.05));
        motor.filter.frequency.setTargetAtTime(note.cutoff, now, 0.07);
        motor.level.gain.setTargetAtTime(note.volume, now, 0.12);
      } catch (error) {
        engineFailed = true;
        console.warn("The engine sound could not play.", error);
      }
    },
    setMuted(on: boolean): void {
      muted = on;
      if (master) master.gain.value = muted ? 0 : MASTER_VOLUME;
      if (muted) clear();
    },
    clear,
  };
}
