import { defineConfig } from "@playwright/test";

// Visual capture of the browser-mock UI (see src/mocks). Screenshots land in tests/visual/__out__
// and are scored by scripts/visual-compare.py against docs/06 §5.1.
// PW_CHROMIUM_PATH lets a machine reuse an already-installed Chromium instead of downloading one.
export default defineConfig({
  // tests/visual: screenshot capture; tests/e2e: behaviour regressions (docs/06 §5.3).
  testDir: "tests",
  testMatch: "**/*.spec.ts",
  timeout: 120_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: "http://localhost:1430",
    viewport: { width: 1347, height: 932 },
    deviceScaleFactor: 1,
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
    launchOptions: process.env.PW_CHROMIUM_PATH ? { executablePath: process.env.PW_CHROMIUM_PATH } : {},
  },
  webServer: {
    command: "pnpm dev:mock",
    port: 1430,
    reuseExistingServer: true,
    timeout: 60_000,
  },
});
