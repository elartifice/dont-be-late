import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts'],
    environment: 'node',
  },
  define: {
    __DBL_CONFIG__: JSON.stringify({
      clientId: 'unit-test',
      clientSecret: '',
      authEndpoint: 'http://127.0.0.1/auth',
      tokenEndpoint: 'http://127.0.0.1/token',
      revokeEndpoint: 'http://127.0.0.1/revoke',
      calendarApiBase: 'http://127.0.0.1/calendar/v3',
      testMode: true,
    }),
  },
});
