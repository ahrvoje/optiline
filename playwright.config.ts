import { defineConfig } from "@playwright/test";

/**
 * Playwright configuration.
 *
 * - Runs against installed stable Chrome via `channel: "chrome"`. Run
 *   `npx playwright install chrome` once; it registers the installed
 *   stable browser, no download.
 * - The web server is the Vite preview of a fresh build.
 * - Default viewport 1440x900; a spec that needs another size sets it.
 */

const BASE_URL = "http://localhost:4173";

// Chrome GPU flags for headless runs (canvas acceleration through ANGLE/D3D11).
const GPU_ARGS = [
  "--enable-gpu",
  "--use-angle=d3d11",
];

export default defineConfig({
  testDir: "tests/e2e",
  // The specs run real solves and share IndexedDB state; run serially.
  fullyParallel: false,
  workers: 1,
  retries: 0,
  // Generous default: several specs run a real optimization.
  timeout: 240_000,
  expect: {
    timeout: 15_000,
  },
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: BASE_URL,
    channel: "chrome",
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    launchOptions: { args: GPU_ARGS },
  },
  webServer: {
    command: "npm run build && npm run preview",
    url: BASE_URL,
    reuseExistingServer: !process.env["CI"],
    timeout: 300_000,
  },
  projects: [
    { name: "desktop" },
  ],
});
