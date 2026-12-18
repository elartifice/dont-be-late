import { describe, expect, it } from 'vitest';
import { mergeBuckets } from '../../src/core/merge';
import { TEST_ACCOUNT_ID, TEST_CALENDAR_ID } from '../../src/shared/constants';
import type { Bucket, MeetingEvent } from '../../src/shared/types';
import { at, makeAccount, makeCalendar, makeEvent, MIN } from './helpers';

const bucket = (accountId: string, calendarId: string, events: MeetingEvent[]): Bucket => ({
  accountId,
  calendarId,
  fetchedAt: 0,
  events,
});

const accA = makeAccount({ id: 'A', email: 'a@example.com', calendars: [makeCalendar({ id: 'a@example.com' })] });
const accB = makeAccount({ id: 'B', email: 'b@example.com', calendars: [makeCalendar({ id: 'b@example.com' })] });

const evA = (over: Partial<MeetingEvent> = {}): MeetingEvent =>
  makeEvent({ accountId: 'A', accountEmail: 'a@example.com', calendarId: 'a@example.com', ...over });
const evB = (over: Partial<MeetingEvent> = {}): MeetingEvent =>
  makeEvent({ accountId: 'B', accountEmail: 'b@example.com', calendarId: 'b@example.com', ...over });

describe('mergeBuckets', () => {
  it('returns nothing for no buckets', () => {
    expect(mergeBuckets([], [accA])).toEqual([]);
  });

  it('keeps the accepted copy when the other account declined', () => {
    const merged = mergeBuckets(
      [bucket('A', 'a@example.com', [evA({ myStatus: 'declined' })]), bucket('B', 'b@example.com', [evB({ myStatus: 'accepted' })])],
      [accA, accB],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.accountId).toBe('B');
    expect(merged[0]?.myStatus).toBe('accepted');
  });

  it('does not depend on bucket order', () => {
    const buckets = [
      bucket('B', 'b@example.com', [evB({ myStatus: 'accepted' })]),
      bucket('A', 'a@example.com', [evA({ myStatus: 'declined' })]),
    ];
    expect(mergeBuckets(buckets, [accA, accB])[0]?.accountId).toBe('B');
    expect(mergeBuckets([...buckets].reverse(), [accA, accB])[0]?.accountId).toBe('B');
  });

  it('a decline on the own calendar beats a shared copy without RSVP', () => {
    const shared = makeAccount({
      id: 'A',
      email: 'a@example.com',
      calendars: [makeCalendar({ id: 'a@example.com' }), makeCalendar({ id: 'team@example.com', primary: false, accessRole: 'reader' })],
    });
    const own = evA({ myStatus: 'declined' });
    const team = evA({ calendarId: 'team@example.com', calendarPrimary: false, myStatus: 'unknown' });
    for (const buckets of [
      [bucket('A', 'a@example.com', [own]), bucket('A', 'team@example.com', [team])],
      [bucket('A', 'team@example.com', [team]), bucket('A', 'a@example.com', [own])],
    ]) {
      const merged = mergeBuckets(buckets, [shared]);
      expect(merged).toHaveLength(1);
      expect(merged[0]?.myStatus).toBe('declined');
      expect(merged[0]?.calendarId).toBe('a@example.com');
    }
  });

  it('prefers a copy with a meeting link when statuses tie', () => {
    const noLink = evA({ meetingUrl: undefined, provider: undefined });
    const withLink = evB();
    const merged = mergeBuckets(
      [bucket('A', 'a@example.com', [noLink]), bucket('B', 'b@example.com', [withLink])],
      [accA, accB],
    );
    expect(merged[0]?.meetingUrl).toBeDefined();
  });

  it('is deterministic on a full tie (earlier account wins)', () => {
    const buckets = [bucket('B', 'b@example.com', [evB()]), bucket('A', 'a@example.com', [evA()])];
    expect(mergeBuckets(buckets, [accA, accB])[0]?.accountId).toBe('A');
    expect(mergeBuckets([...buckets].reverse(), [accA, accB])[0]?.accountId).toBe('A');
  });

  it('excludes disabled calendars', () => {
    const off = makeAccount({ id: 'A', calendars: [makeCalendar({ id: 'a@example.com', enabled: false })] });
    expect(mergeBuckets([bucket('A', 'a@example.com', [evA()])], [off])).toEqual([]);
  });

  it('excludes calendars unknown to the account and removed accounts', () => {
    expect(mergeBuckets([bucket('A', 'other@example.com', [evA()])], [accA])).toEqual([]);
    expect(mergeBuckets([bucket('GONE', 'x', [evA({ accountId: 'GONE' })])], [accA])).toEqual([]);
  });

  it('always includes the test account bucket', () => {
    const test = makeEvent({ accountId: TEST_ACCOUNT_ID, calendarId: TEST_CALENDAR_ID, iCalUID: 'test', title: 'Test meeting' });
    expect(mergeBuckets([bucket(TEST_ACCOUNT_ID, TEST_CALENDAR_ID, [test])], [])).toEqual([test]);
  });

  it('sorts by start time, then title', () => {
    const s = at(2030, 5, 14, 9);
    const e1 = evA({ iCalUID: 'u1', startMs: s + 60 * MIN, key: `u1|${s + 60 * MIN}`, title: 'Late' });
    const e2 = evA({ iCalUID: 'u2', startMs: s, key: `u2|${s}`, title: 'Zebra' });
    const e3 = evA({ iCalUID: 'u3', startMs: s, key: `u3|${s}`, title: 'Alpha' });
    const merged = mergeBuckets([bucket('A', 'a@example.com', [e1, e2, e3])], [accA]);
    expect(merged.map((e) => e.title)).toEqual(['Alpha', 'Zebra', 'Late']);
  });

  it('keeps recurring occurrences (same iCalUID, different start) separate', () => {
    const d1 = at(2030, 5, 14, 10);
    const d2 = at(2030, 5, 21, 10);
    const merged = mergeBuckets(
      [bucket('A', 'a@example.com', [evA({ startMs: d1 }), evA({ startMs: d2 })]), bucket('B', 'b@example.com', [evB({ startMs: d1 }), evB({ startMs: d2 })])],
      [accA, accB],
    );
    expect(merged.map((e) => e.startMs)).toEqual([d1, d2]);
  });
});
