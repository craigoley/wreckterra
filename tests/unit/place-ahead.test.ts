import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { expect, it, vi } from "vitest";
import App from "../../src/App";
import { roundPoint } from "../../src/maps/city-cache";
import type { CityBuildMessage, CityBuildReply } from "../../src/maps/city-build.worker";
import { buildTileCity } from "../../src/maps/build-tile-city";
import { LIVE_HALF_SIZE_M, type TileSet } from "../../src/maps/tile-city";
import { MIDTOWN } from "../../src/ui/StartScreen";

it("builds the picked place while the player is still on the start screen, and Play joins that build", async () => {
  const messages: unknown[] = [];
  const worker = Object.assign(new EventTarget(), { postMessage: (message: unknown) => { messages.push(message); }, terminate: () => undefined });
  vi.stubGlobal("Worker", vi.fn(function () { return worker; }));
  const createMap = async () => ({ show: () => undefined, destroy: () => undefined });
  try {
    render(createElement(App, { createMap }));
    expect(messages).toEqual([]);
    await vi.waitFor(() => expect(messages).toHaveLength(1), { timeout: 3000 });
    const { id } = messages[0] as CityBuildMessage;
    expect(messages[0]).toEqual({ id, request: { center: roundPoint(MIDTOWN), halfSizeM: LIVE_HALF_SIZE_M }, ahead: true });
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(messages[1]).toEqual({ id, hurry: true });

    const tiles: TileSet = { tileVersion: "v1", tileUrl: "https://tiles.example.test/{z}/{x}/{y}.pbf", retrievedAt: "2026-12-25T00:00:00.000Z", features: [] };
    worker.dispatchEvent(new MessageEvent("message", { data: { id, kind: "done", tileVersion: tiles.tileVersion, built: buildTileCity(tiles, roundPoint(MIDTOWN)) } satisfies CityBuildReply }));
    expect((await screen.findByRole("alert")).textContent).toContain("no drivable roads");
  } finally {
    cleanup();
    vi.unstubAllGlobals();
  }
});

it("plays without late detail and works it out behind the match, once", async () => {
  // The app's worker is made on first use and kept, so this test needs an app of its own.
  vi.resetModules();
  const { default: FreshApp } = await import("../../src/App");
  const at = roundPoint(MIDTOWN);
  const messages: { id: number; ahead?: boolean }[] = [];
  const worker = Object.assign(new EventTarget(), { postMessage: (message: { id: number }) => { messages.push(message); }, terminate: () => undefined });
  vi.stubGlobal("Worker", vi.fn(function () { return worker; }));
  const street = { layer: "transportation" as const, geometry: "LineString" as const, properties: { class: "minor" }, parts: [[[at.lon - 0.002, at.lat], [at.lon, at.lat], [at.lon + 0.002, at.lat]] as [number, number][]] };
  const answer = (id: number, late: boolean): void => {
    const tiles: TileSet = { tileVersion: "v1", tileUrl: "https://tiles.example.test/{z}/{x}/{y}.pbf", retrievedAt: new Date().toISOString(), features: [street], ...(late ? { detailLate: true as const } : {}) };
    worker.dispatchEvent(new MessageEvent("message", { data: { id, kind: "done", tileVersion: "v1", built: buildTileCity(tiles, at) } satisfies CityBuildReply }));
  };
  try {
    render(createElement(FreshApp, { createMap: async () => ({ show: () => undefined, destroy: () => undefined }) }));
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]!.ahead).toBeUndefined();
    answer(messages[0]!.id, true);
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(messages[1]!.ahead).toBe(true);
    answer(messages[1]!.id, false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(messages).toHaveLength(2);
  } finally {
    cleanup();
    vi.unstubAllGlobals();
  }
});

it("sends a favourite's saved spot nowhere before Play, and loads nothing ahead on a phone that saves data", async () => {
  const made = vi.fn();
  vi.stubGlobal("Worker", made);
  localStorage.setItem("wreckterra.favourite-places.v1", JSON.stringify([{ name: "Home", lat: 10, lon: 20 }]));
  const createMap = async () => ({ show: () => undefined, destroy: () => undefined });
  try {
    render(createElement(App, { createMap }));
    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(made).not.toHaveBeenCalled();
    cleanup();
    Object.defineProperty(navigator, "connection", { configurable: true, value: { saveData: true } });
    render(createElement(App, { createMap }));
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(made).not.toHaveBeenCalled();
  } finally {
    cleanup();
    localStorage.clear();
    Reflect.deleteProperty(navigator, "connection");
    vi.unstubAllGlobals();
  }
});

it("looks up the map files once when the player reaches for the search or the map, and names no place", async () => {
  // The app's worker is made on first use and kept, so this test needs an app of its own.
  vi.resetModules();
  const { default: FreshApp } = await import("../../src/App");
  const messages: unknown[] = [];
  vi.stubGlobal("Worker", vi.fn(function () { return Object.assign(new EventTarget(), { postMessage: (message: unknown) => { messages.push(message); }, terminate: () => undefined }); }));
  try {
    render(createElement(FreshApp, { createMap: async () => ({ show: () => undefined, destroy: () => undefined }) }));
    fireEvent.focus(screen.getByLabelText("Search for a place"));
    fireEvent.pointerDown(screen.getByRole("application"));
    expect(messages).toEqual([{ ready: true }]);
    cleanup();
    messages.length = 0;
    vi.resetModules();
    const { default: SavingApp } = await import("../../src/App");
    Object.defineProperty(navigator, "connection", { configurable: true, value: { saveData: true } });
    render(createElement(SavingApp, { createMap: async () => ({ show: () => undefined, destroy: () => undefined }) }));
    fireEvent.focus(screen.getByLabelText("Search for a place"));
    expect(messages).toEqual([]);
  } finally {
    cleanup();
    Reflect.deleteProperty(navigator, "connection");
    vi.unstubAllGlobals();
  }
});
