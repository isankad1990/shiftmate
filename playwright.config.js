// Playwright config for the tablet end-to-end tests. Chromium only, one worker, so the
// fake Apps Script ports and the stored IndexedDB state stay predictable.
'use strict';
const { defineConfig, devices } = require('@playwright/test');

module.exports = defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  timeout: 60 * 1000,
  expect: { timeout: 10 * 1000 },
  use: {
    ...devices['Desktop Chrome'],
    baseURL: 'http://localhost:8800',
    viewport: { width: 1280, height: 800 },     // the Galaxy Tab A11+ in landscape
    deviceScaleFactor: 1,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: {
    command: 'node tests/e2e/static-server.js',
    url: 'http://localhost:8800/index.html',
    reuseExistingServer: !process.env.CI,
    stdout: 'ignore',
  },
});
