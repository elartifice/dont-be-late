import { DEFAULT_SETTINGS, DEFAULT_SYNC } from './constants';
import type {
  Account,
  Bucket,
  HandledRecord,
  Override,
  PauseUntil,
  Settings,
  SyncStatus,
  TokenRecord,
} from './types';

/**
 * Everything the extension persists, in chrome.storage.local.
 *
 * Only the service worker writes here. UI pages change state by sending a
 * message, and learn about changes through chrome.storage.onChanged.
 */
export interface StoredState {
  accounts: Account[];
  /** Keyed by account id. */
  tokens: Record<string, TokenRecord>;
  settings: Settings;
  /** Keyed by bucketKey(accountId, calendarId). */
  buckets: Record<string, Bucket>;
  /** Keyed by MeetingEvent.key. */
  handled: Record<string, HandledRecord>;
  /** Keyed by MeetingEvent.key. */
  overrides: Record<string, Override>;
  /** Keyed by MeetingEvent.key; value is when the heads-up was shown. */
  headsUpShown: Record<string, number>;
  pauseUntil: PauseUntil;
  sync: SyncStatus;
}

export type StateKey = keyof StoredState;

function defaults(): StoredState {
  return {
    accounts: [],
    tokens: {},
    settings: { ...DEFAULT_SETTINGS },
    buckets: {},
    handled: {},
    overrides: {},
    headsUpShown: {},
    pauseUntil: 0,
    sync: { ...DEFAULT_SYNC },
  };
}

export function bucketKey(accountId: string, calendarId: string): string {
  return `${accountId}::${calendarId}`;
}

/** Reads the given keys, filling in defaults for anything not stored yet. */
export async function load<K extends StateKey>(...keys: K[]): Promise<Pick<StoredState, K>> {
  const stored = (await chrome.storage.local.get(keys)) as Partial<StoredState>;
  const base = defaults();
  const out = {} as Pick<StoredState, K>;
  for (const key of keys) {
    const value = stored[key];
    if (value === undefined) {
      out[key] = base[key];
    } else if (key === 'settings') {
      // Settings added in a later version get their default.
      (out as Pick<StoredState, 'settings'>).settings = { ...DEFAULT_SETTINGS, ...(value as Settings) };
    } else {
      out[key] = value as StoredState[K];
    }
  }
  return out;
}

export async function loadAll(): Promise<StoredState> {
  return load('accounts', 'tokens', 'settings', 'buckets', 'handled', 'overrides', 'headsUpShown', 'pauseUntil', 'sync');
}

export async function save(patch: Partial<StoredState>): Promise<void> {
  await chrome.storage.local.set(patch);
}
