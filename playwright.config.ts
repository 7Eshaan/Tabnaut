import { defineConfig } from '@playwright/test';

/**
 * End-to-end tests load the built extensions (`pnpm build:all`) into real
 * browsers. Chromium is driven by Playwright; Firefox by Selenium over
 * WebDriver BiDi, because Playwright cannot load extensions into Firefox.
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
  ],
});
