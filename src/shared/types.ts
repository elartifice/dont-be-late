/**
 * Shared contract for the whole extension. Background, popup, options and
 * tests all import from here, so a change in this file is a change everywhere.
 */

// ---------------------------------------------------------------------------
// Accounts and calendars
// ---------------------------------------------------------------------------

export type AccessRole = 'owner' | 'writer' | 'reader' | 'freeBusyReader';

export interface CalendarInfo {
  id: string;
  name: string;
  primary: boolean;
  accessRole: AccessRole;
  /** Hex colour Google Calendar shows for this calendar. */
  color?: string;
  /** Whether Don't Be Late watches this calendar. */
  enabled: boolean;
}

export type AccountStatus = 'ok' | 'needs_reconnect' | 'error';

export interface Account {
  /** Google's stable subject id ("sub" claim). */
  id: string;
  email: string;
  addedAt: number;
  status: AccountStatus;
  /** Human readable reason when status is not "ok". */
  lastError?: string;
  lastSyncAt?: number;
  calendars: CalendarInfo[];
}

/** Stored apart from accounts and never sent to UI pages. */
export interface TokenRecord {
  accessToken: string;
  /** Epoch ms after which accessToken must not be used. */
  expiresAt: number;
  refreshToken: string;
  scope: string;
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/**
 * How the signed-in user relates to an event.
 * - accepted / tentative / needsAction / declined: the user's own RSVP.
 * - organizer: the user owns the event and has no RSVP of their own.
 * - unknown: the user is neither organizer nor a listed attendee
 *   (a shared calendar, or an invitation sent to a group).
 */
export type MyStatus = 'accepted' | 'tentative' | 'needsAction' | 'declined' | 'organizer' | 'unknown';

export type Provider =
  | 'meet'
  | 'zoom'
  | 'teams'
  | 'webex'
  | 'goto'
  | 'whereby'
  | 'jitsi'
  | 'chime'
  | 'ringcentral'
  | 'slack'
  | 'facetime'
  | 'other';

export interface DocLink {
  url: string;
  title: string;
  source: 'attachment' | 'description';
  mimeType?: string;
  iconUrl?: string;
}

export interface MeetingEvent {
  /**
   * Identity of one occurrence across accounts and calendars:
   * `${iCalUID}|${startMs}`. Two copies of the same meeting (for example an
   * invitation received on two accounts) share a key. A rescheduled meeting
   * gets a new key, so it is armed again.
   */
  key: string;
  eventId: string;
  iCalUID: string;
  accountId: string;
  accountEmail: string;
  calendarId: string;
  calendarName: string;
  calendarColor?: string;
  calendarPrimary: boolean;
  title: string;
  startMs: number;
  endMs: number;
  /** Link to the event in Google Calendar. */
  htmlLink?: string;
  /** Video call URL exactly as found on the event (no authuser added). */
  meetingUrl?: string;
  provider?: Provider;
  docs: DocLink[];
  myStatus: MyStatus;
}

/** Events fetched from one calendar of one account. */
export interface Bucket {
  accountId: string;
  calendarId: string;
  fetchedAt: number;
  events: MeetingEvent[];
}

// ---------------------------------------------------------------------------
// Settings and user choices
// ---------------------------------------------------------------------------

export type OpenTarget = 'tab' | 'window';

export interface Settings {
  /** Open the meeting this many minutes before it starts. */
  leadMinutes: number;
  /**
   * If the trigger time was missed (laptop asleep, Chrome closed), still open
   * the meeting when at most this many minutes have passed since its start.
   */
  lateJoinMinutes: number;
  openTarget: OpenTarget;
  /** Open files attached to the event in background tabs. */
  openAttachments: boolean;
  /** Also open Google Docs/Sheets/Slides/Drive links found in the description. */
  openDescriptionDocs: boolean;
  /** Add ?authuser=<email> to Google URLs so they open in the right account. */
  useAuthUser: boolean;
  /** Auto-open meetings the user answered "maybe" to. */
  includeTentative: boolean;
  /** Auto-open invitations the user has not answered. */
  includeUnanswered: boolean;
  /** Do not open anything while the screen is locked; retry on unlock. */
  holdWhileLocked: boolean;
  /** Show a desktop notification when a meeting is opened. */
  notifyOnOpen: boolean;
  /** Minutes before start for a heads-up notification. 0 disables it. */
  headsUpMinutes: number;
}

/** A per-occurrence choice made by the user in the popup. */
export type Override = 'skip' | 'force';

/**
 * Pause state. 0 means not paused, -1 means paused until resumed by hand,
 * any other value is the epoch ms at which the pause ends.
 */
export type PauseUntil = number;

export type HandledAction = 'opened' | 'skipped' | 'missed';

export interface HandledRecord {
  action: HandledAction;
  at: number;
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

export type DecisionReason =
  | 'ok'
  | 'forced'
  | 'no_link'
  | 'declined'
  | 'tentative'
  | 'unanswered'
  | 'skipped'
  | 'paused';

export interface Decision {
  willOpen: boolean;
  reason: DecisionReason;
}

// ---------------------------------------------------------------------------
// What the UI sees
// ---------------------------------------------------------------------------

export interface ViewEvent extends MeetingEvent {
  decision: Decision;
  /** When the meeting is due to open (startMs minus lead time). */
  openAtMs: number;
  /** After this moment the meeting no longer opens by itself. */
  lateLimitMs: number;
  override?: Override;
  handled?: HandledRecord;
  /** meetingUrl with authuser applied when the setting is on. */
  joinUrl?: string;
}

export interface SyncStatus {
  lastSyncAt: number;
  inProgress: boolean;
  /** Set when the most recent sync failed for every account. */
  lastError?: string;
}

export interface ViewState {
  now: number;
  /** False until an OAuth client id has been built into the extension. */
  configured: boolean;
  redirectUri: string;
  clientIdHint: string;
  accounts: Account[];
  settings: Settings;
  /** Merged, de-duplicated, sorted by start time. */
  events: ViewEvent[];
  pauseUntil: PauseUntil;
  sync: SyncStatus;
}

export interface LogEntry {
  at: number;
  level: 'info' | 'warn' | 'error';
  message: string;
  detail?: string;
}

// ---------------------------------------------------------------------------
// Messages from UI pages to the service worker
// ---------------------------------------------------------------------------

export type Request =
  | { type: 'getState' }
  | { type: 'addAccount' }
  | { type: 'reconnectAccount'; accountId: string }
  | { type: 'removeAccount'; accountId: string }
  | { type: 'setCalendarEnabled'; accountId: string; calendarId: string; enabled: boolean }
  | { type: 'updateSettings'; patch: Partial<Settings> }
  | { type: 'syncNow' }
  | { type: 'setPause'; until: PauseUntil }
  | { type: 'setOverride'; eventKey: string; override: Override | null }
  | { type: 'openNow'; eventKey: string }
  | { type: 'testMeeting' }
  | { type: 'getLog' };

/** Every request resolves to this envelope; UI code never sees a thrown error. */
export type Response<T = unknown> = { ok: true; data: T } | { ok: false; error: string };

/** Result type per request, used by the typed client in shared/client.ts. */
export interface ResponseMap {
  getState: ViewState;
  addAccount: ViewState;
  reconnectAccount: ViewState;
  removeAccount: ViewState;
  setCalendarEnabled: ViewState;
  updateSettings: ViewState;
  syncNow: ViewState;
  setPause: ViewState;
  setOverride: ViewState;
  openNow: ViewState;
  testMeeting: ViewState;
  getLog: LogEntry[];
}

// ---------------------------------------------------------------------------
// Raw Google Calendar API shapes (only the fields we request)
// ---------------------------------------------------------------------------

export interface GCalDateTime {
  dateTime?: string;
  date?: string;
  timeZone?: string;
}

export interface GCalAttendee {
  email?: string;
  self?: boolean;
  organizer?: boolean;
  resource?: boolean;
  responseStatus?: 'needsAction' | 'declined' | 'tentative' | 'accepted';
}

export interface GCalEntryPoint {
  entryPointType?: string;
  uri?: string;
  label?: string;
}

export interface GCalAttachment {
  fileUrl?: string;
  title?: string;
  mimeType?: string;
  iconLink?: string;
  fileId?: string;
}

export interface GCalEvent {
  id?: string;
  iCalUID?: string;
  status?: 'confirmed' | 'tentative' | 'cancelled';
  summary?: string;
  description?: string;
  location?: string;
  htmlLink?: string;
  hangoutLink?: string;
  eventType?: string;
  start?: GCalDateTime;
  end?: GCalDateTime;
  organizer?: { email?: string; self?: boolean };
  creator?: { email?: string; self?: boolean };
  attendees?: GCalAttendee[];
  conferenceData?: { entryPoints?: GCalEntryPoint[] };
  attachments?: GCalAttachment[];
}

export interface GCalCalendarListEntry {
  id?: string;
  summary?: string;
  summaryOverride?: string;
  primary?: boolean;
  selected?: boolean;
  hidden?: boolean;
  deleted?: boolean;
  accessRole?: AccessRole;
  backgroundColor?: string;
}
