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
import { RECENT_KEY } from "../../src/ui/StartScreen";

const drawn = vi.hoisted(() => ({ current: null as CityBattleProps | null }));
vi.mock(import("../../src/game/VehicleScene"), async (original) => ({
  ...await original(),
  CityBattle: (props: CityBattleProps) => { drawn.current = props; return <canvas aria-label="Rendered city" />; },
}));

const checkpointKey = "wreckterra.world-drive-checkpoint.v1";
const chicago = { name: "The Loop, Chicago", lat: 41.8819, lon: -87.6278 };
const next = createCellLattice(chicago).neighbourCell(1, 0);
if (!next.ok) throw new Error(next.reason);
const nextCenter = next.center;
const checkpoint = { name: chicago.name, ...nextCenter };
const pinnedCity = parseCity(midtown);

afterEach(() => {
  cleanup();
  drawn.current = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function liveSquare(point: LatLon): LiveCityOutcome {
  const city = limitToPlaySquare({
    ...pinnedCity, origin: roundPoint(point), buildings: [], parks: [], sidewalks: [], trees: [], lamps: [],
    roads: [{ ...pinnedCity.roads[0]!, points: [[-350, 0], [350, 0]], width: 12 }],
    spawns: [{ x: 0, z: 0, heading: Math.PI / 2 }],
  });
  return { ok: true, city, from: "network", stats: null, notes: [] };
}

function manualFrames() {
  let time = 0;
  let nextId = 0;
  const queue = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { queue.set(++nextId, callback); return nextId; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => queue.delete(id));
  return (done: () => boolean) => {
    for (let batch = 0; batch < 200 && !done(); batch += 1) {
      act(() => {
        for (let frame = 0; frame < 4 && !done(); frame += 1) {
          time += 100;
          for (const [id, callback] of [...queue]) {
            queue.delete(id);
            callback(time);
          }
        }
      });
    }
    expect(done()).toBe(true);
  };
}

function setup() {
  const framesUntil = manualFrames();
  const loadCity = vi.fn(async (point: LatLon): Promise<LiveCityOutcome> => liveSquare(point));
  const show = vi.fn();
  const createMap = async () => ({ show, destroy: () => undefined });
  const open = () => render(<App loadCity={loadCity} createMap={createMap} />);
  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  const pickChicago = () => fireEvent.click(within(screen.getByRole("group", { name: "Suggested places" })).getByRole("button", { name: chicago.name }));
  const start = async (button = "World Drive") => {
    click(button);
    await screen.findByLabelText("Rendered city", {}, { timeout: 4_000 });
  };
  const crossEast = async () => {
    const before = drawn.current!.match;
    const calls = loadCity.mock.calls.length;
    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp" });
    framesUntil(() => loadCity.mock.calls.length > calls);
    expect(loadCity.mock.calls[calls]?.[0]).toEqual(nextCenter);
    await act(async () => { await loadCity.mock.results[calls]!.value; });
    framesUntil(() => drawn.current!.match !== before);
    fireEvent.keyUp(window, { key: "ArrowUp", code: "ArrowUp" });
    expect(drawn.current!.city.origin).toEqual(nextCenter);
  };
  return { open, click, pickChicago, start, crossEast, loadCity, show };
}

it("WRECK-T30: a drive that entered a new square can be continued there after Leave and after a reload", async () => {
  const before = createProgressStore().state().profile;
  const { open, click, pickChicago, start, crossEast, loadCity } = setup();
  const tab = open();
  pickChicago();
  await start();
  await crossEast();
  // Verify the crossing saved before Leave, so closing a tab can keep it too.
  expect(JSON.parse(localStorage.getItem(checkpointKey)!)).toEqual(checkpoint);
  click("Leave");
  expect(screen.getByText(`Back to the last square your drive from ${chicago.name} reached`)).toBeTruthy();

  const continueHere = async () => {
    loadCity.mockClear();
    await start("Continue World Drive");
    expect(loadCity.mock.calls.map(([point]) => point)).toEqual([nextCenter]);
    expect(drawn.current!.city.origin).toEqual(nextCenter);
    expect(drawn.current!.match.snapshot().vehicles).toMatchObject([{ bot: false }]);
    click("Leave");
    expect(createProgressStore().state().profile).toEqual(before);
  };
  await continueHere();
  tab.unmount();
  loadCity.mockClear();
  open();
  expect(screen.getByRole("button", { name: "Continue World Drive" })).toBeTruthy();
  expect(loadCity).not.toHaveBeenCalled();
  await continueHere();
});

it("WRECK-T30: continuing never moves the picked place, the map or the recent places", async () => {
  const { open, click, pickChicago, start, crossEast, loadCity, show } = setup();
  open();
  pickChicago();
  await start();
  await crossEast();
  click("Leave");
  const history = localStorage.getItem(RECENT_KEY);
  expect(JSON.parse(history!)).toEqual([chicago]);
  await start("Continue World Drive");
  click("Leave");
  await waitFor(() => expect(show).toHaveBeenLastCalledWith(chicago, false));
  expect(localStorage.getItem(RECENT_KEY)).toBe(history);
  expect(screen.getByText("Selected place:").textContent).toContain(chicago.name);
  expect(show.mock.calls.map(([{ lat, lon }]) => ({ lat, lon }))).not.toContainEqual(nextCenter);

  loadCity.mockClear();
  await start();
  expect(loadCity.mock.calls.map(([point]) => point)).toEqual([{ lat: chicago.lat, lon: chicago.lon }]);
});

it("WRECK-T30: no Continue without a crossing or after Forget or a bad save", async () => {
  const { open, click, pickChicago, start, crossEast } = setup();
  const tab = open();
  const expectNoContinue = () => {
    expect(screen.queryByRole("button", { name: "Continue World Drive" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  };
  pickChicago();
  await start();
  click("Leave");
  expectNoContinue();
  expect(localStorage.getItem(checkpointKey)).toBeNull();

  await start();
  await crossEast();
  click("Leave");
  click("Forget last drive");
  expectNoContinue();
  expect(localStorage.getItem(checkpointKey)).toBeNull();

  const setItem = Storage.prototype.setItem;
  const deniedWrite = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (key === checkpointKey) throw new DOMException("Storage denied", "SecurityError");
    setItem.call(this, key, value);
  });
  await start();
  await crossEast();
  click("Leave");
  expect(localStorage.getItem(checkpointKey)).toBeNull();
  expect(screen.getByRole("button", { name: "Continue World Drive" })).toBeTruthy();
  deniedWrite.mockRestore();
  tab.unmount();

  for (const badSave of ["{", '{"name":"Bad point","lat":1e999,"lon":0}', JSON.stringify({ ...checkpoint, lat: 90 })]) {
    localStorage.setItem(checkpointKey, badSave);
    const app = open();
    expectNoContinue();
    app.unmount();
  }
  localStorage.setItem(checkpointKey, JSON.stringify(checkpoint));
  const getItem = Storage.prototype.getItem;
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key) {
    if (key === checkpointKey) throw new DOMException("Storage denied", "SecurityError");
    return getItem.call(this, key);
  });
  open();
  expectNoContinue();
});

it("WRECK-T30: a refused checkpoint square shows its reason and Try again", async () => {
  localStorage.setItem(checkpointKey, JSON.stringify(checkpoint));
  const { open, click, start, loadCity } = setup();
  loadCity.mockResolvedValueOnce({ ok: false, kind: "retryable", reason: "Checkpoint tiles offline", fallback: "pinned-midtown", notes: [] });
  open();
  click("Continue World Drive");
  expect((await screen.findByRole("alert")).textContent).toBe("Checkpoint tiles offline");
  await start("Try again");
  expect(loadCity.mock.calls.map(([point]) => point)).toEqual([nextCenter, nextCenter]);
  click("Leave");
  expect(localStorage.getItem(RECENT_KEY)).toBeNull();
});
