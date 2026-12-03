import { readFileSync } from "node:fs";
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import App from "../../src/App";
import { Garage } from "../../src/game/Garage";
import { parseCity } from "../../src/maps/midtown";
import type { LiveCityOutcome } from "../../src/maps/tile-city";
import { createProgressStore, decodeProfile, PROFILE_FORMAT, PROFILE_KEY, type MatchRecord } from "../../src/progress/profile";
import { bestWinLevels, garagePoints, garageView } from "../../src/progress/rewards";
import { DIFFICULTIES } from "../../src/sim/difficulty";
import { SUGGESTED_PLACES } from "../../src/ui/StartScreen";

vi.mock("../../src/game/CityScene", () => ({ CityScene: () => createElement("canvas") }));

vi.mock("../../src/sim/combat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/sim/combat")>();
  return {
    ...actual,
    // With no opponents, the real match settles on its first tick using the level supplied by App.
    createCityMatch: (city: Parameters<typeof actual.createCityMatch>[0], options: Parameters<typeof actual.createCityMatch>[1]) =>
      actual.createCityMatch(city, { ...options, bots: 0 }),
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const TOKYO = "Shibuya, Tokyo";
const CHICAGO = "The Loop, Chicago";
const city = parseCity(JSON.parse(readFileSync("public/maps/midtown/city.json", "utf8")));
const loaded: LiveCityOutcome = { ok: true, city, from: "cache", stats: null, notes: [] };

function oldRecord(id: string, passport: string | null = TOKYO): Omit<MatchRecord, "difficulty"> {
  return { id, vehicle: "switchback", outcome: "won", reason: "last-car-running", ticks: 90, passport, testDrive: false, verified: false };
}

function saveText(version: number, matches: unknown[]): string {
  return JSON.stringify({ format: PROFILE_FORMAT, version, matches });
}

function readDeviceProfile() {
  const decoded = decodeProfile(localStorage.getItem(PROFILE_KEY) ?? "");
  if (!decoded.ok) throw new Error(decoded.detail);
  return decoded.profile;
}

function openApp() {
  vi.stubGlobal("WebGL2RenderingContext", class {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ getExtension: () => null } as never);
  const loadCity = vi.fn(async () => loaded);
  render(createElement(App, { loadCity, createMap: async () => ({ show: () => undefined, destroy: () => undefined }) }));
  return loadCity;
}

async function winAtTokyo(label: string) {
  const suggested = within(screen.getByRole("group", { name: "Suggested places" }));
  fireEvent.click(suggested.getByRole("button", { name: TOKYO }));
  fireEvent.click(screen.getByRole("radio", { name: new RegExp(label) }));
  fireEvent.click(screen.getByRole("button", { name: "Play" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Match results" }));
  await dialog.findByText("+3 garage points and mastery");
  return dialog;
}

it("WRECK-T20: old results migrate with no level and unknown levels are refused", () => {
  const legacy = [
    oldRecord("legacy-win"),
    { ...oldRecord("legacy-loss", null), vehicle: "rivet", outcome: "lost", reason: "wrecked", ticks: 540, testDrive: true },
  ];
  localStorage.setItem(PROFILE_KEY, saveText(1, legacy));
  const store = createProgressStore();
  const migrated = legacy.map((record) => ({ ...record, difficulty: null }));
  expect(store.state()).toMatchObject({ saved: true, profile: { matches: migrated } });
  expect(JSON.parse(localStorage.getItem(PROFILE_KEY)!)).toEqual({ format: PROFILE_FORMAT, version: 2, matches: migrated });

  for (const difficulty of ["expert", undefined]) {
    const invalid = saveText(2, [{ ...oldRecord("invalid"), difficulty }]);
    expect(decodeProfile(invalid)).toMatchObject({ ok: false, kind: "corrupt" });
    expect(store.importBackup(invalid)).toMatchObject({ ok: false });
  }
  const imported = DIFFICULTIES.map(({ id }) => ({ ...oldRecord(id), difficulty: id }));
  expect(store.importBackup(saveText(2, [
    ...imported, { ...oldRecord("legacy-win"), difficulty: "hard" },
  ]))).toMatchObject({ ok: true, added: 3 });
  expect(readDeviceProfile().matches).toEqual([...migrated, ...imported]);
});

it("WRECK-T20: every level earns the same points, unlocks and places", async () => {
  const progress = [];
  for (const { id, label } of DIFFICULTIES) {
    const loadCity = openApp();
    const suggested = within(screen.getByRole("group", { name: "Suggested places" }));
    const places = suggested.getAllByRole<HTMLButtonElement>("button");
    expect(places.map((place) => place.textContent)).toEqual(SUGGESTED_PLACES.map((place) => place.name));
    expect(places.every((place) => !place.disabled)).toBe(true);
    await winAtTokyo(label);
    expect(loadCity).toHaveBeenCalledWith({ lat: 35.6595, lon: 139.7005 }, expect.any(Function));
    const profile = readDeviceProfile();
    expect(profile.matches).toMatchObject([{ difficulty: id, passport: TOKYO }]);
    expect(garagePoints(profile)).toBe(3);
    progress.push(garageView(profile));
    cleanup();
    localStorage.clear();
  }
  expect(progress[0]).toContainEqual(expect.objectContaining({ id: "rivet", access: "owned" }));
  expect(progress[0]).toContainEqual(expect.objectContaining({ id: "switchback", mastery: 3, cosmetics: ["Road-worn decal"] }));
  expect(progress[1]).toEqual(progress[0]);
  expect(progress[2]).toEqual(progress[0]);
});

it("WRECK-T20: the running app saves the level the match was played on", async () => {
  openApp();
  const easy = await winAtTokyo("Easy");
  fireEvent.click(easy.getByRole("button", { name: "Change place" }));

  const hard = await winAtTokyo("Hard");
  expect(readDeviceProfile().matches).toMatchObject([
    { difficulty: "easy", outcome: "won", passport: TOKYO },
    { difficulty: "hard", outcome: "won", passport: TOKYO },
  ]);
  expect(hard.getByText(`First Hard win at ${TOKYO}`)).toBeTruthy();
  fireEvent.click(hard.getByRole("button", { name: "Change place" }));

  const normal = await winAtTokyo("Normal");
  expect(readDeviceProfile().matches.map((record) => record.difficulty)).toEqual(["easy", "hard", "normal"]);
  expect(normal.queryByText(`First Normal win at ${TOKYO}`)).toBeNull();
});

it("WRECK-T20: the passport shows each place's best winning level", () => {
  const store = createProgressStore();
  expect(store.importBackup(saveText(2, [
    { ...oldRecord("tokyo-easy"), difficulty: "easy" },
    { ...oldRecord("tokyo-hard"), difficulty: "hard" },
    { ...oldRecord("tokyo-normal"), difficulty: "normal" },
    { ...oldRecord("tokyo-legacy"), difficulty: null },
    { ...oldRecord("chicago-legacy", CHICAGO), difficulty: null },
    { ...oldRecord("chicago-loss", CHICAGO), difficulty: "hard", outcome: "lost", reason: "time-limit" },
    { ...oldRecord("custom", null), difficulty: "hard" },
  ]))).toMatchObject({ ok: true, added: 7 });
  expect(bestWinLevels(store.state().profile)).toEqual(new Map([[TOKYO, "hard"], [CHICAGO, "not recorded"]]));

  render(createElement(Garage, { store }));
  const passport = within(screen.getByRole("list", { name: "Passport badges" }));
  const rows = passport.getAllByRole("listitem").map((item) => item.textContent);
  expect(rows).toEqual([
    `World Tour: ${TOKYO} Best win: Hard`,
    `World Tour: ${CHICAGO} Best win: not recorded`,
    "Survivor: lasted the full clock",
  ]);
});
