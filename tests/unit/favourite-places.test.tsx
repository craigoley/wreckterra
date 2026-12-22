import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import App from "../../src/App";
import type { LiveCityOutcome } from "../../src/maps/tile-city";
import { NOMINATIM_ATTRIBUTION, type PlaceSearch } from "../../src/ui/place-search";
import { FAVOURITE_KEY, MAX_FAVOURITES, readFavouritePlaces, type MapFactory } from "../../src/ui/StartScreen";

afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function fakeMap() {
  let tap: ((point: { lat: number; lon: number }) => void) | null = null;
  const created = vi.fn();
  const factory: MapFactory = async (_element, options) => {
    created();
    tap = options.onPick;
    return { show: () => undefined, destroy: () => undefined };
  };
  return { factory, ready: () => created.mock.calls.length > 0, tap: (point: { lat: number; lon: number }) => { act(() => { tap?.(point); }); } };
}

const search: PlaceSearch = { attribution: NOMINATIM_ATTRIBUTION, search: async () => ({ ok: true as const, places: [] }) };
const never = () => new Promise<LiveCityOutcome>(() => undefined);

async function open(loadCity: () => Promise<LiveCityOutcome> = never) {
  const map = fakeMap();
  const load = vi.fn(loadCity);
  const view = render(<App loadCity={load} search={search} createMap={map.factory} />);
  await waitFor(() => expect(map.ready()).toBe(true));
  return { map, load, view };
}

const star = () => screen.getByRole("button", { name: /^Favourite / });
const favouriteChips = () => {
  const group = screen.queryByRole("group", { name: "Favourite places" });
  return group ? within(group).getAllByRole("button").map((b) => b.textContent) : [];
};

describe("favourite places", () => {
  it("WRECK-T22: favourites stay on the device and never start a match", async () => {
    const fetched = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetched);
    const { map, load, view } = await open();
    expect(favouriteChips()).toEqual([]);

    // Starring the selected place adds it, in storage and on screen; the star only toggles.
    fireEvent.click(screen.getByRole("button", { name: "The Loop, Chicago" }));
    fireEvent.click(star());
    expect(favouriteChips()).toEqual(["The Loop, Chicago"]);
    expect(star().getAttribute("aria-pressed")).toBe("true");
    expect(readFavouritePlaces(localStorage).map((p) => p.name)).toEqual(["The Loop, Chicago"]);

    // It survives a fresh mount reading from storage.
    view.unmount();
    const again = await open();
    expect(favouriteChips()).toEqual(["The Loop, Chicago"]);

    // A favourite chip only picks the place: nothing loads, no match starts, no request is made.
    fireEvent.click(screen.getByRole("button", { name: "Shibuya, Tokyo" }));
    fireEvent.click(within(screen.getByRole("group", { name: "Favourite places" })).getByRole("button", { name: "The Loop, Chicago" }));
    expect(screen.getByText("The Loop, Chicago", { selector: "strong" })).toBeTruthy();
    expect(again.load).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Combat city")).toBeNull();
    expect(screen.getByRole("region", { name: "Start screen" })).toBeTruthy();
    expect(fetched).not.toHaveBeenCalled();

    // Unstarring removes it from the list and from storage.
    fireEvent.click(star());
    expect(favouriteChips()).toEqual([]);
    expect(readFavouritePlaces(localStorage)).toEqual([]);

    // The list is capped at twelve, newest first, one per spot.
    for (let i = 0; i < MAX_FAVOURITES + 3; i += 1) {
      again.map.tap({ lat: 10 + i, lon: 20 + i });
      fireEvent.click(star());
    }
    expect(favouriteChips()).toHaveLength(MAX_FAVOURITES);
    expect(favouriteChips()[0]).toContain("(24.0000, 34.0000)");
    expect(JSON.parse(localStorage.getItem(FAVOURITE_KEY)!)).toHaveLength(MAX_FAVOURITES);
    expect(again.load).not.toHaveBeenCalled();
  });

  it("WRECK-T22: unreadable or unwritable storage keeps the screen working", async () => {
    localStorage.setItem(FAVOURITE_KEY, "{not json");
    const { map } = await open();
    expect(favouriteChips()).toEqual([]);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
    map.tap({ lat: 48.8584, lon: 2.2945 });
    fireEvent.click(star());
    // The write failed, yet the list holds for the session.
    expect(favouriteChips()).toEqual(["Dropped pin (48.8584, 2.2945)"]);
  });

  it("WRECK-T22: the refused screen offers Try again only for a retryable failure", async () => {
    const outcome = (kind: "retryable" | "unsupported"): LiveCityOutcome => ({ ok: false, reason: `a ${kind} failure`, kind, fallback: "pinned-midtown", notes: [] });
    const opened = await open(async () => outcome("unsupported"));
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    await screen.findByText("a unsupported failure");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("button", { name: "Choose another place" })).toBeTruthy();
    cleanup();

    const retryable = await open(async () => outcome("retryable"));
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    await screen.findByText("a retryable failure");
    expect(retryable.load).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(retryable.load).toHaveBeenCalledTimes(2));
    await screen.findByText("a retryable failure");
    expect(opened.load).toHaveBeenCalledTimes(1);
  });
});
