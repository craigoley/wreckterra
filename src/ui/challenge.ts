/**
 * Challenge a friend: a link that holds the place, car, level and winning time of a won match, and the checks
 * that make an opened link safe to read. A link is only ever read as data; opening one starts nothing.
 *
 * The time is the match's tick count (never a rounded number of seconds), so a challenge is exact: every match
 * starts from the same seed, and the same place, car and level start the same fight.
 */
import { MATCH_TICKS } from "../sim/combat";
import { VEHICLE_SPECS } from "../sim/arena";
import { TICK_RATE, type VehicleKind } from "../sim/contracts";
import { DIFFICULTIES, type Difficulty } from "../sim/difficulty";
import { describePoint } from "./StartScreen";
import type { Place } from "./place-search";

export interface Challenge {
  place: Place;
  vehicle: VehicleKind;
  difficulty: Difficulty;
  /** The winning time in simulation ticks. */
  ticks: number;
}

export type TimeVerdict = "beaten" | "not-beaten" | "tied";
export type ShareOutcome = "shared" | "copied" | "manual";

const MAX_NAME_LENGTH = 80;

/** The address of a challenge: the base's origin and path, with the match in the query. */
export function challengeUrl(base: string, challenge: Challenge): string {
  const url = new URL(base);
  const params = new URLSearchParams();
  params.set("challenge", "1");
  params.set("place", challenge.place.name);
  params.set("lat", String(challenge.place.lat));
  params.set("lon", String(challenge.place.lon));
  params.set("car", challenge.vehicle);
  params.set("level", challenge.difficulty);
  params.set("t", String(challenge.ticks));
  return `${url.origin}${url.pathname}?${params.toString()}`;
}

/** A finite number from a query value; an empty or missing value is not zero. */
function numberParam(value: string | null): number {
  return value === null || value.trim() === "" ? Number.NaN : Number(value);
}

/**
 * Read a challenge from a query string. Null when the address carries none; "invalid" when it carries one that is
 * broken or has been edited into something the game could never have written.
 */
export function readChallenge(search: string): Challenge | "invalid" | null {
  const params = new URLSearchParams(search);
  if (!params.has("challenge")) return null;
  const lat = numberParam(params.get("lat"));
  const lon = numberParam(params.get("lon"));
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) return "invalid";
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) return "invalid";
  const car = params.get("car") ?? "";
  if (!Object.hasOwn(VEHICLE_SPECS, car)) return "invalid";
  const difficulty = DIFFICULTIES.find(({ id }) => id === params.get("level"))?.id;
  if (!difficulty) return "invalid";
  const time = params.get("t") ?? "";
  const ticks = /^\d+$/.test(time) ? Number(time) : Number.NaN;
  if (!Number.isInteger(ticks) || ticks < 1 || ticks > MATCH_TICKS) return "invalid";
  const name = (params.get("place") ?? "").trim();
  return {
    place: { name: name === "" || name.length > MAX_NAME_LENGTH ? describePoint({ lat, lon }) : name, lat, lon },
    vehicle: car as VehicleKind,
    difficulty,
    ticks,
  };
}

/** A match time as "m:ss.s", counted from ticks and never rounded up into the next tenth. */
export function formatRaceTime(ticks: number): string {
  const tenths = Math.floor((ticks * 10) / TICK_RATE);
  const minutes = Math.floor(tenths / 600);
  const seconds = Math.floor((tenths % 600) / 10);
  return `${minutes}:${String(seconds).padStart(2, "0")}.${tenths % 10}`;
}

/** Fewer ticks is the faster time. */
export function compareTimes(mine: number, theirs: number): TimeVerdict {
  if (mine < theirs) return "beaten";
  return mine > theirs ? "not-beaten" : "tied";
}

/** The slice of `navigator` that sharing uses; tests pass their own. */
export interface ShareTarget {
  share?: (data: { title?: string; text?: string; url?: string }) => Promise<void>;
  clipboard?: { writeText(text: string): Promise<void> };
}

function cancelled(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError";
}

/**
 * Hand the link to the phone's share sheet, else copy it, else say it must be copied by hand. A share the player
 * cancels is not a failure: they chose not to send it.
 */
export async function shareChallenge(url: string, text: string, nav: ShareTarget = navigator): Promise<ShareOutcome> {
  if (typeof nav.share === "function") {
    try {
      await nav.share({ title: "Wreckterra challenge", text, url });
      return "shared";
    } catch (error) {
      if (cancelled(error)) return "shared";
      // Any other refusal of the share sheet falls through to copying the link.
    }
  }
  if (nav.clipboard && typeof nav.clipboard.writeText === "function") {
    try {
      await nav.clipboard.writeText(url);
      return "copied";
    } catch (error) {
      // A denied clipboard leaves the link to be copied by hand.
      void error;
    }
  }
  return "manual";
}
