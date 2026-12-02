import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "tests/e2e",
  timeout: 15000,
  fullyParallel: true,
  use: {
    browserName: "chromium",
    trace: "retain-on-failure",
    viewport: { width: 1440, height: 980 },
  },
});
