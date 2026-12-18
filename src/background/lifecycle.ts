import { ALARM_TICK, SYNC_INTERVAL_MS, TICK_PERIOD_MINUTES } from '../shared/constants';
import { load } from '../shared/storage';
import { describe } from './errors';
import * as log from './log';
import { outlook, runScheduler } from './scheduler';
import { clearSyncFlag, syncAll } from './sync';

const TICK_PERIOD_MS = TICK_PERIOD_MINUTES * 60_000;
/**
 * Ticks arrive a minute apart, give or take. Without slack the fifth tick
 * after a sync would see 4 min 59 s and leave the events another minute old.
 */
const SYNC_SLACK_MS = TICK_PERIOD_MS / 2;
/** The longest a meeting that is due waits for fresher events before it opens from the cache. */
const FRESHEN_WAIT_MS = 5_000;

/** Chrome does not promise to keep alarms across restarts and updates, so this is checked often. */
export async function ensureTickAlarm(): Promise<void> {
  // The typings promise an Alarm, but Chrome resolves with undefined when there is none.
  const existing = (await chrome.alarms.get(ALARM_TICK)) as chrome.alarms.Alarm | undefined;
  // An alarm far in the future is what a clock that was set back leaves behind.
  const sound =
    existing?.periodInMinutes === TICK_PERIOD_MINUTES && existing.scheduledTime <= Date.now() + 2 * TICK_PERIOD_MS;
  if (sound) return;
  await chrome.alarms.create(ALARM_TICK, {
    delayInMinutes: TICK_PERIOD_MINUTES,
    periodInMinutes: TICK_PERIOD_MINUTES,
  });
}

/**
 * Syncs, but hands control back after a few seconds at the latest. A sync
 * that takes longer carries on and ends with a scheduler run of its own, so
 * nothing is lost by not waiting for it.
 */
async function syncBriefly(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, FRESHEN_WAIT_MS);
  });
  try {
    await Promise.race([syncAll(), gaveUp]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs the scheduler for a trigger that comes from the clock (an alarm, an
 * unlock, the worker starting). If a meeting is due and what is known about
 * it is old, fresh events are fetched first, so a meeting cancelled overnight
 * does not open from yesterday's cache. The wait is bounded: offline or on a
 * slow network the meeting opens from the cache a few seconds later.
 */
export async function runDue(): Promise<void> {
  try {
    const { dueOnStaleData } = await outlook();
    if (dueOnStaleData) await syncBriefly();
  } catch (err) {
    // Whatever went wrong while looking ahead, the meeting itself still has to open.
    log.warn('Could not check for newer events first', describe(err));
  }
  await runScheduler();
}

/**
 * What the tick alarm does: sync when the events are getting old, and every
 * minute while a meeting is close, so that the moment it opens it is opened
 * from events at most a minute old. Then run the scheduler.
 */
export async function tick(): Promise<void> {
  const [{ sync, accounts }, ahead] = await Promise.all([load('sync', 'accounts'), outlook()]);
  const readable = accounts.some((account) => account.status !== 'needs_reconnect');
  const age = Date.now() - sync.lastSyncAt;
  // A negative age means the clock was set back; the stored time says nothing then.
  const overdue = age < 0 || age >= SYNC_INTERVAL_MS - SYNC_SLACK_MS;
  if (readable && (overdue || (ahead.imminent && age >= SYNC_SLACK_MS))) await syncBriefly();
  await runScheduler();
}

/**
 * Runs every time Chrome starts the worker, which happens many times a day.
 * Memory is empty at this point: no sync is running and no timer is armed.
 *
 * clearSyncFlag is called before the first await on purpose. It queues for the
 * lock ahead of any sync that an incoming event is about to start, so it can
 * only ever clear a flag left behind by a worker that was killed mid-sync.
 */
export async function onWorkerStart(): Promise<void> {
  const results = await Promise.allSettled([clearSyncFlag(), ensureTickAlarm()]);
  for (const result of results) {
    if (result.status === 'rejected') log.error('Worker start-up step failed', describe(result.reason));
  }
  await runDue();
}

async function refreshEverything(): Promise<void> {
  await ensureTickAlarm();
  await syncAll();
}

export async function onInstalled(reason: string): Promise<void> {
  if (reason === 'install') {
    await chrome.runtime.openOptionsPage().catch((err: unknown) => {
      log.warn('Could not open the options page', describe(err));
    });
  }
  if (reason === 'install' || reason === 'update') await refreshEverything();
}

export function onBrowserStart(): Promise<void> {
  return refreshEverything();
}
