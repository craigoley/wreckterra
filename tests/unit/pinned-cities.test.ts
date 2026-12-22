import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { compileCity, serializeCity, type OsmSnapshot } from "../../src/maps/city-compiler";
import { parseCity } from "../../src/maps/midtown";
import { findPinnedCity, PINNED_CITIES } from "../../src/maps/pinned-cities";
import { LIVE_HALF_SIZE_M, limitToPlaySquare, squareBox } from "../../src/maps/tile-city";
import { createCityMatch } from "../../src/sim/combat";
import { SUGGESTED_PLACES } from "../../src/ui/StartScreen";

const TOUR = PINNED_CITIES.filter((c) => c.id !== "midtown");
const file = (id: string, name: string) => resolve(process.cwd(), "public/maps", id, name);
const snapshotOf = (id: string) => JSON.parse(readFileSync(file(id, "source.osm.json"), "utf8")) as OsmSnapshot;
const MAX_CITY_BYTES = 4 * 1024 * 1024;

describe("pinned tour cities", () => {
  it("WRECK-T19: every pinned tour city is a SHA-verified OpenStreetMap extract", () => {
    expect(TOUR.map((c) => c.id)).toEqual(["chicago-loop", "sf-downtown", "shibuya"]);
    for (const entry of TOUR) {
      const snapshot = snapshotOf(entry.id);
      const receipt = snapshot.wreckterra;
      expect(receipt.kind).toBe("openstreetmap");
      expect(receipt.url).toMatch(/^https:\/\//);
      expect(createHash("sha256").update(JSON.stringify(snapshot.elements)).digest("hex")).toBe(receipt.sha256);
      // OpenStreetMap ids are positive; the synthetic stand-in's are negative.
      expect(snapshot.elements.every((e) => (e as { id: number }).id > 0)).toBe(true);
      expect(receipt.bbox).toEqual(squareBox(entry, LIVE_HALF_SIZE_M));
      expect(serializeCity(limitToPlaySquare(compileCity(snapshot, { invalid: "skip" })))).toBe(readFileSync(file(entry.id, "city.json"), "utf8"));
      expect(statSync(file(entry.id, "city.json")).size).toBeLessThan(MAX_CITY_BYTES);
      const notice = readFileSync(file(entry.id, "NOTICE.txt"), "utf8");
      expect(notice).toContain("OpenStreetMap contributors");
      expect(notice).toContain("Open Database Licence");
      expect(notice).toContain(receipt.sha256);
    }
  });

  it("WRECK-T19: every pinned tour city has a drivable road graph at its suggested centre", () => {
    for (const entry of TOUR) {
      const city = parseCity(JSON.parse(readFileSync(file(entry.id, "city.json"), "utf8")));
      expect(city.graph.edges.length).toBeGreaterThan(0);
      expect(city.spawns.length).toBeGreaterThanOrEqual(5);
      // The copy plays on the live city's square, so a match never sends anyone outside it.
      expect(city.bounds).toEqual({ minX: -LIVE_HALF_SIZE_M, maxX: LIVE_HALF_SIZE_M, minZ: -LIVE_HALF_SIZE_M, maxZ: LIVE_HALF_SIZE_M });
      const { pickups, vehicles } = createCityMatch(city, { seed: 1 }).snapshot();
      expect(pickups).toHaveLength(4);
      for (const at of [...city.spawns, ...pickups, ...vehicles]) expect(Math.max(Math.abs(at.x), Math.abs(at.z))).toBeLessThan(LIVE_HALF_SIZE_M);
      expect(SUGGESTED_PLACES).toContainEqual({ name: entry.name, lat: entry.lat, lon: entry.lon });
      expect(snapshotOf(entry.id).wreckterra.origin).toEqual({ lat: entry.lat, lon: entry.lon });
    }
  });

  it("finds a copy only for the place it was cut from", () => {
    for (const place of SUGGESTED_PLACES) expect(findPinnedCity(place)?.name).toBe(place.name);
    const shibuya = PINNED_CITIES.find((c) => c.id === "shibuya")!;
    expect(findPinnedCity({ ...shibuya, name: "Dropped pin (35.6595, 139.7005)" })).toBeNull();
    expect(findPinnedCity({ ...shibuya, lat: shibuya.lat + 0.01 })).toBeNull();
  });
});
