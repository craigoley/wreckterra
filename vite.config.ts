import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";

/** The fonts' licence asks to travel with every copy of the fonts, so the build puts it beside them. */
const fontLicence = () => ({
  name: "font-licence",
  apply: "build" as const,
  generateBundle(this: { emitFile(file: { type: "asset"; fileName: string; source: string }): string }) {
    this.emitFile({ type: "asset", fileName: "assets/OFL.txt", source: readFileSync(new URL("./src/fonts/OFL.txt", import.meta.url), "utf8") });
  },
});

export default defineConfig({
  plugins: [react(), fontLicence()],
  test: { environment: "jsdom", include: ["tests/unit/**/*.test.{ts,tsx}"], passWithNoTests: false,
    setupFiles: ["./tests/unit/setup/apply-time-limits.ts"],
    coverage: { provider: "v8", include: ["src/App.tsx", "src/game/VehicleScene.tsx", "src/sim/**/*.ts"], reporter: ["text", "json-summary", "lcov"] } },
});
