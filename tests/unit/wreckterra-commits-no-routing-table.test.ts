import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

it("WRECK-T25: Wreckterra commits no routing table of its own", () => {
  const table = resolve(__dirname, "../../.remudero/mounts.yaml");
  expect(
    existsSync(table),
    ".remudero/mounts.yaml must not exist: a committed copy of the routing table goes stale, so change core's table instead",
  ).toBe(false);
});
