// Playwright config for the web specs. One worker, no retries: a flaky spec
// must be fixed, not retried. Screenshot only on failure; output dir is
// configurable so runs do not collide.
import { defineConfig } from '@playwright/test';
import { WEB_URL } from './support.ts';

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  workers: 1,
  retries: 0,
  timeout: 20000,
  expect: { timeout: 5000 },
  use: { baseURL: WEB_URL, headless: true, screenshot: 'only-on-failure' },
  outputDir: process.env.PW_OUTPUT_DIR ?? '.mock-state/playwright-output',
});
