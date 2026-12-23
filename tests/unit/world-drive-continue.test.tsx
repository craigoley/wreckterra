import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import midtown from "../../public/maps/midtown/city.json";
import App from "../../src/App";
import type { CityBattleProps } from "../../src/game/VehicleScene";
import { roundPoint, type LatLon } from "../../src/maps/city-cache";
import { parseCity } from "../../src/maps/midtown";
import { limitToPlaySquare, type LiveCityOutcome } from "../../src/maps/tile-city";
import { createCellLattice } from "../../src/maps/world-cells";
import { createProgressStore } from "../../src/progress/profile";
import { readRecentPlaces, type MapFactory, type PickerMap } from "../../src/ui/StartScreen";

const drawn = vi.hoisted(() => ({ current: null as CityBattleProps | null }));
vi.mock(import("../../src/game/VehicleScene"), async (original) => ({
  ...await original(),
  CityBattle: (props: CityBattleProps) => { drawn.current = props; return <canvas aria-label="Rendered city" />; },
}));

const key = "wreckterra.world-drive-checkpoint.v1";
const chicago = { name: "The Loop, Chicago", lat: 41.8819, lon: -87.6278 };
const east = createCellLattice(chicago).neighbourCell(1, 0);
if (!east.ok) throw new Error(east.reason);
const eastCenter = east.center;
const checkpoint = { name: chicago.name, ...eastCenter };
const pinned = parseCity(midtown);

afterEach(() => {
  cleanup();
  drawn.current = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function cityAt(point: LatLon): LiveCityOutcome {
  const city = limitToPlaySquare({
    ...pinned, origin: roundPoint(point), buildings: [], parks: [], sidewalks: [], trees: [], lamps: [],
    roads: [{ ...pinned.roads[0]!, points: [[-350, 0], [350, 0]], width: 12 }],
    spawns: [{ x: 0, z: 0, heading: Math.PI / 2 }],
  });
  return { ok: true, city, from: "network", stats: null, notes: [] };
}

const button = (name: string) => screen.getByRole("button", { name });
const continueButton = () => screen.queryByRole("button", { name: "Continue World Drive" });

function setup() {
  const loadCity = vi.fn(async (point: LatLon) => cityAt(point));
  const show = vi.fn<PickerMap["show"]>();
  const createMap = vi.fn<MapFactory>(async () => ({ show, destroy: vi.fn() }));
  const open = () => render(<App loadCity={loadCity} createMap={createMap} />);
  return { loadCity, show, createMap, open };
}

async function startChicago() {
  fireEvent.click(within(screen.getByRole("group", { name: "Suggested places" })).getByRole("button", { name: chicago.name }));
  fireEvent.click(button("World Drive"));
  await screen.findByLabelText("Rendered city");
}

async function driveEast(loadCity: ReturnType<typeof setup>["loadCity"]) {
  let time = 0;
  let id = 0;
  const queue = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { queue.set(++id, callback); return id; });
  vi.stubGlobal("cancelAnimationFrame", (frame: number) => queue.delete(frame));
  const step = () => {
    time += 100;
    for (const [frame, callback] of [...queue]) {
      queue.delete(frame);
      callback(time);
    }
  };
  await startChicago();
  fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp" });
  await act(async () => {
    for (let i = 0; i < 1600 && loadCity.mock.calls.length < 2; i += 1) step();
  });
  expect(loadCity.mock.calls.map(([point]) => point)).toEqual([{ lat: chicago.lat, lon: chicago.lon }, eastCenter]);
  expect(drawn.current!.city.origin).toEqual(roundPoint(chicago));
  expect(localStorage.getItem(key)).toBeNull();
  act(() => { for (let i = 0; i < 180; i += 1) step(); });
  fireEvent.keyUp(window, { key: "ArrowUp", code: "ArrowUp" });
  expect(drawn.current!.city.origin).toEqual(eastCenter);
}

it("WRECK-T30: a drive that entered a new square can be continued there after Leave and after a reload", async () => {
  const before = createProgressStore().state().profile;
  const { loadCity, open } = setup();
  const tab = open();
  await driveEast(loadCity);
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual(checkpoint);
  fireEvent.click(button("Leave"));
  expect(screen.getByText(`Back to the last square your drive from ${chicago.name} reached`)).toBeTruthy();

  const resumeAndLeave = async () => {
    loadCity.mockClear();
    fireEvent.click(button("Continue World Drive"));
    await screen.findByLabelText("Rendered city");
    expect(loadCity.mock.calls.map(([point]) => point)).toEqual([eastCenter]);
    expect(drawn.current!.city.origin).toEqual(eastCenter);
    expect(drawn.current!.match.snapshot().vehicles).toMatchObject([{ bot: false }]);
    fireEvent.click(button("Leave"));
    expect(createProgressStore().state().profile).toEqual(before);
  };
  await resumeAndLeave();
  tab.unmount();
  loadCity.mockClear();
  open();
  expect(continueButton()).toBeTruthy();
  expect(loadCity).not.toHaveBeenCalled();
  await resumeAndLeave();
});

it("WRECK-T30: continuing never moves the picked place, the map or the recent places", async () => {
  const { loadCity, show, createMap, open } = setup();
  open();
  await driveEast(loadCity);
  fireEvent.click(button("Leave"));
  await waitFor(() => expect(show).toHaveBeenLastCalledWith(chicago, false));
  fireEvent.click(button("Continue World Drive"));
  await screen.findByLabelText("Rendered city");
  const mapCalls = show.mock.calls.length;
  fireEvent.click(button("Leave"));

  await waitFor(() => expect(show.mock.calls.length).toBeGreaterThan(mapCalls));
  expect(screen.getByText(chicago.name, { selector: "strong" })).toBeTruthy();
  expect(readRecentPlaces(localStorage)).toEqual([chicago]);
  expect(show).toHaveBeenLastCalledWith(chicago, false);
  expect(show).not.toHaveBeenCalledWith(expect.objectContaining(eastCenter), expect.anything());
  expect(createMap.mock.calls.map(([, options]) => options.center)).not.toContainEqual(expect.objectContaining(eastCenter));
  fireEvent.click(button("World Drive"));
  await screen.findByLabelText("Rendered city");
  expect(loadCity).toHaveBeenLastCalledWith({ lat: chicago.lat, lon: chicago.lon }, expect.any(Function));
});

it("WRECK-T30: no Continue without a crossing or after Forget or a bad save", async () => {
  const { loadCity, open } = setup();
  const first = open();
  await startChicago();
  fireEvent.click(button("Leave"));
  expect(continueButton()).toBeNull();
  expect(localStorage.getItem(key)).toBeNull();
  first.unmount();

  loadCity.mockClear();
  const setItem = Storage.prototype.setItem;
  const blockedWrite = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, name, value) {
    if (name === key) throw new Error("Storage full");
    setItem.call(this, name, value);
  });
  const unsaved = open();
  await driveEast(loadCity);
  fireEvent.click(button("Leave"));
  expect(continueButton()).toBeTruthy();
  expect(localStorage.getItem(key)).toBeNull();
  fireEvent.click(button("Forget last drive"));
  expect(continueButton()).toBeNull();
  unsaved.unmount();
  blockedWrite.mockRestore();

  localStorage.setItem(key, JSON.stringify(checkpoint));
  const saved = open();
  expect(continueButton()).toBeTruthy();
  fireEvent.click(button("Forget last drive"));
  expect(continueButton()).toBeNull();
  expect(localStorage.getItem(key)).toBeNull();
  saved.unmount();

  for (const bad of ["{", '{"name":"Chicago","lat":1e999,"lon":0}', '{"name":"Pole","lat":90,"lon":0}', '{"lat":0,"lon":0}']) {
    localStorage.setItem(key, bad);
    const tab = open();
    expect(continueButton()).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    tab.unmount();
  }

  localStorage.setItem(key, JSON.stringify(checkpoint));
  const getItem = Storage.prototype.getItem;
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, name) {
    if (name === key) throw new Error("Storage denied");
    return getItem.call(this, name);
  });
  open();
  expect(continueButton()).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("WRECK-T30: a refused checkpoint square shows its reason and Try again", async () => {
  localStorage.setItem(key, JSON.stringify(checkpoint));
  const { loadCity, open } = setup();
  loadCity.mockResolvedValueOnce({ ok: false, kind: "retryable", reason: "Tiles offline", fallback: "pinned-midtown", notes: [] });
  open();
  fireEvent.click(button("Continue World Drive"));
  expect((await screen.findByRole("alert")).textContent).toBe("Tiles offline");
  fireEvent.click(button("Try again"));
  await screen.findByLabelText("Rendered city");
  expect(loadCity.mock.calls.map(([point]) => point)).toEqual([eastCenter, eastCenter]);
  fireEvent.click(button("Leave"));
  expect(readRecentPlaces(localStorage)).toEqual([]);
});
