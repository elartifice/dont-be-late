/**
 * Values injected by scripts/build.mjs (esbuild `define`). The OAuth client id
 * and secret come from .env at build time, so they never live in source files.
 * The test build points every endpoint at a local mock server.
 */
export interface BuildConfig {
  clientId: string;
  clientSecret: string;
  authEndpoint: string;
  tokenEndpoint: string;
  revokeEndpoint: string;
  /** Base of the Calendar API, without a trailing slash. */
  calendarApiBase: string;
  testMode: boolean;
}

declare const __DBL_CONFIG__: BuildConfig;

export const CONFIG: BuildConfig = __DBL_CONFIG__;
