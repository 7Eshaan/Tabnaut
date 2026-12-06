import { defineConfig } from '@playwright/test';

/**
 * Records Tabnaut doing everyday tasks on real websites with a real model
 * (`pnpm showcase`), for the README. Needs the model's API key in the
 * environment (see tests/showcase/record.ts), the network and ffmpeg. Output
 * goes to `media/showcase/`.
 */
export default defineConfig({
  testDir: 'tests/showcase',
  testMatch: /record\.ts$/,
  workers: 1,
  reporter: 'list',
});
