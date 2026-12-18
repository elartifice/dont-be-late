/**
 * The user's choices: each one changes stored state under the lock, then lets
 * the scheduler act on it (alarms, badge, anything that became due).
 */
import {
  HEADS_UP_CHOICES,
  LATE_JOIN_CHOICES,
  LEAD_MINUTE_CHOICES,
  TEST_ACCOUNT_ID,
  TEST_CALENDAR_ID,
} from '../shared/constants';
import { mergeBuckets } from '../core/merge';
import { lateLimitMs } from '../core/policy';
import { bucketKey, load, save } from '../shared/storage';
import type { HandledRecord, MeetingEvent, Override, PauseUntil, Settings } from '../shared/types';
import { withLock } from './lock';
import { runScheduler } from './scheduler';
import { syncFresh } from './sync';

const MINUTE = 60_000;
/** A test meeting is due this long after the button is pressed. */
const TEST_MEETING_DELAY_MS = 15_000;
const TEST_MEETING_LENGTH_MS = 5 * MINUTE;

export async function setCalendarEnabled(accountId: string, calendarId: string, enabled: boolean): Promise<void> {
  await withLock(async () => {
    const { accounts } = await load('accounts');
    const calendar = accounts
      .find((account) => account.id === accountId)
      ?.calendars.find((item) => item.id === calendarId);
    if (!calendar) throw new Error('That calendar is no longer available.');
    if (enabled && calendar.accessRole === 'freeBusyReader') {
      throw new Error('This calendar only shares free/busy times, so there is nothing to open from it.');
    }
    calendar.enabled = enabled;
    await save({ accounts });
  });
  // A calendar that was just switched on has no events yet. One that was
  // switched off needs no network: its cached events are ignored from now on.
  if (enabled) await syncFresh();
  else await runScheduler();
}

const BOOLEAN_SETTINGS = [
  'openAttachments',
  'openDescriptionDocs',
  'useAuthUser',
  'includeTentative',
  'includeUnanswered',
  'holdWhileLocked',
  'notifyOnOpen',
] as const satisfies ReadonlyArray<keyof Settings>;

const NUMBER_SETTINGS = [
  ['leadMinutes', LEAD_MINUTE_CHOICES],
  ['lateJoinMinutes', LATE_JOIN_CHOICES],
  ['headsUpMinutes', HEADS_UP_CHOICES],
] as const satisfies ReadonlyArray<readonly [keyof Settings, readonly number[]]>;

/**
 * Keeps the known settings that carry a valid value and drops everything else.
 * The patch arrives in a message, so its static type is a hope, not a fact.
 */
function cleanSettings(patch: Partial<Settings>): Partial<Settings> {
  const clean: Partial<Settings> = {};
  for (const key of BOOLEAN_SETTINGS) {
    const value: unknown = patch[key];
    if (typeof value === 'boolean') clean[key] = value;
  }
  for (const [key, choices] of NUMBER_SETTINGS) {
    const value: unknown = patch[key];
    if (typeof value === 'number' && (choices as readonly number[]).includes(value)) clean[key] = value;
  }
  if (patch.openTarget === 'tab' || patch.openTarget === 'window') clean.openTarget = patch.openTarget;
  return clean;
}

export async function updateSettings(patch: Partial<Settings>): Promise<void> {
  const clean = cleanSettings(patch);
  if (Object.keys(clean).length > 0) {
    await withLock(async () => {
      const { settings } = await load('settings');
      await save({ settings: { ...settings, ...clean } });
    });
  }
  await runScheduler();
}

/**
 * The handled records without the meetings a pause passed over that can
 * still be joined. Resuming is "I am back": a meeting that started three
 * minutes ago should open now, not sit there marked as skipped. A meeting the
 * user skipped by hand is not touched: its record stays, with the time on it.
 */
async function withoutPauseSkips(): Promise<Record<string, HandledRecord>> {
  const state = await load('accounts', 'buckets', 'settings', 'overrides', 'handled');
  const now = Date.now();
  for (const event of mergeBuckets(Object.values(state.buckets), state.accounts)) {
    const passedOver = state.handled[event.key]?.action === 'skipped' && state.overrides[event.key] !== 'skip';
    if (passedOver && now <= lateLimitMs(event, state.settings)) delete state.handled[event.key];
  }
  return state.handled;
}

export async function setPause(until: PauseUntil): Promise<void> {
  const valid = until === 0 || until === -1 || (Number.isFinite(until) && until > Date.now());
  if (!valid) throw new Error('A pause has to end in the future.');
  // Under the lock, so this stays in order with a scheduler round that is
  // deciding right now what the pause applies to.
  await withLock(async () => {
    if (until === 0) await save({ pauseUntil: until, handled: await withoutPauseSkips() });
    else await save({ pauseUntil: until });
  });
  await runScheduler();
}

export async function setOverride(eventKey: string, override: Override | null): Promise<void> {
  await withLock(async () => {
    const { overrides, handled } = await load('overrides', 'handled');
    if (override === null) delete overrides[eventKey];
    else overrides[eventKey] = override;
    // The scheduler may already have recorded the meeting as skipped. Taking
    // the skip back has to arm it again, or "Undo" would silently do nothing.
    if (override !== 'skip' && handled[eventKey]?.action === 'skipped') delete handled[eventKey];
    await save({ overrides, handled });
  });
  await runScheduler();
}

/** Plants one synthetic meeting that becomes due in about 15 seconds. */
export async function testMeeting(): Promise<void> {
  await withLock(async () => {
    const { settings, buckets } = await load('settings', 'buckets');
    const now = Date.now();
    const startMs = now + settings.leadMinutes * MINUTE + TEST_MEETING_DELAY_MS;
    const id = `test-${crypto.randomUUID()}`;
    const event: MeetingEvent = {
      key: `${id}|${startMs}`,
      eventId: id,
      iCalUID: id,
      accountId: TEST_ACCOUNT_ID,
      accountEmail: '',
      calendarId: TEST_CALENDAR_ID,
      calendarName: 'Test',
      calendarPrimary: false,
      title: 'Test meeting',
      startMs,
      endMs: startMs + TEST_MEETING_LENGTH_MS,
      meetingUrl: chrome.runtime.getURL('test-meeting.html'),
      provider: 'other',
      docs: [
        { url: chrome.runtime.getURL('test-doc.html'), title: 'Sample attached document', source: 'attachment' },
      ],
      myStatus: 'accepted',
    };
    buckets[bucketKey(TEST_ACCOUNT_ID, TEST_CALENDAR_ID)] = {
      accountId: TEST_ACCOUNT_ID,
      calendarId: TEST_CALENDAR_ID,
      fetchedAt: now,
      events: [event],
    };
    await save({ buckets });
  });
  await runScheduler();
}
