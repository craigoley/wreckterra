import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import cityFile from "../../public/maps/midtown/city.json";
import App from "../../src/App";
import type { CityData } from "../../src/maps/city-compiler";
import { parseCity } from "../../src/maps/midtown";
import type { LiveCityOutcome } from "../../src/maps/tile-city";
import { createCityMatch } from "../../src/sim/combat";

const { drawn } = vi.hoisted(() => ({ drawn: [] as { city: unknown; match: unknown }[] }));
vi.mock("../../src/game/CityScene", () => ({ CityScene: ({ city, match }: { city: unknown; match: unknown }) => { drawn.push({ city, match }); return <canvas />; } }));
vi.mock("../../src/sim/combat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/sim/combat")>();
  return { ...actual, createCityMatch: vi.fn(actual.createCityMatch) };
});

const createMatch = vi.mocked(createCityMatch);
const first = parseCity(cityFile);
const fuller: CityData = { ...first, trees: [...first.trees, [1, 1]] };

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  createMatch.mockClear();
  drawn.length = 0;
});

it("starts the next match in the fuller place once it is there, and never changes a match that runs", async () => {
  vi.stubGlobal("WebGL2RenderingContext", class {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ getExtension: () => null } as never);
  let arrive!: (city: CityData) => void;
  const outcome: LiveCityOutcome = { ok: true, city: first, from: "network", stats: null, notes: [], fuller: new Promise((resolve) => { arrive = resolve; }) };
  render(<App loadCity={async () => outcome} createMap={async () => ({ show: () => undefined, destroy: () => undefined })} />);
  const restart = () => act(async () => { fireEvent.click(screen.getByRole("button", { name: "Restart" })); });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Play" })); });
  expect(createMatch.mock.calls.map(([city]) => city)).toEqual([first]);

  // Not there yet: the same place again.
  await restart();
  expect(createMatch).toHaveBeenCalledTimes(1);
  await act(async () => { arrive(fuller); });
  expect(createMatch).toHaveBeenCalledTimes(1);

  await restart();
  expect(createMatch).toHaveBeenCalledTimes(2);
  expect(createMatch.mock.calls[1]![0]).toBe(fuller);
  // Taken once: after that a restart is an ordinary one.
  await restart();
  expect(createMatch).toHaveBeenCalledTimes(2);

  await vi.waitFor(() => expect(drawn.at(-1)?.city).toBe(fuller));
  const matches = createMatch.mock.results.map((result) => result.value as unknown);
  for (const { city, match } of drawn) expect(matches.indexOf(match)).toBe(city === fuller ? 1 : 0);
});
