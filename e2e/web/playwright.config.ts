// Playwright config for the web specs. One worker, no retries: a flaky spec
// must be fixed, not retried. Screenshot only on failure; output dir is
// configurable so runs do not collide.
import { defineConfig } from '@playwright/test';
import { WEB_URL } from './support.ts';

// Set by the runner only while it records a batch: the port on which the
// recorder looks at this browser's screen (runner/src/showreporter.ts).
const screenPort = process.env.QA_SHOW_PORT;
// Slow motion for a demo started from the panel; never set in a team run.
const slowMo = Number(process.env.QA_SHOW_SLOWMO) || 0;

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  workers: 1,
  retries: 0,
  timeout: slowMo ? 90000 : 20000,
  expect: { timeout: 5000 },
  use: {
    baseURL: WEB_URL, headless: true, screenshot: 'only-on-failure',
    ...(screenPort ? { launchOptions: { args: [`--remote-debugging-port=${screenPort}`], slowMo } } : {}),
  },
  outputDir: process.env.PW_OUTPUT_DIR ?? '.mock-state/playwright-output',
});
