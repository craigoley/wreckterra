import { defineConfig, devices } from "@playwright/test";

const url = "http://127.0.0.1:4173";

// Plays whole matches of the built game and writes play-report/. Run it with `npm run play`.
export default defineConfig({
  testDir: "./e2e/play",
  testMatch: /\.play\.ts$/,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  timeout: 420_000,
  reporter: "list",
  globalSetup: "./e2e/play/setup.ts",
  globalTeardown: "./e2e/play/teardown.ts",
  use: { baseURL: url },
  webServer: { command: "npm run build && npm run preview -- --port 4173 --strictPort", url, reuseExistingServer: !process.env.CI, timeout: 120_000 },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
