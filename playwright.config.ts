import { defineConfig } from "@playwright/test";
import { APP_ORIGIN } from "./tests/e2e/support/ports";

// All cases share one app (`pnpm dev`, or `pnpm start` with PSWRSH_TEST_APP=start), but every
// test runs as its own fresh account with its own dummy SSH server on a free port, so tests run
// in parallel. The plaintext scan has to see what every other case wrote, so it is its own
// project that starts only after the rest have finished.
const workers = process.env.PSWRSH_TEST_WORKERS ?? (process.env.CI ? "6" : "50%");

export default defineConfig({
  testDir: "tests/e2e",
  outputDir: "tests/.artifacts/results",
  globalSetup: "./tests/e2e/global-setup.ts",
  workers: /^\d+$/.test(workers) ? Number(workers) : workers,
  fullyParallel: true,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [["list"], ["json", { outputFile: "tests/.artifacts/report.json" }]],
  use: {
    baseURL: APP_ORIGIN,
    viewport: { width: 1280, height: 800 },
    // Traces and videos would record the fake secrets the plaintext scan looks for.
    trace: "off",
    video: "off",
    screenshot: "off",
  },
  projects: [
    // A teardown project runs after "app" even when some of its cases fail.
    { name: "app", testIgnore: /zz-plaintext-on-disk\.spec\.ts/, teardown: "plaintext-scan" },
    { name: "plaintext-scan", testMatch: /zz-plaintext-on-disk\.spec\.ts/ },
  ],
});
