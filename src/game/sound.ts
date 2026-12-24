import type { SimEvent } from "../sim/contracts";

export const SOUND_KEY = "wreckterra.sound.v1";
const IMPACT_SPEED = 8;
export const CUES_PER_FRAME = 6;
const MASTER_VOLUME = 0.2;

// Each voice specifies its waveform, pitch sweep in Hz, and duration and delay in seconds.
type Voice = [wave: OscillatorType | "noise", from: number, to: number, duration: number, delay?: number];
const VOICES = {
  shot: [["square", 165, 60, 0.06], ["noise", 0, 0, 0.04]],
  "missile-launched": [["sawtooth", 95, 700, 0.18], ["noise", 0, 0, 0.17]],
  hit: [["triangle", 385, 140, 0.09], ["noise", 0, 0, 0.055]],
  wrecked: [["sine", 105, 33, 0.32], ["noise", 0, 0, 0.27]],
  pickup: [["sine", 480, 520, 0.08], ["triangle", 755, 890, 0.13, 0.06]],
  special: [["sawtooth", 210, 410, 0.11], ["triangle", 475, 135, 0.17, 0.075]],
  launch: [["triangle", 180, 470, 0.18]],
  impact: [["triangle", 90, 50, 0.12], ["noise", 0, 0, 0.065]],
  won: [["triangle", 392, 392, 0.14], ["triangle", 523, 523, 0.14, 0.1], ["triangle", 659, 659, 0.22, 0.2]],
  lost: [["sine", 310, 275, 0.16], ["triangle", 207, 140, 0.25, 0.13]],
  lock: [["sine", 960, 960, 0.055], ["sine", 1220, 1220, 0.055, 0.085]],
  "mine-laid": [["square", 620, 540, 0.03], ["square", 780, 700, 0.03, 0.05], ["triangle", 520, 1250, 0.12, 0.09]],
  "mine-blast": [["sine", 150, 38, 0.5], ["triangle", 300, 70, 0.28], ["noise", 0, 0, 0.4]],
} satisfies Record<string, Voice[]>;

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
  const envelopes = new Set<GainNode>();

  function clear(): void {
    for (const envelope of envelopes) envelope.disconnect();
    envelopes.clear();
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

  return {
    playCues(cues: readonly Cue[]): void {
      if (muted || failed || cues.length === 0) return;
      const context = options.context();
      if (context?.state !== "running") return;
      try {
        if (!master) {
          master = context.createGain();
          master.gain.value = MASTER_VOLUME;
          master.connect(context.destination);
        }
        const now = context.currentTime;
        for (const cue of cues) {
          for (const voice of VOICES[cue.kind]) playVoice(context, master, cue, voice, now);
        }
      } catch (error) {
        failed = true;
        clear();
        console.warn("Combat sound could not play.", error);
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
