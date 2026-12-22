import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import App from "../../src/App";
import type { LatLon } from "../../src/maps/city-cache";
import type { LiveCityOutcome } from "../../src/maps/tile-city";
import type { MapFactory } from "../../src/ui/StartScreen";

const key = "wreckterra.favourite-places.v1";
const favouriteGroup = () => screen.getByRole("group", { name: "Favourite places" });
const star = () => screen.getByRole("button", { name: "Favourite selected place" });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function mapPicker() {
  const show = vi.fn();
  let onPick: (point: LatLon) => void;
  const factory = vi.fn<MapFactory>(async (_host, options) => {
    onPick = options.onPick;
    return { show, destroy: vi.fn() };
  });
  return { factory, show, tap: (point: LatLon) => act(() => onPick(point)) };
}

it("WRECK-T22: favourites stay on the device and never start a match", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const loadCity = vi.fn(() => new Promise<LiveCityOutcome>(() => undefined));
  const map = mapPicker();
  const open = () => render(<App createMap={map.factory} loadCity={loadCity} />);
  open();
  await waitFor(() => expect(map.show).toHaveBeenCalled());

  for (let i = 1; i <= 13; i += 1) {
    map.tap({ lat: i, lon: i });
    fireEvent.click(star());
  }
  const chips = within(favouriteGroup()).getAllByRole("button");
  expect(chips).toHaveLength(12);
  expect(chips.map((chip) => chip.textContent)).toEqual(Array.from({ length: 12 }, (_, i) =>
    `Dropped pin (${13 - i}.0000, ${13 - i}.0000)`));
  expect(star().getAttribute("aria-pressed")).toBe("true");
  expect(JSON.parse(localStorage.getItem(key) ?? "[]")).toHaveLength(12);

  cleanup();
  const start = open();
  await waitFor(() => expect(map.factory).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(map.show).toHaveBeenLastCalledWith(expect.objectContaining({ lat: 40.758 }), false));
  map.show.mockClear();
  fireEvent.click(within(favouriteGroup()).getByRole("button", { name: "Dropped pin (13.0000, 13.0000)" }));
  expect(screen.getByText("Dropped pin (13.0000, 13.0000)", { selector: "strong" })).toBeTruthy();
  expect(star().getAttribute("aria-pressed")).toBe("true");
  expect(map.show).not.toHaveBeenCalled();
  expect(map.factory).toHaveBeenCalledTimes(2);
  expect(loadCity).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(screen.queryByLabelText("Combat city")).toBeNull();

  fireEvent.click(star());
  expect(star().getAttribute("aria-pressed")).toBe("false");
  expect(within(favouriteGroup()).getAllByRole("button")).toHaveLength(11);
  expect(JSON.parse(localStorage.getItem(key) ?? "[]")).toHaveLength(11);
  start.unmount();
  const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("storage denied"); });
  const blocked = open();
  expect(screen.queryByRole("group", { name: "Favourite places" })).toBeNull();
  blocked.unmount();
  read.mockRestore();

  localStorage.setItem(key, "{bad JSON");
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("storage full"); });
  open();
  expect(screen.queryByRole("group", { name: "Favourite places" })).toBeNull();
  fireEvent.click(star());
  expect(within(favouriteGroup()).getByRole("button", { name: "Midtown Manhattan, New York" })).toBeTruthy();
  expect(localStorage.getItem(key)).toBe("{bad JSON");
});

it("WRECK-T22: the refused screen offers Try again only for a retryable failure", async () => {
  const index = "https://tiles.openfreemap.org/planet";
  let online = false;
  const fetch = vi.fn(async (url: string) => {
    if (url === index) {
      return online
        ? Response.json({ tiles: ["https://example.test/test/{z}/{x}/{y}.pbf"] })
        : new Response(null, { status: 503 });
    }
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal("fetch", fetch);
  render(<App createMap={mapPicker().factory} />);
  fireEvent.click(screen.getByRole("button", { name: "Shibuya, Tokyo" }));
  fireEvent.click(screen.getByRole("button", { name: "Play" }));
  expect((await screen.findByRole("alert")).textContent).toContain("HTTP 503");
  expect(screen.getByRole("button", { name: "Play pinned Shibuya, Tokyo" })).toBeTruthy();

  const attempts = fetch.mock.calls.length;
  online = true;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(screen.getByRole("region", { name: "Loading the city" }).textContent).toContain("Shibuya, Tokyo");
  expect((await screen.findByRole("alert")).textContent).toContain("no drivable roads");
  expect(fetch.mock.calls.slice(attempts).map(([url]) => url)).toContain(index);
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(screen.getByRole("button", { name: "Play pinned Shibuya, Tokyo" })).toBeTruthy();
  expect(screen.queryByLabelText("Combat city")).toBeNull();
});

it("rejoins the same favourite's build after Cancel and Play", async () => {
  const place = { lat: 48.8584, lon: 2.2945, name: "Eiffel Tower" };
  localStorage.setItem(key, JSON.stringify([place]));
  let report!: (message: string) => void;
  let finish!: (value: LiveCityOutcome) => void;
  const loadCity = vi.fn((_point: LatLon, progress: (message: string) => void) => {
    report = progress;
    return new Promise<LiveCityOutcome>((resolve) => { finish = resolve; });
  });
  const map = mapPicker();
  render(<App createMap={map.factory} loadCity={loadCity} />);
  fireEvent.click(within(favouriteGroup()).getByRole("button", { name: place.name }));
  fireEvent.click(screen.getByRole("button", { name: "Play" }));
  expect(loadCity).toHaveBeenCalledWith({ lat: place.lat, lon: place.lon }, expect.any(Function));
  act(() => report("Fetching streets"));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  act(() => report("Building roads"));
  expect(screen.getByRole("region", { name: "Start screen" })).toBeTruthy();
  await waitFor(() => expect(map.show).toHaveBeenLastCalledWith(expect.objectContaining({ lat: 40.758 }), false));
  expect(map.factory.mock.lastCall?.[1].center.lat).toBe(40.758);
  fireEvent.click(screen.getByRole("button", { name: "Play" }));
  expect(loadCity).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("status").textContent).toBe("Building roads");
  act(() => finish({ ok: false, reason: "No roads", fallback: "pinned-midtown", notes: [] }));
  expect((await screen.findByRole("alert")).textContent).toBe("No roads");
});
