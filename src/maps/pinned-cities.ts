/**
 * Pinned cities: the suggested places that ship a real OpenStreetMap copy of themselves, so a place
 * the live tiles cannot build still plays as itself.
 *
 * INVARIANT same-place-fallback: `findPinnedCity` answers only for the place a copy was cut from. A
 * dropped pin or a search result has no copy, and the caller offers Midtown for it by name.
 *
 * The files under public/maps/<id>/ are cut and compiled by scripts/acquire-city.mjs (Midtown's by
 * scripts/acquire-midtown.mjs) at development time. Production never calls a map data server for them.
 */
import type { CityData } from "./city-compiler";

export interface PinnedCity {
  id: string;
  /** The suggested place this is a copy of; name and centre equal its SUGGESTED_PLACES entry. */
  name: string;
  lat: number;
  lon: number;
  /** The city file on our own origin. */
  url: string;
}

const pinned = (id: string, name: string, lat: number, lon: number): PinnedCity => ({ id, name, lat, lon, url: `${import.meta.env.BASE_URL}maps/${id}/city.json` });

export const PINNED_CITIES: readonly PinnedCity[] = [
  pinned("midtown", "Midtown Manhattan, New York", 40.758, -73.9855),
  pinned("chicago-loop", "The Loop, Chicago", 41.8819, -87.6278),
  pinned("sf-downtown", "Downtown San Francisco", 37.7879, -122.4075),
  pinned("shibuya", "Shibuya, Tokyo", 35.6595, 139.7005),
];

const SAME_PLACE_DEGREES = 0.001;

/** The pinned copy of a place, matched by name and centre, or null when it has none. */
export function findPinnedCity(place: { name: string; lat: number; lon: number }): PinnedCity | null {
  return PINNED_CITIES.find((c) => c.name === place.name
    && Math.abs(c.lat - place.lat) <= SAME_PLACE_DEGREES && Math.abs(c.lon - place.lon) <= SAME_PLACE_DEGREES) ?? null;
}

/** Load a pinned copy from our own origin. */
export async function loadPinnedCity(entry: PinnedCity, fetchImpl: typeof fetch = fetch): Promise<CityData> {
  const { loadCity } = await import("./midtown");
  return loadCity(entry.url, fetchImpl);
}
