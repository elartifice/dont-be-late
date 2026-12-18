import { normalizeEvent, sortCalendars, toCalendarInfo } from '../core/normalize';
import { BUCKET_MAX_AGE_MS, HANDLED_RETENTION_MS, TEST_ACCOUNT_ID } from '../shared/constants';
import { bucketKey, load, save } from '../shared/storage';
import type {
  Account,
  Bucket,
  CalendarInfo,
  GCalCalendarListEntry,
  MeetingEvent,
  SyncStatus,
} from '../shared/types';
import { AuthError, describe } from './errors';
import { listCalendars, listEvents } from './google-api';
import { withLock } from './lock';
import * as log from './log';
import { runScheduler } from './scheduler';

/** What one account's fetch produced. Applied to stored state afterwards, under the lock. */
interface AccountOutcome {
  /** The calendar list, when it could be fetched. */
  entries?: GCalCalendarListEntry[];
  /** One bucket per calendar whose events were fetched. */
  buckets: Bucket[];
  /** Why the account counts as failed in this sync. Absent on success. */
  failure?: string;
  /** The failure is a lost sign-in, which auth.ts has already recorded on the account. */
  needsReconnect?: boolean;
}

/** Turns Google's calendar list into ours, keeping each known calendar's on/off choice. */
function mergeCalendars(entries: GCalCalendarListEntry[], previous: CalendarInfo[]): CalendarInfo[] {
  const known = new Map(previous.map((calendar) => [calendar.id, calendar]));
  const merged: CalendarInfo[] = [];
  for (const entry of entries) {
    const info = toCalendarInfo(entry, entry.id ? known.get(entry.id) : undefined);
    if (info) merged.push(info);
  }
  return sortCalendars(merged);
}

// ---------------------------------------------------------------------------
// Fetching (no lock held)
// ---------------------------------------------------------------------------

async function fetchBucket(account: Account, calendar: CalendarInfo): Promise<Bucket> {
  const raw = await listEvents(account.id, calendar.id, Date.now());
  const events: MeetingEvent[] = [];
  for (const item of raw) {
    const event = normalizeEvent(item, { account, calendar });
    if (event) events.push(event);
  }
  return { accountId: account.id, calendarId: calendar.id, fetchedAt: Date.now(), events };
}

/** Never throws: whatever went wrong is described in the outcome. */
async function fetchAccount(account: Account): Promise<AccountOutcome> {
  const outcome: AccountOutcome = { buckets: [] };
  try {
    outcome.entries = await listCalendars(account.id);
    const watched = mergeCalendars(outcome.entries, account.calendars).filter((calendar) => calendar.enabled);
    const results = await Promise.allSettled(watched.map((calendar) => fetchBucket(account, calendar)));

    const errors: unknown[] = [];
    for (const result of results) {
      if (result.status === 'fulfilled') outcome.buckets.push(result.value);
      else errors.push(result.reason);
    }
    // A lost sign-in fails the account even if some calendars got through
    // first. Otherwise the account only fails when no calendar could be read.
    const fatal =
      errors.find((err) => err instanceof AuthError) ?? (errors.length === watched.length ? errors[0] : undefined);
    if (fatal !== undefined) throw fatal;
    if (errors.length > 0) {
      const what = `${errors.length} of ${watched.length} calendars of ${account.email} could not be read`;
      log.warn(what, describe(errors[0]));
    }
  } catch (err) {
    outcome.failure = describe(err);
    outcome.needsReconnect = err instanceof AuthError;
  }
  return outcome;
}

// ---------------------------------------------------------------------------
// Applying (under the lock, against freshly read state)
// ---------------------------------------------------------------------------

/** `account` is the stored one, so a calendar toggled during the sync keeps its new setting. */
function applyAccount(account: Account, outcome: AccountOutcome | undefined, now: number): Account {
  if (!outcome) return account;
  const next: Account = { ...account };
  if (outcome.entries) next.calendars = mergeCalendars(outcome.entries, account.calendars);
  // Only a new sign-in clears needs_reconnect, and auth.ts is the one that sets it.
  if (account.status === 'needs_reconnect' || outcome.needsReconnect) return next;
  if (outcome.failure === undefined) {
    next.status = 'ok';
    next.lastSyncAt = now;
    delete next.lastError;
  } else {
    next.status = 'error';
    next.lastError = outcome.failure;
  }
  return next;
}

/**
 * Keeps cached buckets of calendars that are still watched (a failed fetch must
 * not lose them) until they are too old to trust, drops everything else, then
 * lays the freshly fetched buckets on top. Buckets fetched for an account that
 * was removed or a calendar that was switched off during the sync are discarded.
 */
function nextBuckets(
  stored: Record<string, Bucket>,
  accounts: Account[],
  outcomes: Map<string, AccountOutcome>,
  now: number,
): Record<string, Bucket> {
  const watched = new Set<string>();
  for (const account of accounts) {
    for (const calendar of account.calendars) {
      if (calendar.enabled) watched.add(bucketKey(account.id, calendar.id));
    }
  }

  const next: Record<string, Bucket> = {};
  for (const bucket of Object.values(stored)) {
    const key = bucketKey(bucket.accountId, bucket.calendarId);
    const keep =
      bucket.accountId === TEST_ACCOUNT_ID
        ? bucket.events.some((event) => event.endMs > now)
        : watched.has(key) && now - bucket.fetchedAt <= BUCKET_MAX_AGE_MS;
    if (keep) next[key] = bucket;
  }
  for (const outcome of outcomes.values()) {
    for (const bucket of outcome.buckets) {
      const key = bucketKey(bucket.accountId, bucket.calendarId);
      if (watched.has(key)) next[key] = bucket;
    }
  }
  return next;
}

/** The start time at the end of a MeetingEvent.key (`<iCalUID>|<startMs>`). */
function occurrenceStart(key: string): number {
  return Number(key.slice(key.lastIndexOf('|') + 1));
}

function pruneByStart<T>(records: Record<string, T>, cutoff: number): Record<string, T> {
  return Object.fromEntries(Object.entries(records).filter(([key]) => occurrenceStart(key) >= cutoff));
}

/**
 * `lastSyncAt` only moves when something was fetched. When every account
 * failed it stays put, so the next tick tries again instead of waiting out
 * the whole sync interval (think of a laptop that woke up before its Wi-Fi).
 */
function nextStatus(previous: SyncStatus, outcomes: AccountOutcome[], now: number): SyncStatus {
  // No account yet, or none that can be read: nothing was synced, so nothing is claimed.
  if (outcomes.length === 0) return { inProgress: false, lastSyncAt: previous.lastSyncAt };
  const failures = outcomes.filter((outcome) => outcome.failure !== undefined);
  if (failures.length === outcomes.length) {
    return { inProgress: false, lastSyncAt: previous.lastSyncAt, lastError: failures[0]?.failure ?? 'Sync failed.' };
  }
  return { inProgress: false, lastSyncAt: now };
}

function begin(): Promise<Account[]> {
  return withLock(async () => {
    const { accounts, sync } = await load('accounts', 'sync');
    await save({ sync: { ...sync, inProgress: true } });
    return accounts;
  });
}

function finish(outcomes: Map<string, AccountOutcome>): Promise<void> {
  return withLock(async () => {
    const state = await load('accounts', 'buckets', 'handled', 'overrides', 'headsUpShown', 'sync');
    const now = Date.now();
    const cutoff = now - HANDLED_RETENTION_MS;
    const accounts = state.accounts.map((account) => applyAccount(account, outcomes.get(account.id), now));
    // Accounts removed during the sync no longer count, for good or bad.
    const current = state.accounts.flatMap((account) => outcomes.get(account.id) ?? []);
    const sync = nextStatus(state.sync, current, now);

    await save({
      accounts,
      buckets: nextBuckets(state.buckets, accounts, outcomes, now),
      handled: Object.fromEntries(Object.entries(state.handled).filter(([, record]) => record.at >= cutoff)),
      overrides: pruneByStart(state.overrides, cutoff),
      headsUpShown: pruneByStart(state.headsUpShown, cutoff),
      sync,
    });

    const failed = current.filter((outcome) => outcome.failure !== undefined);
    if (failed.length > 0) {
      log.warn(`Sync: ${failed.length} of ${current.length} accounts could not be read`, failed[0]?.failure);
    } else {
      log.info(`Synced ${current.length} ${current.length === 1 ? 'account' : 'accounts'}`);
    }
  });
}

/** Clears a leftover `inProgress`: from a worker killed mid-sync, or a sync that broke. */
export function clearSyncFlag(): Promise<void> {
  return withLock(async () => {
    const { sync } = await load('sync');
    if (sync.inProgress) await save({ sync: { ...sync, inProgress: false } });
  });
}

async function syncOnce(): Promise<void> {
  try {
    const accounts = (await begin()).filter((account) => account.status !== 'needs_reconnect');
    const outcomes = new Map<string, AccountOutcome>();
    await Promise.all(
      accounts.map(async (account) => {
        outcomes.set(account.id, await fetchAccount(account));
      }),
    );
    await finish(outcomes);
  } catch (err) {
    log.error('Sync broke off', describe(err));
    await clearSyncFlag().catch(() => undefined);
  } finally {
    // New events need alarms, removed ones must lose theirs, and the badge may have changed.
    await runScheduler();
  }
}

let running: Promise<void> | undefined;
let queued: Promise<void> | undefined;

/** Fetches calendars and events of every account. A call during a sync joins that sync. */
export function syncAll(): Promise<void> {
  running ??= syncOnce().finally(() => {
    running = undefined;
  });
  return running;
}

/**
 * For changes a running sync cannot know about (an account just added, a
 * calendar just switched on): waits for that sync to end, then syncs again.
 */
export function syncFresh(): Promise<void> {
  if (!running) return syncAll();
  queued ??= running.then(() => {
    queued = undefined;
    return syncAll();
  });
  return queued;
}
