import { ALARM_HEADSUP_PREFIX, ALARM_OPEN_PREFIX } from '../shared/constants';
import type {
  Decision,
  DocLink,
  HandledRecord,
  MeetingEvent,
  Override,
  PauseUntil,
  Settings,
  ViewEvent,
} from '../shared/types';
import { withAuthUser } from './links';

const MINUTE = 60_000;

export function isPaused(pauseUntil: PauseUntil, at: number): boolean {
  return pauseUntil === -1 || pauseUntil > at;
}

/** When the meeting should open: its start minus the lead time. */
export function openAtMs(event: MeetingEvent, settings: Settings): number {
  return event.startMs - settings.leadMinutes * MINUTE;
}

/**
 * However the settings are combined, a meeting stays openable for this long
 * after its open time. Without it, "open at the start" plus "never open late"
 * would leave a window of zero width that every alarm misses by milliseconds.
 * Two minutes also guarantees that the once-a-minute tick lands inside it.
 */
const OPEN_GRACE_MS = 2 * MINUTE;

/**
 * Last moment at which opening still makes sense: the late-join window after
 * the start (not past the end of the meeting), and never less than the grace
 * period after the open time.
 */
export function lateLimitMs(event: MeetingEvent, settings: Settings): number {
  const lateJoinEnd = Math.min(event.endMs, event.startMs + settings.lateJoinMinutes * MINUTE);
  return Math.max(event.startMs, openAtMs(event, settings) + OPEN_GRACE_MS, lateJoinEnd);
}

/**
 * Decides whether a meeting opens by itself.
 *
 * The pause is judged at the moment the meeting would open, so the popup can
 * say today that a meeting after the pause ends will still open.
 */
export function decide(
  event: MeetingEvent,
  settings: Settings,
  override: Override | undefined,
  pauseUntil: PauseUntil,
  now: number,
): Decision {
  if (!event.meetingUrl) return { willOpen: false, reason: 'no_link' };
  if (override === 'skip') return { willOpen: false, reason: 'skipped' };
  if (isPaused(pauseUntil, Math.max(now, openAtMs(event, settings)))) return { willOpen: false, reason: 'paused' };
  if (override === 'force') return { willOpen: true, reason: 'forced' };
  switch (event.myStatus) {
    case 'declined':
      return { willOpen: false, reason: 'declined' };
    case 'tentative':
      return settings.includeTentative ? { willOpen: true, reason: 'ok' } : { willOpen: false, reason: 'tentative' };
    case 'needsAction':
      return settings.includeUnanswered ? { willOpen: true, reason: 'ok' } : { willOpen: false, reason: 'unanswered' };
    default:
      return { willOpen: true, reason: 'ok' };
  }
}

/** The documents to open with a meeting, per the user's settings. */
export function selectDocs(event: MeetingEvent, settings: Settings): DocLink[] {
  return event.docs
    .filter((doc) => (doc.source === 'attachment' ? settings.openAttachments : settings.openDescriptionDocs))
    .map((doc) => (settings.useAuthUser ? { ...doc, url: withAuthUser(doc.url, event.accountEmail) } : doc));
}

export function joinUrl(event: MeetingEvent, settings: Settings): string | undefined {
  if (!event.meetingUrl) return undefined;
  return settings.useAuthUser ? withAuthUser(event.meetingUrl, event.accountEmail) : event.meetingUrl;
}

export interface PlanInput {
  events: MeetingEvent[];
  settings: Settings;
  overrides: Record<string, Override>;
  handled: Record<string, HandledRecord>;
  headsUpShown: Record<string, number>;
  pauseUntil: PauseUntil;
  now: number;
}

export interface Plan {
  /** Meetings whose open time has come and that have not been dealt with. */
  due: Array<{ event: MeetingEvent; decision: Decision }>;
  /** Meetings that would have opened but whose late-join window has passed. */
  missed: MeetingEvent[];
  /** Meetings for which a heads-up notification should be shown now. */
  headsUps: MeetingEvent[];
  /** One-shot alarms for everything still in the future. */
  alarms: Array<{ name: string; when: number }>;
}

/**
 * Works out, for one instant, everything the scheduler has to do. Pure: the
 * service worker calls it from every alarm and after every sync, then applies
 * the result. Calling it twice with the same input gives the same plan, which
 * is what makes missed alarms and worker restarts harmless.
 */
export function plan(input: PlanInput): Plan {
  const { events, settings, overrides, handled, headsUpShown, pauseUntil, now } = input;
  const result: Plan = { due: [], missed: [], headsUps: [], alarms: [] };

  for (const event of events) {
    if (!event.meetingUrl || handled[event.key]) continue;
    const decision = decide(event, settings, overrides[event.key], pauseUntil, now);
    const openAt = openAtMs(event, settings);

    if (now > lateLimitMs(event, settings)) {
      if (decision.willOpen) result.missed.push(event);
      continue;
    }
    if (now >= openAt) {
      result.due.push({ event, decision });
      continue;
    }

    result.alarms.push({ name: `${ALARM_OPEN_PREFIX}${event.key}`, when: openAt });

    // A heads-up only makes sense if it comes before the meeting opens.
    if (decision.willOpen && settings.headsUpMinutes > settings.leadMinutes && !headsUpShown[event.key]) {
      const headsUpAt = event.startMs - settings.headsUpMinutes * MINUTE;
      if (now >= headsUpAt) result.headsUps.push(event);
      else result.alarms.push({ name: `${ALARM_HEADSUP_PREFIX}${event.key}`, when: headsUpAt });
    }
  }
  return result;
}

export interface ViewInput {
  events: MeetingEvent[];
  settings: Settings;
  overrides: Record<string, Override>;
  handled: Record<string, HandledRecord>;
  pauseUntil: PauseUntil;
  now: number;
}

/** Events as the popup shows them: not yet finished, with decision and links. */
export function toViewEvents(input: ViewInput): ViewEvent[] {
  const { events, settings, overrides, handled, pauseUntil, now } = input;
  return events
    .filter((event) => event.endMs > now)
    .map((event) => {
      const override = overrides[event.key];
      const view: ViewEvent = {
        ...event,
        docs: selectDocs(event, settings),
        decision: decide(event, settings, override, pauseUntil, now),
        openAtMs: openAtMs(event, settings),
        lateLimitMs: lateLimitMs(event, settings),
      };
      const url = joinUrl(event, settings);
      if (url) view.joinUrl = url;
      if (override) view.override = override;
      const record = handled[event.key];
      if (record) view.handled = record;
      return view;
    });
}

/** The next meeting that will open by itself and has not been handled yet. */
export function nextToOpen(events: ViewEvent[]): ViewEvent | undefined {
  return events.find((event) => event.decision.willOpen && !event.handled);
}
