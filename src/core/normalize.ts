import type {
  Account,
  CalendarInfo,
  GCalCalendarListEntry,
  GCalEvent,
  MeetingEvent,
  MyStatus,
} from '../shared/types';
import { extractDocs, extractMeeting } from './links';

/** Calendar entry types that are not meetings. */
const NON_MEETING_EVENT_TYPES = new Set(['outOfOffice', 'focusTime', 'workingLocation', 'birthday']);

export function resolveMyStatus(raw: GCalEvent): MyStatus {
  const self = raw.attendees?.find((attendee) => attendee.self);
  if (self) {
    switch (self.responseStatus) {
      case 'accepted':
      case 'tentative':
      case 'declined':
        return self.responseStatus;
      default:
        return 'needsAction';
    }
  }
  if (raw.organizer?.self || raw.creator?.self) return 'organizer';
  return 'unknown';
}

export interface NormalizeContext {
  account: Pick<Account, 'id' | 'email'>;
  calendar: CalendarInfo;
}

/**
 * Turns a raw Calendar API event into the shape the rest of the extension
 * uses. Returns null for things that can never be a meeting to open:
 * cancelled events, all-day events, and out-of-office style entries.
 */
export function normalizeEvent(raw: GCalEvent, ctx: NormalizeContext): MeetingEvent | null {
  if (!raw.id || raw.status === 'cancelled') return null;
  if (raw.eventType && NON_MEETING_EVENT_TYPES.has(raw.eventType)) return null;
  if (!raw.start?.dateTime) return null; // all-day events only carry a date

  const startMs = Date.parse(raw.start.dateTime);
  if (!Number.isFinite(startMs)) return null;
  const parsedEnd = raw.end?.dateTime ? Date.parse(raw.end.dateTime) : Number.NaN;
  const endMs = Number.isFinite(parsedEnd) && parsedEnd > startMs ? parsedEnd : startMs + 30 * 60_000;

  const iCalUID = raw.iCalUID || raw.id;
  const meeting = extractMeeting(raw);
  const event: MeetingEvent = {
    key: `${iCalUID}|${startMs}`,
    eventId: raw.id,
    iCalUID,
    accountId: ctx.account.id,
    accountEmail: ctx.account.email,
    calendarId: ctx.calendar.id,
    calendarName: ctx.calendar.name,
    calendarPrimary: ctx.calendar.primary,
    title: raw.summary?.trim() || '(No title)',
    startMs,
    endMs,
    docs: extractDocs(raw, meeting?.url),
    myStatus: resolveMyStatus(raw),
  };
  if (ctx.calendar.color) event.calendarColor = ctx.calendar.color;
  if (raw.htmlLink) event.htmlLink = raw.htmlLink;
  if (meeting) {
    event.meetingUrl = meeting.url;
    event.provider = meeting.provider;
  }
  return event;
}

const SYSTEM_CALENDAR = /#(holiday|contacts|weeknum|weather|sports)@group\.v\.calendar\.google\.com$/i;

/**
 * Whether a newly discovered calendar starts out watched. The primary
 * calendar and calendars the user owns and shows in Google Calendar are on.
 * Calendars shared by other people start off: their events are someone
 * else's meetings until the user says otherwise.
 */
export function defaultCalendarEnabled(entry: GCalCalendarListEntry): boolean {
  if (entry.primary) return true;
  if (!entry.id || SYSTEM_CALENDAR.test(entry.id)) return false;
  if (entry.accessRole !== 'owner') return false;
  return entry.selected === true && entry.hidden !== true;
}

/**
 * Converts a calendarList entry, keeping the user's earlier on/off choice
 * when the calendar was already known.
 */
export function toCalendarInfo(entry: GCalCalendarListEntry, previous?: CalendarInfo): CalendarInfo | null {
  if (!entry.id || entry.deleted) return null;
  const accessRole = entry.accessRole ?? 'reader';
  const info: CalendarInfo = {
    id: entry.id,
    name: entry.summaryOverride?.trim() || entry.summary?.trim() || entry.id,
    primary: entry.primary === true,
    accessRole,
    // Free/busy-only calendars expose no titles or links, so they cannot be watched.
    enabled: accessRole === 'freeBusyReader' ? false : (previous?.enabled ?? defaultCalendarEnabled(entry)),
  };
  if (entry.backgroundColor) info.color = entry.backgroundColor;
  return info;
}

/** Primary calendar first, then owned calendars, then the rest, each by name. */
export function sortCalendars(calendars: CalendarInfo[]): CalendarInfo[] {
  const rank = (calendar: CalendarInfo): number =>
    calendar.primary ? 0 : calendar.accessRole === 'owner' ? 1 : calendar.accessRole === 'freeBusyReader' ? 3 : 2;
  return [...calendars].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}
