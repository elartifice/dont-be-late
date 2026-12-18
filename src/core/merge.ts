import { TEST_ACCOUNT_ID } from '../shared/constants';
import type { Account, Bucket, MeetingEvent, MyStatus } from '../shared/types';

/**
 * When the same meeting shows up more than once (invited on two accounts, or
 * visible on a shared calendar as well as the user's own), one copy has to
 * speak for it. The user's own answer always beats a copy that carries no
 * answer, so a declined invitation is not resurrected by a team calendar,
 * while an acceptance on any account wins over a decline on another.
 */
const STATUS_RANK: Record<MyStatus, number> = {
  accepted: 5,
  organizer: 4,
  tentative: 3,
  needsAction: 2,
  declined: 1,
  unknown: 0,
};

function better(candidate: MeetingEvent, current: MeetingEvent, accountOrder: Map<string, number>): boolean {
  const byStatus = STATUS_RANK[candidate.myStatus] - STATUS_RANK[current.myStatus];
  if (byStatus !== 0) return byStatus > 0;
  // A copy with a call link beats one without (guests can lack conference data).
  const byLink = Number(Boolean(candidate.meetingUrl)) - Number(Boolean(current.meetingUrl));
  if (byLink !== 0) return byLink > 0;
  const byPrimary = Number(candidate.calendarPrimary) - Number(current.calendarPrimary);
  if (byPrimary !== 0) return byPrimary > 0;
  const order = (event: MeetingEvent): number => accountOrder.get(event.accountId) ?? Number.MAX_SAFE_INTEGER;
  if (order(candidate) !== order(current)) return order(candidate) < order(current);
  return candidate.calendarId < current.calendarId;
}

/**
 * Merges per-calendar buckets into one list: only calendars that are still
 * connected and enabled, one entry per meeting occurrence, sorted by start.
 */
export function mergeBuckets(buckets: Bucket[], accounts: Account[]): MeetingEvent[] {
  const accountOrder = new Map(accounts.map((account, index) => [account.id, index]));
  const enabled = new Set<string>();
  for (const account of accounts) {
    for (const calendar of account.calendars) {
      if (calendar.enabled) enabled.add(`${account.id}::${calendar.id}`);
    }
  }

  const byKey = new Map<string, MeetingEvent>();
  for (const bucket of buckets) {
    const watched = bucket.accountId === TEST_ACCOUNT_ID || enabled.has(`${bucket.accountId}::${bucket.calendarId}`);
    if (!watched) continue;
    for (const event of bucket.events) {
      const current = byKey.get(event.key);
      if (!current || better(event, current, accountOrder)) byKey.set(event.key, event);
    }
  }
  return [...byKey.values()].sort(
    (a, b) => a.startMs - b.startMs || a.title.localeCompare(b.title) || a.key.localeCompare(b.key),
  );
}
