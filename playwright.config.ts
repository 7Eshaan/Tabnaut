import { defineConfig } from '@playwright/test';

/**
 * End-to-end tests load the e2e builds (`pnpm build:e2e`) into real browsers.
 * Chromium is driven by Playwright; Firefox by Selenium over WebDriver BiDi,
 * because Playwright cannot load extensions into Firefox.
 *
 * The perception projects run the built page reader and page actions in plain
 * Chromium and Firefox pages (no extension), against the fixture site.
 */
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 60_000,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  // Each test starts its own browser with the extension loaded.
  workers: 1,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  projects: [
    { name: 'chromium', testMatch: /chromium\.spec\.ts$/ },
    { name: 'firefox', testMatch: /firefox\.spec\.ts$/ },
    {
      name: 'perception-chromium',
      testMatch: /(perception|actions)\.spec\.ts$/,
      use: { browserName: 'chromium' },
    },
    {
      name: 'perception-firefox',
      testMatch: /(perception|actions)\.spec\.ts$/,
      use: { browserName: 'firefox' },
    },
    // Live public pages; opt-in with `pnpm measure:pages`.
    ...(process.env.TABNAUT_REAL_WORLD
      ? [
          {
            name: 'real-world',
            testDir: 'tests/real-world',
            testMatch: /real-world\.spec\.ts$/,
            use: { browserName: 'chromium' as const },
          },
        ]
      : []),
  ],
});
