import { createElement } from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { Garage, RewardSummary } from "../../src/game/Garage";
import { createProgressStore, PROFILE_FORMAT, type ProgressStore } from "../../src/progress/profile";
import { awardMatch, tourProgress, type MatchResult } from "../../src/progress/rewards";
import { SUGGESTED_PLACES } from "../../src/ui/StartScreen";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const TOUR = SUGGESTED_PLACES.map((place) => place.name);
const [MIDTOWN, CHICAGO, SAN_FRANCISCO, TOKYO] = TOUR;

function record(id: string, passport: string | null, over: Record<string, unknown> = {}) {
  return { id, vehicle: "switchback", outcome: "won", reason: "last-car-running", ticks: 90, difficulty: "easy", passport, testDrive: false, verified: false, ...over };
}

function storeWith(matches: unknown[]): ProgressStore {
  const store = createProgressStore();
  if (matches.length > 0) {
    expect(store.importBackup(JSON.stringify({ format: PROFILE_FORMAT, version: 2, matches }))).toMatchObject({ ok: true });
  }
  return store;
}

function result(matchId: string, over: Partial<MatchResult> = {}): MatchResult {
  return { matchId, vehicle: "switchback", status: "won", reason: "last-car-running", ticks: 900, difficulty: "easy", passport: null, ...over };
}

function stillToWin(): string[] | null {
  const list = screen.queryByRole("list", { name: "Still to win" });
  return list ? within(list).getAllByRole("listitem").map((item) => item.textContent ?? "") : null;
}

it("WRECK-T38: the passport names every World Tour city still to win", () => {
  expect(TOUR).toHaveLength(4);
  render(createElement(Garage, { store: storeWith([]) }));
  expect(screen.getByText("World Tour: 0 of 4 cities won")).toBeTruthy();
  expect(stillToWin()).toEqual(TOUR);
  cleanup();

  const store = storeWith([record("tokyo-legacy", TOKYO, { difficulty: null }), record("chicago-loss", CHICAGO, { outcome: "lost", reason: "wrecked" })]);
  render(createElement(Garage, { store }));
  expect(screen.getByText("World Tour: 1 of 4 cities won")).toBeTruthy();
  expect(stillToWin()).toEqual([MIDTOWN, CHICAGO, SAN_FRANCISCO]);
  const badgeRows = () => within(screen.getByRole("list", { name: "Passport badges" })).getAllByRole("listitem").map((item) => item.textContent);
  expect(badgeRows()).toEqual([`World Tour: ${TOKYO} Best win: not recorded`]);
  cleanup();

  const custom = storeWith([record("tokyo-legacy", TOKYO, { difficulty: null }), record("custom-win", null)]);
  render(createElement(Garage, { store: custom }));
  expect(screen.getByText("World Tour: 1 of 4 cities won")).toBeTruthy();
  expect(stillToWin()).toEqual([MIDTOWN, CHICAGO, SAN_FRANCISCO]);
  cleanup();

  const all = storeWith(TOUR.map((name, index) => record(`won-${index}`, name)));
  render(createElement(Garage, { store: all }));
  expect(screen.getByText("World Tour: 4 of 4 cities won")).toBeTruthy();
  expect(stillToWin()).toBeNull();
  expect(screen.getByText("Every World Tour city won")).toBeTruthy();
  expect(within(screen.getByRole("list", { name: "Passport badges" })).getAllByRole("listitem")).toHaveLength(4);

  const profile = all.state().profile;
  expect(tourProgress(profile, [TOKYO, "Nowhere", MIDTOWN])).toEqual({ won: [TOKYO, MIDTOWN], toWin: ["Nowhere"] });
  localStorage.clear();
  expect(tourProgress(storeWith([record("a", "Elsewhere")]).state().profile, TOUR)).toEqual({ won: [], toWin: TOUR });
});

it("WRECK-T38: a tour win names the next World Tour city still to win", () => {
  const next = (store: ProgressStore, matchResult: MatchResult) => {
    const award = awardMatch(store, matchResult)!;
    render(createElement(RewardSummary, { store, award }));
    const line = screen.queryByText(/^Next on the World Tour:/)?.textContent ?? null;
    cleanup();
    return line;
  };

  expect(next(storeWith([]), result("tokyo", { passport: TOKYO }))).toBe(`Next on the World Tour: ${MIDTOWN}`);
  expect(next(storeWith([]), result("chicago-loss", { passport: CHICAGO, status: "lost", reason: "wrecked" }))).toBeNull();
  expect(next(storeWith([]), result("custom", { passport: null }))).toBeNull();
  expect(next(storeWith([record("m", MIDTOWN), record("t", TOKYO)]), result("chicago", { passport: CHICAGO }))).toBe(`Next on the World Tour: ${SAN_FRANCISCO}`);
  expect(next(storeWith([record("m", MIDTOWN), record("c", CHICAGO), record("t", TOKYO)]), result("sf", { passport: SAN_FRANCISCO }))).toBeNull();
});
