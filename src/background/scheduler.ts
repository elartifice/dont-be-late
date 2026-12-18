import { mergeBuckets } from '../core/merge';
import { plan } from '../core/policy';
import type { Plan } from '../core/policy';
import { ALARM_HEADSUP_PREFIX, ALARM_OPEN_PREFIX } from '../shared/constants';
import { bucketKey, load, save } from '../shared/storage';
import type { StoredState } from '../shared/storage';
import type { HandledRecord, MeetingEvent, Settings } from '../shared/types';
import { refreshBadge } from './badge';
import { describe } from './errors';
import { withLock } from './lock';
import * as log from './log';
import { clearHeadsUp, notifyHeadsUp } from './notifications';
import { openMeeting } from './opener';

/** Same interval Chrome uses for idle.onStateChanged. Only "locked" matters here. */
const IDLE_DETECTION_SECONDS = 60;
/** Below this distance a one-shot alarm is backed up by an in-memory timer. */
const NEAR_ALARM_MS = 45_000;
/** Chrome may push an alarm that is due sooner than this out to this delay. */
const CHROME_MIN_ALARM_DELAY_MS = 30_000;
const ALARM_TOLERANCE_MS = 1_000;
/** A meeting is not opened from event data older than this without trying to refresh it first. */
const FRESH_ENOUGH_MS = 90_000;
/** A meeting this close to opening counts as imminent. */
const IMMINENT_MS = 10 * 60_000;

const PLAN_KEYS = ['accounts', 'buckets', 'settings', 'overrides', 'handled', 'headsUpShown', 'pauseUntil'] as const;
type PlanState = Pick<StoredState, (typeof PLAN_KEYS)[number]>;

function planFrom(state: PlanState, now: number): Plan {
  return plan({
    events: mergeBuckets(Object.values(state.buckets), state.accounts),
    settings: state.settings,
    overrides: state.overrides,
    handled: state.handled,
    headsUpShown: state.headsUpShown,
    pauseUntil: state.pauseUntil,
    now,
  });
}

export interface Outlook {
  /** A meeting is due to open now, and what is known about it may be out of date. */
  dueOnStaleData: boolean;
  /** A meeting is inside its opening window, or will be within ten minutes. */
  imminent: boolean;
}

/**
 * A read-only look at what the next scheduler run will face, so the caller
 * can fetch fresh events first. A meeting cancelled or moved since the last
 * sync would otherwise open from the cache: after a night asleep, or when
 * Chrome starts in the middle of the morning.
 */
export async function outlook(): Promise<Outlook> {
  const state = await load(...PLAN_KEYS);
  const now = Date.now();
  const result = planFrom(state, now);
  // Only an account that can still be read can be refreshed. The test meeting belongs to none.
  const readable = new Set(
    state.accounts.filter((account) => account.status !== 'needs_reconnect').map((account) => account.id),
  );
  const stale = (event: MeetingEvent): boolean => {
    if (!readable.has(event.accountId)) return false;
    const fetchedAt = state.buckets[bucketKey(event.accountId, event.calendarId)]?.fetchedAt ?? 0;
    return now - fetchedAt > FRESH_ENOUGH_MS;
  };
  return {
    dueOnStaleData: result.due.some(({ event, decision }) => decision.willOpen && stale(event)),
    imminent:
      result.due.length > 0 ||
      result.alarms.some((alarm) => alarm.name.startsWith(ALARM_OPEN_PREFIX) && alarm.when - now <= IMMINENT_MS),
  };
}

interface Round {
  settings: Settings;
  /** Meetings this round has claimed: their `opened` record is saved, the tab is not open yet. */
  toOpen: MeetingEvent[];
  claim: HandledRecord;
  headsUps: MeetingEvent[];
  alarms: Plan['alarms'];
}

async function screenLocked(): Promise<boolean> {
  try {
    return (await chrome.idle.queryState(IDLE_DETECTION_SECONDS)) === 'locked';
  } catch {
    return false;
  }
}

function sameRecord(a: HandledRecord | undefined, b: HandledRecord): boolean {
  return a !== undefined && a.action === b.action && a.at === b.at;
}

/**
 * Plans and does the bookkeeping in one locked step. Because the plan is made
 * from state read under the lock, and `plan` ignores anything that already has
 * a `handled` record, saving `opened` here is a claim: whichever run gets the
 * lock first opens the meeting, and every later run (a second alarm, a worker
 * that was restarted) finds the record and leaves the meeting alone. A choice
 * the user makes in the popup either lands before this step and is planned
 * with, or lands after it and sees the records written here.
 */
function decideAndRecord(locked: boolean): Promise<Round> {
  return withLock(async () => {
    const state = await load(...PLAN_KEYS);
    const now = Date.now();
    const result = planFrom(state, now);

    const hold = locked && state.settings.holdWhileLocked;
    const claim: HandledRecord = { action: 'opened', at: now };
    const records: Record<string, HandledRecord> = {};
    const toOpen: MeetingEvent[] = [];

    for (const event of result.missed) {
      records[event.key] = { action: 'missed', at: now };
      log.info(`Missed "${event.title}"`, 'Its late-join window had already passed.');
    }
    for (const { event, decision } of result.due) {
      if (decision.willOpen) {
        // Held meetings stay unhandled: they are looked at again on unlock and on every tick.
        if (hold) continue;
        records[event.key] = claim;
        toOpen.push(event);
      } else if (decision.reason === 'skipped' || decision.reason === 'paused') {
        records[event.key] = { action: 'skipped', at: now };
        const why = decision.reason === 'paused' ? 'Opening was paused.' : 'You chose to skip it.';
        log.info(`Skipped "${event.title}"`, why);
      }
      // Declined, unanswered and tentative meetings stay unhandled too: the
      // user may still accept before the late-join window closes.
    }

    if (Object.keys(records).length > 0) await save({ handled: { ...state.handled, ...records } });
    return { settings: state.settings, toOpen, claim, headsUps: result.headsUps, alarms: result.alarms };
  });
}

/** Takes a claim back after a failed open, unless something else has replaced it since. */
function releaseClaim(key: string, claim: HandledRecord, previous?: HandledRecord): Promise<void> {
  return withLock(async () => {
    const { handled } = await load('handled');
    if (!sameRecord(handled[key], claim)) return;
    if (previous) handled[key] = previous;
    else delete handled[key];
    await save({ handled });
  });
}

/**
 * Opens a meeting whose `opened` record is already saved. Record first, tab
 * second: a worker killed in between costs one open, never a double one.
 */
async function openClaimed(
  event: MeetingEvent,
  settings: Settings,
  claim: HandledRecord,
  previous?: HandledRecord,
): Promise<void> {
  try {
    const result = await openMeeting(event, settings);
    const how = result.alreadyOpen
      ? 'It was already open, so its tab was focused.'
      : `Documents opened alongside: ${result.docCount}.`;
    log.info(`Opened "${event.title}"`, how);
  } catch (err) {
    await releaseClaim(event.key, claim, previous);
    throw err;
  }
  // "Join now" on a heads-up that is still on screen would be stale.
  await clearHeadsUp(event.key);
}

async function showHeadsUp(event: MeetingEvent): Promise<void> {
  // Shown first, recorded second: a repeat replaces the notification with the same id.
  await notifyHeadsUp(event, Date.now());
  await withLock(async () => {
    const { headsUpShown } = await load('headsUpShown');
    await save({ headsUpShown: { ...headsUpShown, [event.key]: Date.now() } });
  });
}

// ---------------------------------------------------------------------------
// Alarms
// ---------------------------------------------------------------------------

function isOneShot(name: string): boolean {
  return name.startsWith(ALARM_OPEN_PREFIX) || name.startsWith(ALARM_HEADSUP_PREFIX);
}

/**
 * Whether an existing alarm must be created again to fire at `when`. An alarm
 * that Chrome itself delayed (see CHROME_MIN_ALARM_DELAY_MS) is left alone:
 * creating it again would only push it back further on every run. The
 * in-memory timer covers that gap.
 */
function mustRearm(scheduledTime: number, when: number, now: number): boolean {
  if (Math.abs(scheduledTime - when) <= ALARM_TOLERANCE_MS) return false;
  const delayedByChrome =
    scheduledTime > when && scheduledTime - now <= CHROME_MIN_ALARM_DELAY_MS + ALARM_TOLERANCE_MS;
  return !delayedByChrome;
}

/** Makes the one-shot alarms match the plan exactly. The tick alarm is not touched. */
async function reconcileAlarms(wanted: Plan['alarms']): Promise<void> {
  const now = Date.now();
  const wantedTimes = new Map(wanted.map((alarm) => [alarm.name, alarm.when]));
  const settled = new Set<string>();
  for (const alarm of await chrome.alarms.getAll()) {
    if (!isOneShot(alarm.name)) continue;
    const when = wantedTimes.get(alarm.name);
    if (when === undefined) await chrome.alarms.clear(alarm.name);
    else if (!mustRearm(alarm.scheduledTime, when, now)) settled.add(alarm.name);
  }
  for (const [name, when] of wantedTimes) {
    if (!settled.has(name)) await chrome.alarms.create(name, { when });
  }
}

let timer: ReturnType<typeof setTimeout> | undefined;

/**
 * Alarms can fire up to 30 s late, which is the difference between on time and
 * late for a meeting. While the worker is alive a plain timer is exact, and the
 * worker stays alive at least 30 s after this run, so the two together cover
 * every case: the timer when the worker survives, the alarm when it does not.
 */
/**
 * What the near-term timer runs. Start-up puts the lifecycle module's
 * freshness check in front; this module cannot import it, because that
 * module imports this one.
 */
let whenTimerFires: () => Promise<void> = () => runScheduler();

export function setTimerRunner(run: () => Promise<void>): void {
  whenTimerFires = run;
}

function armTimer(wanted: Plan['alarms']): void {
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
  const nearest = wanted.reduce((soonest, alarm) => Math.min(soonest, alarm.when), Number.POSITIVE_INFINITY);
  const delay = nearest - Date.now();
  if (delay >= NEAR_ALARM_MS) return;
  timer = setTimeout(() => {
    timer = undefined;
    void whenTimerFires();
  }, Math.max(0, delay));
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

/** One failing step (a notification, an alarm) must not stop the steps after it. */
async function attempt(what: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    log.error(`Scheduler: ${what} failed`, describe(err));
  }
}

async function runOnce(): Promise<void> {
  let round: Round;
  try {
    round = await decideAndRecord(await screenLocked());
  } catch (err) {
    log.error('Scheduler: planning failed', describe(err));
    return;
  }
  const { settings, toOpen, claim, headsUps, alarms } = round;

  for (const event of toOpen) {
    await attempt(`opening "${event.title}"`, () => openClaimed(event, settings, claim));
  }
  for (const event of headsUps) {
    await attempt(`the heads-up for "${event.title}"`, () => showHeadsUp(event));
  }
  armTimer(alarms);
  await attempt('setting alarms', () => reconcileAlarms(alarms));
  await attempt('updating the badge', refreshBadge);
}

let current: Promise<void> | undefined;
let queued: Promise<void> | undefined;

/**
 * Applies the plan for this instant: opens what is due, shows heads-ups, sets
 * alarms, refreshes the badge. Safe to call from anywhere, any number of times.
 *
 * Runs never overlap. A call made while a run is under way gets a run of its
 * own afterwards (shared with everyone else who asked meanwhile), because the
 * current run may have read the state before the caller changed it.
 */
export function runScheduler(): Promise<void> {
  if (!current) {
    current = runOnce().finally(() => {
      current = undefined;
    });
    return current;
  }
  queued ??= current.then(() => {
    queued = undefined;
    return runScheduler();
  });
  return queued;
}

/**
 * Opens a meeting right now because the user asked for it, whatever the
 * decision or the lock state, and records it as opened so the scheduler does
 * not open it again.
 */
export async function openNow(eventKey: string): Promise<void> {
  const { event, settings, claim, previous } = await withLock(async () => {
    const state = await load('accounts', 'buckets', 'settings', 'handled');
    const found = mergeBuckets(Object.values(state.buckets), state.accounts).find((item) => item.key === eventKey);
    if (!found) throw new Error('That meeting is no longer on your calendars.');
    if (!found.meetingUrl) throw new Error('This event has no video link.');
    const record: HandledRecord = { action: 'opened', at: Date.now() };
    await save({ handled: { ...state.handled, [eventKey]: record } });
    return { event: found, settings: state.settings, claim: record, previous: state.handled[eventKey] };
  });
  try {
    await openClaimed(event, settings, claim, previous);
  } finally {
    await runScheduler();
  }
}
