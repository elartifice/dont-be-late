import { defineConfig } from '@playwright/test';

// Takes the README screenshots (npm run screenshots). Kept apart from
// playwright.config.ts so that `npm test` never rewrites the images.
export default defineConfig({
  testDir: 'tests/screenshots',
  testMatch: '**/*.spec.ts',
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  retries: 0,
  reporter: [['list']],
});
