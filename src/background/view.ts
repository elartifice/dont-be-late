import { mergeBuckets } from '../core/merge';
import { isPaused, toViewEvents } from '../core/policy';
import { CONFIG } from '../shared/config';
import { load } from '../shared/storage';
import type { ViewState } from '../shared/types';
import { redirectUri } from './auth';

const CLIENT_ID_HINT_LENGTH = 12;

/** Everything a UI page needs, in one snapshot. Tokens are never read here. */
export async function buildView(): Promise<ViewState> {
  const state = await load('accounts', 'settings', 'buckets', 'handled', 'overrides', 'pauseUntil', 'sync');
  const now = Date.now();
  return {
    now,
    configured: CONFIG.clientId !== '',
    redirectUri: redirectUri(),
    clientIdHint: CONFIG.clientId ? `${CONFIG.clientId.slice(0, CLIENT_ID_HINT_LENGTH)}…` : '',
    accounts: state.accounts,
    settings: state.settings,
    events: toViewEvents({
      events: mergeBuckets(Object.values(state.buckets), state.accounts),
      settings: state.settings,
      overrides: state.overrides,
      handled: state.handled,
      pauseUntil: state.pauseUntil,
      now,
    }),
    // A timed pause that has run out is simply "not paused" to the UI.
    pauseUntil: isPaused(state.pauseUntil, now) ? state.pauseUntil : 0,
    sync: state.sync,
  };
}
