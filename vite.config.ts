import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
export default defineConfig({
  plugins: [react()],
  test: { environment: "jsdom", include: ["tests/unit/**/*.test.{ts,tsx}"], passWithNoTests: false,
    // The fleet runs these tests on a shared, busy machine, where a test that takes 1.4 s alone went past Vitest's 5 s default.
    testTimeout: 30_000,
    coverage: { provider: "v8", include: ["src/App.tsx", "src/game/VehicleScene.tsx", "src/sim/**/*.ts"], reporter: ["text", "json-summary", "lcov"] } },
});
