import { defineConfig } from '@playwright/test';

/**
 * The evaluation suite: real models drive the eval build (`pnpm build:eval`)
 * through tasks on the fixture site, graded by code. Opt-in and never in CI,
 * because it needs models (and usually costs money). See tests/eval.
 *
 *   TABNAUT_EVAL_MODELS=ollama:qwen3:8b pnpm eval
 */
// One ID for the whole run; workers inherit it.
process.env.TABNAUT_EVAL_RUN ??= new Date().toISOString().slice(0, 19).replace(/:/g, '-');

export default defineConfig({
  testDir: 'tests/eval',
  // Each test starts a fresh browser and waits on a real model.
  workers: 1,
  retries: 0,
  timeout: 10 * 60_000,
  reporter: 'list',
  globalTeardown: './tests/eval/global-teardown.ts',
  projects: [
    { name: 'eval-chromium', testMatch: /eval-chromium\.spec\.ts$/ },
    { name: 'eval-firefox', testMatch: /eval-firefox\.spec\.ts$/ },
  ],
});
