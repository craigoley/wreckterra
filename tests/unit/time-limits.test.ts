import { waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SCREEN_WAIT_MS, testTimeLimit } from "./setup/time-limits";

describe("time limits of the unit tests", () => {
  it("a slow but healthy test has 30 seconds on a busy machine", async ({ task }) => {
    expect(task.timeout).toBe(30_000);
    expect(testTimeLimit("/repo/tests/unit/difficulty.test.ts")).toBe(30_000);
    // Longer than Vitest's own 5 s, so this test itself fails when the limit is not applied.
    await new Promise((resolve) => setTimeout(resolve, 5_500));
  });

  it("the city tests keep Vitest's own limit", () => {
    for (const file of ["city-combat", "city-compiler"]) expect(testTimeLimit(`/repo/tests/unit/${file}.test.ts`)).toBeUndefined();
  });

  it("a wait for the screen outlasts Testing Library's own second and ends inside the test's limit", async () => {
    const late = new Promise<void>((resolve) => { setTimeout(() => { document.body.append("late screen"); resolve(); }, 1_500); });
    await waitFor(() => expect(document.body.textContent).toContain("late screen"));
    await late;
    expect(SCREEN_WAIT_MS).toBeLessThan(testTimeLimit("/repo/tests/unit/difficulty.test.ts")!);
  });
});
