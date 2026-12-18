import { DEFAULT_SETTINGS } from '../../src/shared/constants';
import type {
  Account,
  CalendarInfo,
  GCalEvent,
  MeetingEvent,
  Settings,
} from '../../src/shared/types';

export const MIN = 60_000;
export const HOUR = 60 * MIN;

/** Local-time timestamp, independent of the machine's timezone. */
export function at(y: number, m: number, d: number, h = 0, min = 0): number {
  return new Date(y, m - 1, d, h, min).getTime();
}

/** A fixed "start of the meeting" used by policy tests: 10:00 local. */
export const T0 = at(2030, 5, 14, 10, 0);

export function makeSettings(over: Partial<Settings> = {}): Settings {
  return { ...DEFAULT_SETTINGS, ...over };
}

export function makeEvent(over: Partial<MeetingEvent> = {}): MeetingEvent {
  const startMs = over.startMs ?? T0;
  const iCalUID = over.iCalUID ?? 'uid-1@google.com';
  return {
    key: `${iCalUID}|${startMs}`,
    eventId: 'evt-1',
    iCalUID,
    accountId: 'acc-1',
    accountEmail: 'me@example.com',
    calendarId: 'me@example.com',
    calendarName: 'Me',
    calendarPrimary: true,
    title: 'Weekly sync',
    startMs,
    endMs: startMs + 30 * MIN,
    meetingUrl: 'https://meet.google.com/abc-defg-hij',
    provider: 'meet',
    docs: [],
    myStatus: 'accepted',
    ...over,
  };
}

/** Raw Google Calendar event with a timed start/end in UTC. */
export function makeRawEvent(over: Partial<GCalEvent> = {}): GCalEvent {
  return {
    id: 'raw-1',
    iCalUID: 'raw-1@google.com',
    status: 'confirmed',
    summary: 'Design review',
    start: { dateTime: '2030-05-14T10:00:00Z' },
    end: { dateTime: '2030-05-14T10:30:00Z' },
    organizer: { email: 'boss@example.com' },
    attendees: [
      { email: 'boss@example.com', organizer: true, responseStatus: 'accepted' },
      { email: 'me@example.com', self: true, responseStatus: 'accepted' },
    ],
    ...over,
  };
}

export function makeCalendar(over: Partial<CalendarInfo> = {}): CalendarInfo {
  return {
    id: 'me@example.com',
    name: 'Me',
    primary: true,
    accessRole: 'owner',
    enabled: true,
    ...over,
  };
}

export function makeAccount(over: Partial<Account> = {}): Account {
  return {
    id: 'acc-1',
    email: 'me@example.com',
    addedAt: 0,
    status: 'ok',
    calendars: [makeCalendar()],
    ...over,
  };
}
