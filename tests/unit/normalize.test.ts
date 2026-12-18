import { describe, expect, it } from 'vitest';
import {
  defaultCalendarEnabled,
  normalizeEvent,
  resolveMyStatus,
  sortCalendars,
  toCalendarInfo,
} from '../../src/core/normalize';
import type { GCalAttendee } from '../../src/shared/types';
import { makeAccount, makeCalendar, makeRawEvent, MIN } from './helpers';

const ctx = { account: makeAccount(), calendar: makeCalendar({ color: '#ff0000', name: 'Work' }) };
const self = (responseStatus?: GCalAttendee['responseStatus']): GCalAttendee => ({
  email: 'me@example.com',
  self: true,
  responseStatus,
});

describe('normalizeEvent', () => {
  it('normalizes a regular event', () => {
    const ev = normalizeEvent(
      makeRawEvent({
        htmlLink: 'https://calendar.google.com/event?eid=x',
        hangoutLink: 'https://meet.google.com/abc-defg-hij',
        summary: '  Planning  ',
      }),
      ctx,
    );
    expect(ev).toMatchObject({
      key: `raw-1@google.com|${Date.parse('2030-05-14T10:00:00Z')}`,
      eventId: 'raw-1',
      iCalUID: 'raw-1@google.com',
      accountId: 'acc-1',
      accountEmail: 'me@example.com',
      calendarId: 'me@example.com',
      calendarName: 'Work',
      calendarColor: '#ff0000',
      calendarPrimary: true,
      title: 'Planning',
      startMs: Date.parse('2030-05-14T10:00:00Z'),
      endMs: Date.parse('2030-05-14T10:30:00Z'),
      htmlLink: 'https://calendar.google.com/event?eid=x',
      meetingUrl: 'https://meet.google.com/abc-defg-hij',
      provider: 'meet',
      myStatus: 'accepted',
    });
  });

  it('has no meetingUrl/provider for events without a link', () => {
    const ev = normalizeEvent(makeRawEvent(), ctx);
    expect(ev).not.toBeNull();
    expect(ev?.meetingUrl).toBeUndefined();
    expect(ev?.provider).toBeUndefined();
  });

  it('returns null for all-day events', () => {
    expect(normalizeEvent(makeRawEvent({ start: { date: '2030-05-14' }, end: { date: '2030-05-15' } }), ctx)).toBeNull();
  });
  it('returns null for cancelled events', () => {
    expect(normalizeEvent(makeRawEvent({ status: 'cancelled' }), ctx)).toBeNull();
  });
  it.each(['outOfOffice', 'focusTime', 'workingLocation'])('returns null for %s', (eventType) => {
    expect(normalizeEvent(makeRawEvent({ eventType }), ctx)).toBeNull();
  });
  it('keeps events of type "default"', () => {
    expect(normalizeEvent(makeRawEvent({ eventType: 'default' }), ctx)).not.toBeNull();
  });
  it('returns null without an id or start', () => {
    expect(normalizeEvent(makeRawEvent({ id: undefined }), ctx)).toBeNull();
    expect(normalizeEvent(makeRawEvent({ start: undefined }), ctx)).toBeNull();
  });

  it('gives an event without an end a positive duration', () => {
    const ev = normalizeEvent(makeRawEvent({ end: undefined }), ctx);
    expect(ev).not.toBeNull();
    expect(ev!.endMs).toBeGreaterThan(ev!.startMs);
    expect(ev!.endMs - ev!.startMs).toBeLessThanOrEqual(60 * MIN);
  });
  it('fixes an end before the start', () => {
    const ev = normalizeEvent(makeRawEvent({ end: { dateTime: '2030-05-14T09:00:00Z' } }), ctx);
    expect(ev!.endMs).toBeGreaterThan(ev!.startMs);
  });
  it('titles untitled events', () => {
    expect(normalizeEvent(makeRawEvent({ summary: undefined }), ctx)?.title).toBe('(No title)');
    expect(normalizeEvent(makeRawEvent({ summary: '   ' }), ctx)?.title).toBe('(No title)');
  });
  it('honours timezone offsets in start times', () => {
    const ev = normalizeEvent(makeRawEvent({ start: { dateTime: '2030-05-14T12:00:00+02:00' } }), ctx);
    expect(ev?.startMs).toBe(Date.parse('2030-05-14T10:00:00Z'));
  });
  it('falls back to the event id when iCalUID is missing', () => {
    const ev = normalizeEvent(makeRawEvent({ iCalUID: undefined }), ctx);
    expect(ev?.iCalUID).toBe('raw-1');
    expect(ev?.key.startsWith('raw-1|')).toBe(true);
  });
  it('gives recurring occurrences with the same iCalUID different keys', () => {
    const a = normalizeEvent(makeRawEvent(), ctx)!;
    const b = normalizeEvent(makeRawEvent({ start: { dateTime: '2030-05-21T10:00:00Z' }, end: { dateTime: '2030-05-21T10:30:00Z' } }), ctx)!;
    expect(a.key).not.toBe(b.key);
  });
  it('collects docs and keeps the meeting link out of them', () => {
    const ev = normalizeEvent(
      makeRawEvent({
        description: 'https://zoom.us/j/123456789 and https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQr/edit',
      }),
      ctx,
    );
    expect(ev?.meetingUrl).toBe('https://zoom.us/j/123456789');
    expect(ev?.docs).toHaveLength(1);
  });
});

describe('resolveMyStatus', () => {
  it.each(['accepted', 'tentative', 'declined', 'needsAction'] as const)('self %s', (status) => {
    expect(resolveMyStatus(makeRawEvent({ attendees: [self(status)] }))).toBe(status);
  });
  it('treats a self attendee with no response as needsAction', () => {
    expect(resolveMyStatus(makeRawEvent({ attendees: [self(undefined)] }))).toBe('needsAction');
  });
  it('is organizer when the user owns the event and has no attendee entry', () => {
    expect(
      resolveMyStatus(makeRawEvent({ attendees: undefined, organizer: { email: 'me@example.com', self: true } })),
    ).toBe('organizer');
  });
  it('the own RSVP wins over being the organizer', () => {
    expect(
      resolveMyStatus(makeRawEvent({ attendees: [self('declined')], organizer: { email: 'me@example.com', self: true } })),
    ).toBe('declined');
  });
  it('is unknown for a group invite with no self attendee', () => {
    expect(
      resolveMyStatus(
        makeRawEvent({
          organizer: { email: 'boss@example.com' },
          attendees: [{ email: 'team@example.com', responseStatus: 'needsAction' }, { email: 'boss@example.com', organizer: true }],
        }),
      ),
    ).toBe('unknown');
  });
});

describe('defaultCalendarEnabled', () => {
  it('primary is on', () => {
    expect(defaultCalendarEnabled({ id: 'me@example.com', primary: true })).toBe(true);
  });
  it('owned and selected is on', () => {
    expect(defaultCalendarEnabled({ id: 'c1@group.calendar.google.com', accessRole: 'owner', selected: true })).toBe(true);
  });
  it('owned but not selected or hidden is off', () => {
    expect(defaultCalendarEnabled({ id: 'c1', accessRole: 'owner', selected: false })).toBe(false);
    expect(defaultCalendarEnabled({ id: 'c1', accessRole: 'owner' })).toBe(false);
    expect(defaultCalendarEnabled({ id: 'c1', accessRole: 'owner', selected: true, hidden: true })).toBe(false);
  });
  it('shared calendars are off', () => {
    for (const accessRole of ['writer', 'reader'] as const) {
      expect(defaultCalendarEnabled({ id: 'colleague@example.com', accessRole, selected: true })).toBe(false);
    }
  });
  it('holiday calendars are off', () => {
    expect(
      defaultCalendarEnabled({ id: 'en.spain#holiday@group.v.calendar.google.com', accessRole: 'reader', selected: true }),
    ).toBe(false);
    expect(
      defaultCalendarEnabled({ id: 'es.spain#holiday@group.v.calendar.google.com', accessRole: 'owner', selected: true }),
    ).toBe(false);
  });
  it('freeBusyReader is off', () => {
    expect(defaultCalendarEnabled({ id: 'x@example.com', accessRole: 'freeBusyReader', selected: true })).toBe(false);
  });
});

describe('toCalendarInfo', () => {
  it('converts an entry', () => {
    expect(
      toCalendarInfo({ id: 'me@example.com', summary: 'me@example.com', primary: true, accessRole: 'owner', backgroundColor: '#123456' }),
    ).toEqual({
      id: 'me@example.com',
      name: 'me@example.com',
      primary: true,
      accessRole: 'owner',
      color: '#123456',
      enabled: true,
    });
  });
  it('prefers summaryOverride, then summary, then id for the name', () => {
    expect(toCalendarInfo({ id: 'a', summary: 'S', summaryOverride: 'O', accessRole: 'owner' })?.name).toBe('O');
    expect(toCalendarInfo({ id: 'a', summary: 'S', accessRole: 'owner' })?.name).toBe('S');
    expect(toCalendarInfo({ id: 'a', accessRole: 'owner' })?.name).toBe('a');
  });
  it('returns null for deleted or id-less entries', () => {
    expect(toCalendarInfo({ id: 'a', deleted: true })).toBeNull();
    expect(toCalendarInfo({ summary: 'x' })).toBeNull();
  });
  it('keeps the previous enabled choice, on or off', () => {
    const entry = { id: 'shared', accessRole: 'reader' as const, selected: true };
    expect(toCalendarInfo(entry)?.enabled).toBe(false);
    expect(toCalendarInfo(entry, makeCalendar({ id: 'shared', primary: false, accessRole: 'reader', enabled: true }))?.enabled).toBe(true);
    const owned = { id: 'mine', accessRole: 'owner' as const, selected: true };
    expect(toCalendarInfo(owned)?.enabled).toBe(true);
    expect(toCalendarInfo(owned, makeCalendar({ id: 'mine', primary: false, enabled: false }))?.enabled).toBe(false);
  });
  it('freeBusyReader is always off, even if previously enabled', () => {
    const prev = makeCalendar({ id: 'fb', primary: false, accessRole: 'owner', enabled: true });
    expect(toCalendarInfo({ id: 'fb', accessRole: 'freeBusyReader', selected: true }, prev)?.enabled).toBe(false);
  });
  it('marks the primary calendar', () => {
    expect(toCalendarInfo({ id: 'p', primary: true, accessRole: 'owner' })?.primary).toBe(true);
    expect(toCalendarInfo({ id: 'q', accessRole: 'owner' })?.primary).toBe(false);
  });
});

describe('sortCalendars', () => {
  it('orders primary, owned, shared, free/busy, each by name, without mutating the input', () => {
    const input = [
      makeCalendar({ id: 'fb', name: 'Aaa busy', primary: false, accessRole: 'freeBusyReader' }),
      makeCalendar({ id: 'r', name: 'Zed shared', primary: false, accessRole: 'reader' }),
      makeCalendar({ id: 'o2', name: 'Beta', primary: false, accessRole: 'owner' }),
      makeCalendar({ id: 'w', name: 'Alpha shared', primary: false, accessRole: 'writer' }),
      makeCalendar({ id: 'o1', name: 'Alpha', primary: false, accessRole: 'owner' }),
      makeCalendar({ id: 'p', name: 'Zzz primary', primary: true, accessRole: 'owner' }),
    ];
    const copy = [...input];
    expect(sortCalendars(input).map((c) => c.id)).toEqual(['p', 'o1', 'o2', 'w', 'r', 'fb']);
    expect(input).toEqual(copy);
  });
});
