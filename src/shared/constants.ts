import type { Settings, SyncStatus } from './types';

export const SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar.events.readonly',
] as const;

export const DEFAULT_SETTINGS: Settings = {
  leadMinutes: 1,
  lateJoinMinutes: 10,
  openTarget: 'tab',
  openAttachments: true,
  openDescriptionDocs: true,
  useAuthUser: true,
  includeTentative: true,
  includeUnanswered: false,
  holdWhileLocked: true,
  notifyOnOpen: true,
  headsUpMinutes: 0,
};

export const DEFAULT_SYNC: SyncStatus = { lastSyncAt: 0, inProgress: false };

/** Allowed values for the numeric settings, used by the options page and by validation. */
export const LEAD_MINUTE_CHOICES = [0, 1, 2, 3, 5, 10] as const;
export const LATE_JOIN_CHOICES = [0, 5, 10, 15, 30] as const;
export const HEADS_UP_CHOICES = [0, 5, 10, 15] as const;

/** Periodic alarm: refreshes the badge, runs due checks and triggers syncs. */
export const ALARM_TICK = 'tick';
export const TICK_PERIOD_MINUTES = 1;
/** One-shot alarms, one per upcoming meeting, for an on-time open. */
export const ALARM_OPEN_PREFIX = 'open|';
export const ALARM_HEADSUP_PREFIX = 'headsup|';

export const SYNC_INTERVAL_MS = 5 * 60_000;
/** How far ahead events are fetched and listed. */
export const LOOKAHEAD_MS = 24 * 60 * 60_000;
/** Refresh an access token when it has less than this left. */
export const TOKEN_SKEW_MS = 2 * 60_000;
/**
 * Cached events from a calendar we could not reach are dropped after this.
 * It equals the lookahead on purpose: a cache that old holds no future event,
 * while anything younger may be the only copy of a meeting about to start
 * (a laptop waking up before its Wi-Fi does).
 */
export const BUCKET_MAX_AGE_MS = LOOKAHEAD_MS;
/** Records of opened/skipped meetings are kept this long. */
export const HANDLED_RETENTION_MS = 3 * 24 * 60 * 60_000;

export const MAX_DOCS_PER_EVENT = 6;
export const MAX_EVENTS_PER_CALENDAR = 100;
export const MAX_LOG_ENTRIES = 200;

/** Synthetic account used by the "Send a test meeting" button. */
export const TEST_ACCOUNT_ID = '__test__';
export const TEST_CALENDAR_ID = '__test__';

/** Badge shows a countdown once the next meeting is this close. */
export const BADGE_COUNTDOWN_WINDOW_MS = 60 * 60_000;

export const OAUTH_REDIRECT_PATH = 'oauth2';
