import { readFileSync } from "node:fs";
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../../src/App";
import { Hud, rampMarks } from "../../src/game/Hud";
import { parseCity } from "../../src/maps/midtown";
import type { LiveCityOutcome } from "../../src/maps/tile-city";
import { createCityMatch, PLAYER_ID } from "../../src/sim/combat";
import type { CombatSnapshot, Ramp } from "../../src/sim/contracts";
import { NOMINATIM_ATTRIBUTION, type PlaceSearch } from "../../src/ui/place-search";
import type { MapFactory } from "../../src/ui/StartScreen";

/** The 3D scene is a bare canvas: jsdom has no WebGL. */
vi.mock("../../src/game/CityScene", () => ({
  CityScene: () => createElement("canvas", { "data-testid": "city-canvas" }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const midtown = parseCity(JSON.parse(readFileSync("public/maps/midtown/city.json", "utf8")));

/** A real Midtown match snapshot with the player car put at the origin, heading `heading`. */
function snapshotAt(heading = 0): CombatSnapshot {
  const base = createCityMatch(midtown, { seed: 64 }).snapshot();
  return { ...base, vehicles: base.vehicles.map((v) => v.playerId === PLAYER_ID ? { ...v, x: 0, z: 0, heading } : v) };
}

const HALF = { halfX: 3, halfZ: 6 };
const hud = (snapshot: CombatSnapshot, ramps: readonly Ramp[]) => createElement(Hud, { snapshot, ramps, onRestart: () => undefined, muted: false, onToggleSound: () => undefined });

describe("WRECK-T64: jump ramps on the radar", () => {
  it("WRECK-T64: a ramp ahead shows up the radar along its street and a ramp on a cross street lies across it", () => {
    const snapshot = snapshotAt(0);
    const [ahead] = rampMarks(snapshot, [{ x: 0, z: 50, ...HALF, heading: 0 }]);
    expect(ahead!.far).toBe(false);
    expect(ahead!.x).toBeCloseTo(0);
    expect(ahead!.y).toBeLessThan(0);
    expect(ahead!.angle).toBeCloseTo(0);

    // Right of travel at heading 0 is -x: a ramp there, on a street running along x, lies across the car's way.
    const [right] = rampMarks(snapshot, [{ x: -50, z: 0, ...HALF, heading: Math.PI / 2 }]);
    expect(right!.x).toBeGreaterThan(0);
    expect(right!.y).toBeCloseTo(0);
    expect(Math.abs(right!.angle)).toBeCloseTo(90);

    // A ramp works both ways: heading pi is the same street as heading 0.
    const [both] = rampMarks(snapshot, [{ x: 0, z: 50, ...HALF, heading: Math.PI }]);
    expect(both!.angle).toBeCloseTo(0);

    // No heading counts as heading 0; ids follow the ramp's index; no player car, no marks.
    expect(rampMarks(snapshot, [{ x: 0, z: 50, ...HALF }, { x: 0, z: 60, ...HALF }]).map((m) => [m.id, m.angle])).toEqual([["ramp-0", 0], ["ramp-1", 0]]);
    expect(rampMarks({ ...snapshot, vehicles: [] }, [{ x: 0, z: 50, ...HALF }])).toEqual([]);

    // The street turns with the car: a ramp along x lies across a car heading 0 and along a car heading pi/2.
    const along = { x: 0, z: 50, ...HALF, heading: Math.PI / 2 };
    expect(Math.abs(rampMarks(snapshot, [along])[0]!.angle)).toBeCloseTo(90);
    expect(rampMarks(snapshotAt(Math.PI / 2), [along])[0]!.angle).toBeCloseTo(0);

    // Rendered, the chevron is turned across the street, and it turns again when the car does (the radar's memo sees it).
    const view = render(hud(snapshot, [along]));
    const chevron = () => screen.getByRole("img", { name: "Jump ramp" });
    expect(chevron().getAttribute("transform")).toMatch(/^rotate\(9?0|^rotate\(-90/);
    view.rerender(hud(snapshotAt(Math.PI / 2), [along]));
    expect(chevron().getAttribute("transform")).toMatch(/^rotate\((-0|0)(\.0+\d*e-\d+)? /);
  });

  it("WRECK-T64: a ramp beyond the radar's range sits dimmed on the rim in its direction", () => {
    const snapshot = snapshotAt(0);
    const [behind] = rampMarks(snapshot, [{ x: 0, z: -400, ...HALF, heading: 0 }]);
    expect(behind!.far).toBe(true);
    expect(behind!.x).toBeCloseTo(0);
    expect(behind!.y).toBeCloseTo(46);

    render(hud(snapshot, [{ x: 0, z: -400, ...HALF, heading: 0 }, { x: 0, z: 40, ...HALF, heading: 0 }]));
    const [farMark, nearMark] = screen.getAllByRole("img", { name: "Jump ramp" });
    expect(Number(farMark!.getAttribute("opacity"))).toBeLessThan(Number(nearMark!.getAttribute("opacity")));
    expect(Number(farMark!.getAttribute("opacity"))).toBeCloseTo(0.45);
  });

  it("WRECK-T64: the app shows the city match's ramps on the radar and Training shows none", async () => {
    vi.stubGlobal("WebGL2RenderingContext", class {});
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ getExtension: () => null } as never);
    const refuse = async (): Promise<LiveCityOutcome> => ({ ok: false, reason: "offline", fallback: "pinned-midtown", notes: [] });
    const first = render(createElement(App, { loadCity: refuse }));
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    fireEvent.click(await screen.findByRole("button", { name: "Play pinned Midtown" }));
    const radar = screen.getByRole("img", { name: "Radar" });
    // WRECK-T62 gives Midtown three ramps; the app hands every one of them to the HUD.
    const expected = createCityMatch(midtown, { seed: 64 }).layout.ramps.length;
    expect(expected).toBe(3);
    expect(radar.querySelectorAll('[aria-label="Jump ramp"]')).toHaveLength(expected);
    first.unmount();

    const search: PlaceSearch = { attribution: NOMINATIM_ATTRIBUTION, search: async () => ({ ok: true as const, places: [] }) };
    const map: MapFactory = async () => ({ show: () => undefined, destroy: () => undefined });
    render(createElement(App, { loadCity: refuse, search, createMap: map }));
    await act(async () => undefined);
    fireEvent.click(screen.getByRole("button", { name: "Training" }));
    await screen.findByLabelText("Combat city");
    expect(screen.getByRole("img", { name: "Radar" })).toBeTruthy();
    expect(screen.queryAllByRole("img", { name: "Jump ramp" })).toHaveLength(0);
  });
});
