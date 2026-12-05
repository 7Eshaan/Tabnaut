import { defineConfig } from '@playwright/test';

/**
 * Records the README demo and the store screenshots (`pnpm media`), with the
 * e2e build and the scripted mock model, so the pictures are repeatable.
 * Needs ffmpeg on the PATH. Output goes to `media/`.
 */
export default defineConfig({
  testDir: 'tests/media',
  testMatch: /capture\.ts$/,
  timeout: 180_000,
  workers: 1,
  reporter: 'list',
});
