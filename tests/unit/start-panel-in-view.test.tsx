import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import App from "../../src/App";
import type { LiveCityOutcome } from "../../src/maps/tile-city";
import type { MapFactory } from "../../src/ui/StartScreen";

const original = Element.prototype.scrollIntoView;
afterEach(() => {
  cleanup();
  localStorage.clear();
  Element.prototype.scrollIntoView = original;
});

function stubScroll() {
  const spy = vi.fn();
  Element.prototype.scrollIntoView = spy as unknown as typeof Element.prototype.scrollIntoView;
  return spy;
}

async function open(loadCity: (point: { lat: number; lon: number }, report: (message: string) => void) => Promise<LiveCityOutcome>) {
  const created = vi.fn();
  const factory: MapFactory = async () => {
    created();
    return { show: () => undefined, destroy: () => undefined };
  };
  const search = { attribution: "", search: vi.fn(async () => ({ ok: true as const, places: [] })) };
  render(<App loadCity={vi.fn(loadCity)} search={search} createMap={factory} />);
  await waitFor(() => expect(created).toHaveBeenCalled());
}

describe("start panel in view", () => {
  it("WRECK-T53: pressing Play brings the Building panel into view and focuses its heading", async () => {
    const spy = stubScroll();
    let report: (message: string) => void = () => undefined;
    await open((_point, say) => { report = say; return new Promise<LiveCityOutcome>(() => undefined); });
    expect(spy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    const panel = screen.getByRole("region", { name: "Loading the city" });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.contexts[0]).toBe(panel);
    expect(document.activeElement).toBe(panel.querySelector("h2"));
    expect(document.activeElement?.textContent).toMatch(/^Building /);

    act(() => { report("Fetching the map…"); });
    expect(screen.getByText("Fetching the map…")).toBeTruthy();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("WRECK-T53: a failed load brings the Could not load panel into view and focuses its heading", async () => {
    const spy = stubScroll();
    const failure: LiveCityOutcome = { ok: false, kind: "retryable", reason: "The live map tiles could not be fetched (offline).", fallback: "pinned-midtown", notes: [] };
    await open(async () => failure);

    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    const panel = await screen.findByRole("region", { name: "Place refused" });
    expect(spy.mock.contexts.at(-1)).toBe(panel);
    const heading = panel.querySelector("h2");
    expect(heading?.textContent).toMatch(/^Could not load /);
    expect(document.activeElement).toBe(heading);
  });
});
