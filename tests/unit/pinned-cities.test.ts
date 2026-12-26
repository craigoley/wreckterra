import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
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
const surveyOf = (id: string) => JSON.parse(readFileSync(file(id, "heights.json"), "utf8")) as { source: { url: string; retrievedAt: string; note: string }; heights: Record<string, number> };
/** The city's pinned railways, or nothing for a city without elevated track. */
const railwaysOf = (id: string) => existsSync(file(id, "railways.osm.json"))
  ? { railways: (JSON.parse(readFileSync(file(id, "railways.osm.json"), "utf8")) as OsmSnapshot).elements }
  : {};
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
      expect(serializeCity(limitToPlaySquare(compileCity(snapshot, { invalid: "skip", heights: surveyOf(entry.id).heights, ...railwaysOf(entry.id) })))).toBe(readFileSync(file(entry.id, "city.json"), "utf8"));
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

  it("holds the landmarks that the map draws as relations, solid and with their real heights", () => {
    const landmarks: Record<string, [string, number][]> = {
      midtown: [["The Plaza", 85], ["550 Madison Avenue", 197]],
      "chicago-loop": [["The Art Institute of Chicago", 20.7], ["Chicago Cultural Center", 27.4]],
      "sf-downtown": [["Flood Building", 49], ["Phelan Building", 42], ["San Francisco Marriott Marquis", 133]],
      shibuya: [["MIYASHITA PARK", 17]],
    };
    for (const [id, wanted] of Object.entries(landmarks)) {
      const named = new Map(snapshotOf(id).elements.map((e) => e as { type: string; id: number; tags?: Record<string, string> }).filter((e) => e.type === "relation").map((e) => [e.tags?.name, e.id]));
      const city = parseCity(JSON.parse(readFileSync(file(id, "city.json"), "utf8")));
      for (const [name, height] of wanted) {
        const landmark = city.buildings.find((b) => b.id === named.get(name));
        expect(landmark?.height, name).toBe(height);
        // Stated by the map, measured, or read off its mapped pieces: never a floor count or the 15 m default.
        expect(["height", "survey"], name).toContain(landmark?.heightSource);
      }
    }
    // Midtown's towers get their heights from the pieces they are mapped as.
    const midtown = parseCity(JSON.parse(readFileSync(file("midtown", "city.json"), "utf8")));
    expect(midtown.buildings.filter((b) => b.height > 200).length).toBeGreaterThan(8);
  });

  it("takes the heights that the map does not state from a named source", () => {
    for (const { id } of TOUR) {
      const { source, heights } = surveyOf(id);
      expect(source.url).toMatch(/^https:\/\//);
      expect(source.retrievedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(readFileSync(file(id, "NOTICE.txt"), "utf8")).toContain(source.url);
      const city = parseCity(JSON.parse(readFileSync(file(id, "city.json"), "utf8")));
      const surveyed = city.buildings.filter((b) => b.heightSource === "survey");
      expect(surveyed.length).toBeGreaterThan(0);
      for (const b of surveyed) expect(b.height).toBe(heights[b.id]);
    }
    // A height the map states stands: the survey only fills gaps.
    const stated = { ...snapshotOf("chicago-loop") };
    const first = compileCity(stated, { invalid: "skip" }).buildings.find((b) => b.heightSource === "height")!;
    expect(compileCity(stated, { invalid: "skip", heights: { [first.id]: 1 } }).buildings.find((b) => b.id === first.id)?.height).toBe(first.height);
  });

  it("finds a copy only for the place it was cut from", () => {
    for (const place of SUGGESTED_PLACES) expect(findPinnedCity(place)?.name).toBe(place.name);
    const shibuya = PINNED_CITIES.find((c) => c.id === "shibuya")!;
    expect(findPinnedCity({ ...shibuya, name: "Dropped pin (35.6595, 139.7005)" })).toBeNull();
    expect(findPinnedCity({ ...shibuya, lat: shibuya.lat + 0.01 })).toBeNull();
  });
});
