// @source-text-subject The shipped stylesheet defines which opening text a coarse pointer sees.
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import App from "../../src/App";
import type { LiveCityOutcome } from "../../src/maps/tile-city";

vi.mock("../../src/game/CityScene", () => ({
  CityScene: () => <canvas />,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function renderApp() {
  vi.stubGlobal("WebGL2RenderingContext", class {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ getExtension: () => null } as never);
  const refuse = async (): Promise<LiveCityOutcome> => ({ ok: false, reason: "offline", fallback: "pinned-midtown", notes: [] });
  return render(<App loadCity={refuse} />);
}

it("WRECK-T77: a match opens with the goal and the keys and no phone text", async () => {
  const { container } = renderApp();
  fireEvent.click(screen.getByRole("button", { name: "Play" }));
  fireEvent.click(await screen.findByRole("button", { name: "Play pinned Midtown" }));
  await screen.findByText("Bots left 4/4");

  const hint = container.querySelector(".drive-hint");
  expect(hint?.querySelector(".drive-goal")?.textContent).toBe("Wreck all 4 bots.");
  const keys = hint?.querySelector(".drive-keys")?.textContent;
  expect(keys).toContain("WASD or arrows drive");
  expect(keys).toContain("Click the street for sound");
  expect(hint?.textContent).not.toMatch(/phone|auto gas/i);
});

it("WRECK-T77: a phone is shown the goal and not the keys", () => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(readFileSync("src/styles.css", "utf8"));
  const coarse = [...sheet.cssRules].find((rule): rule is CSSMediaRule =>
    rule instanceof CSSMediaRule && rule.conditionText === "(pointer: coarse)");
  expect(coarse).toBeDefined();
  const rules = [...coarse!.cssRules].filter((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule);
  const styleFor = (selector: string) => rules.find((rule) =>
    rule.selectorText.split(",").some((item) => item.trim() === selector))?.style;

  expect(styleFor(".drive-keys")?.getPropertyValue("display")).toBe("none");
  expect(styleFor(".drive-goal")?.getPropertyValue("display")).not.toBe("none");
  expect(styleFor(".drive-hint:not(:has(.drive-goal))")?.getPropertyValue("display")).toBe("none");
  const hint = styleFor(".drive-hint");
  expect(hint?.getPropertyValue("display")).not.toBe("none");
  expect(hint?.getPropertyValue("top")).toBe("25%");
  expect(hint?.getPropertyValue("bottom")).toBe("auto");
});

it("WRECK-T77: a training run shows no goal line", async () => {
  const { container } = renderApp();
  fireEvent.click(screen.getByRole("button", { name: "Training" }));
  await screen.findByRole("region", { name: "Training checklist" });
  expect(container.querySelector(".drive-goal")).toBeNull();
});
