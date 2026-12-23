import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import App from "../../src/App";
afterEach(cleanup);
describe("repository starter", () => {
  it("exposes the garage and portfolio link", () => {
    render(<App />);
    expect(screen.getByRole("link", { name: /OleyArcade/ }).getAttribute("href")).toBe("https://www.oleyarcade.com/");
    expect(screen.getByRole("group", { name: "Choose a vehicle" })).toBeTruthy();
  });
  it("WRECK-T31: the start page says the game is playable and names no prototype", () => {
    const { container } = render(<App />);
    expect(screen.getByText("Every real place is an arena.")).toBeTruthy();
    expect(container.querySelector(".edition")?.textContent).toBe("Pick a place");
    expect(container.textContent).not.toMatch(/in development|Garage preview|preview the original/);
    expect(screen.getByRole("link", { name: /OleyArcade/ }).getAttribute("href")).toBe("https://www.oleyarcade.com/");
  });
  it("updates the visible vehicle and accessible selection together", () => {
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: /Rivet/ }));
    expect(screen.getByRole("button", { name: /Rivet/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: /Switchback/ }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("img", { name: "Rivet vehicle preview" })).toBeTruthy();
    expect(screen.getByText("5 / 5")).toBeTruthy();
  });
});
