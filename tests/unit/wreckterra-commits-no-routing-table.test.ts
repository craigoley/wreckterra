import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

// A fleet worker reads its model table from the checkout it works in before it reads core's. A copy
// committed here is refreshed by nobody, so it silently holds this repository on old models.
it("WRECK-T25: Wreckterra commits no routing table of its own", () => {
  expect(
    existsSync(resolve(process.cwd(), ".remudero/mounts.yaml")),
    "delete .remudero/mounts.yaml: a copy goes stale. Change core's table instead.",
  ).toBe(false);
});
