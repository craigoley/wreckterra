// @vitest-environment node
import { build } from "vite";
import { expect, it } from "vitest";

it("the built site carries the font licence beside the fonts", async () => {
  const built = await build({ logLevel: "silent", build: { write: false } });
  const { output } = (Array.isArray(built) ? built[0] : built) as { output: { type: string; fileName: string; source?: string | Uint8Array }[] };
  const names = output.map((file) => file.fileName);
  expect(names.filter((name) => name.startsWith("assets/barlow") && name.endsWith(".woff2"))).toHaveLength(5);
  const licence = output.find((file) => file.fileName === "assets/OFL.txt");
  expect(String(licence?.source)).toContain("SIL OPEN FONT LICENSE");
  expect(String(licence?.source)).toContain("Barlow");
}, 30_000);
