import { defineConfig } from '@playwright/test';

// The tests launch Chromium themselves (an extension needs a persistent
// context), so there are no browser projects here. One worker: every test
// shares the mock Google server's port.
export default defineConfig({
  testDir: 'tests/e2e',
  testMatch: '**/*.spec.ts',
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  retries: 0,
  reporter: [['list']],
});
