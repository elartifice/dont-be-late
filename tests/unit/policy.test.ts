import { describe, expect, it } from 'vitest';
import {
  decide,
  isPaused,
  joinUrl,
  lateLimitMs,
  nextToOpen,
  openAtMs,
  plan,
  selectDocs,
  toViewEvents,
  type PlanInput,
} from '../../src/core/policy';
import type { DecisionReason, DocLink, MeetingEvent, MyStatus } from '../../src/shared/types';
import { HOUR, makeEvent, makeSettings, MIN, T0 } from './helpers';

const settings = makeSettings({ leadMinutes: 1, lateJoinMinutes: 10, headsUpMinutes: 0 });
const openAt = T0 - MIN;

describe('isPaused / openAtMs / lateLimitMs', () => {
  it('pause semantics', () => {
    expect(isPaused(0, T0)).toBe(false);
    expect(isPaused(-1, T0)).toBe(true);
    expect(isPaused(T0 + 1, T0)).toBe(true);
    expect(isPaused(T0, T0)).toBe(false);
    expect(isPaused(T0 - 1, T0)).toBe(false);
  });
  it('open time is start minus lead', () => {
    expect(openAtMs(makeEvent(), makeSettings({ leadMinutes: 3 }))).toBe(T0 - 3 * MIN);
    expect(openAtMs(makeEvent(), makeSettings({ leadMinutes: 0 }))).toBe(T0);
  });
  it('late limit is start plus window, capped at the end, never before start', () => {
    expect(lateLimitMs(makeEvent(), makeSettings({ lateJoinMinutes: 10 }))).toBe(T0 + 10 * MIN);
    expect(lateLimitMs(makeEvent({ endMs: T0 + 5 * MIN }), makeSettings({ lateJoinMinutes: 10 }))).toBe(T0 + 5 * MIN);
    // "Never open late" still leaves two minutes after the open time (start minus the 1 min lead).
    expect(lateLimitMs(makeEvent(), makeSettings({ lateJoinMinutes: 0 }))).toBe(T0 + MIN);
    expect(lateLimitMs(makeEvent(), makeSettings({ leadMinutes: 0, lateJoinMinutes: 0 }))).toBe(T0 + 2 * MIN);
  });
});

describe('decide', () => {
  const d = (over: Partial<MeetingEvent>, o?: 'skip' | 'force', pause = 0, now = T0 - 5 * MIN, s = settings) =>
    decide(makeEvent(over), s, o, pause, now);

  it('ok for accepted and organizer and unknown', () => {
    for (const myStatus of ['accepted', 'organizer', 'unknown'] as MyStatus[]) {
      expect(d({ myStatus })).toEqual({ willOpen: true, reason: 'ok' });
    }
  });
  it('declined', () => {
    expect(d({ myStatus: 'declined' })).toEqual({ willOpen: false, reason: 'declined' });
  });
  it('tentative follows includeTentative', () => {
    expect(d({ myStatus: 'tentative' }, undefined, 0, T0, makeSettings({ includeTentative: true }))).toEqual({ willOpen: true, reason: 'ok' });
    expect(d({ myStatus: 'tentative' }, undefined, 0, T0, makeSettings({ includeTentative: false }))).toEqual({ willOpen: false, reason: 'tentative' });
  });
  it('needsAction follows includeUnanswered', () => {
    expect(d({ myStatus: 'needsAction' }, undefined, 0, T0, makeSettings({ includeUnanswered: false }))).toEqual({ willOpen: false, reason: 'unanswered' });
    expect(d({ myStatus: 'needsAction' }, undefined, 0, T0, makeSettings({ includeUnanswered: true }))).toEqual({ willOpen: true, reason: 'ok' });
  });
  it('no_link wins over everything, including force', () => {
    expect(d({ meetingUrl: undefined, provider: undefined }, 'force')).toEqual({ willOpen: false, reason: 'no_link' });
    expect(d({ meetingUrl: undefined, provider: undefined, myStatus: 'declined' })).toEqual({ willOpen: false, reason: 'no_link' });
  });
  it('skip override', () => {
    expect(d({}, 'skip')).toEqual({ willOpen: false, reason: 'skipped' });
  });
  it('force beats declined / tentative / unanswered', () => {
    for (const myStatus of ['declined', 'needsAction', 'tentative'] as MyStatus[]) {
      expect(
        d({ myStatus }, 'force', 0, T0, makeSettings({ includeTentative: false, includeUnanswered: false })),
      ).toEqual({ willOpen: true, reason: 'forced' });
    }
  });
  it('force does not beat pause', () => {
    expect(d({}, 'force', -1)).toEqual({ willOpen: false, reason: 'paused' });
  });
  it('indefinite pause', () => {
    expect(d({}, undefined, -1)).toEqual({ willOpen: false, reason: 'paused' });
  });
  it('pause is judged at the open time, not now', () => {
    // Paused until 09:57; the meeting opens at 09:59 -> still opens.
    expect(d({}, undefined, T0 - 3 * MIN, T0 - 30 * MIN)).toEqual({ willOpen: true, reason: 'ok' });
    // Paused until 10:30; opens at 09:59 -> paused.
    expect(d({}, undefined, T0 + 30 * MIN, T0 - 30 * MIN)).toEqual({ willOpen: false, reason: 'paused' });
  });
  it('after the open time, the pause is judged at now', () => {
    expect(d({}, undefined, T0 + 3 * MIN, T0 + 1 * MIN)).toEqual({ willOpen: false, reason: 'paused' });
    expect(d({}, undefined, T0 + 3 * MIN, T0 + 4 * MIN)).toEqual({ willOpen: true, reason: 'ok' });
  });
  it('skip beats pause reason', () => {
    expect(d({}, 'skip', -1).reason).toBe('skipped');
  });
  it('covers every DecisionReason', () => {
    const seen = new Set<DecisionReason>([
      d({}).reason,
      d({}, 'force').reason,
      d({ meetingUrl: undefined }).reason,
      d({ myStatus: 'declined' }).reason,
      d({ myStatus: 'tentative' }, undefined, 0, T0, makeSettings({ includeTentative: false })).reason,
      d({ myStatus: 'needsAction' }).reason,
      d({}, 'skip').reason,
      d({}, undefined, -1).reason,
    ]);
    expect([...seen].sort()).toEqual(['declined', 'forced', 'no_link', 'ok', 'paused', 'skipped', 'tentative', 'unanswered']);
  });
});

describe('plan', () => {
  const base = (over: Partial<PlanInput> = {}): PlanInput => ({
    events: [makeEvent()],
    settings,
    overrides: {},
    handled: {},
    headsUpShown: {},
    pauseUntil: 0,
    now: T0 - 30 * MIN,
    ...over,
  });
  const key = makeEvent().key;

  it('schedules an open alarm at start minus lead before the open time', () => {
    const p = plan(base());
    expect(p.due).toEqual([]);
    expect(p.missed).toEqual([]);
    expect(p.alarms).toEqual([{ name: `open|${key}`, when: openAt }]);
  });
  it('is due exactly at the open time, with no alarm', () => {
    const p = plan(base({ now: openAt }));
    expect(p.due).toHaveLength(1);
    expect(p.due[0]?.decision).toEqual({ willOpen: true, reason: 'ok' });
    expect(p.alarms).toEqual([]);
  });
  it('is still a future alarm one millisecond before the open time', () => {
    const p = plan(base({ now: openAt - 1 }));
    expect(p.due).toEqual([]);
    expect(p.alarms).toHaveLength(1);
  });
  it('is due at the start and inside the late-join window, including its last instant', () => {
    expect(plan(base({ now: T0 })).due).toHaveLength(1);
    expect(plan(base({ now: T0 + 5 * MIN })).due).toHaveLength(1);
    expect(plan(base({ now: T0 + 10 * MIN })).due).toHaveLength(1);
  });
  it('is missed after the late-join window when it would have opened', () => {
    const p = plan(base({ now: T0 + 10 * MIN + 1 }));
    expect(p.due).toEqual([]);
    expect(p.missed).toHaveLength(1);
  });
  it('is silently ignored after the window when it would not have opened', () => {
    for (const ev of [makeEvent({ myStatus: 'declined' })]) {
      const p = plan(base({ events: [ev], now: T0 + 11 * MIN }));
      expect(p.missed).toEqual([]);
      expect(p.due).toEqual([]);
    }
    const skipped = plan(base({ overrides: { [key]: 'skip' }, now: T0 + 11 * MIN }));
    expect(skipped.missed).toEqual([]);
  });
  it('late limit never goes beyond the meeting end', () => {
    const short = makeEvent({ endMs: T0 + 4 * MIN });
    expect(plan(base({ events: [short], now: T0 + 4 * MIN })).due).toHaveLength(1);
    const after = plan(base({ events: [short], now: T0 + 4 * MIN + 1 }));
    expect(after.due).toEqual([]);
    expect(after.missed).toHaveLength(1);
  });
  it('with lateJoinMinutes 0, a meeting stays openable for the two-minute grace after its open time', () => {
    const s = makeSettings({ lateJoinMinutes: 0 });
    expect(plan(base({ settings: s, now: T0 })).due).toHaveLength(1);
    expect(plan(base({ settings: s, now: T0 + 1 })).due).toHaveLength(1);
    expect(plan(base({ settings: s, now: T0 + MIN + 1 })).missed).toHaveLength(1);
  });
  it('opening at the start with no late joining still leaves a usable window', () => {
    // An alarm set for the start fires a few milliseconds after it.
    const s = makeSettings({ leadMinutes: 0, lateJoinMinutes: 0 });
    expect(plan(base({ settings: s, now: T0 - 1 })).alarms).toHaveLength(1);
    expect(plan(base({ settings: s, now: T0 + 250 })).due).toHaveLength(1);
    expect(plan(base({ settings: s, now: T0 + 2 * MIN + 1 })).missed).toHaveLength(1);
  });
  it('ignores handled events and events without a link', () => {
    const handled = { [key]: { action: 'opened' as const, at: openAt } };
    expect(plan(base({ handled, now: openAt })).due).toEqual([]);
    expect(plan(base({ handled, now: T0 - 30 * MIN })).alarms).toEqual([]);
    expect(plan(base({ handled, now: T0 + HOUR })).missed).toEqual([]);
    const noLink = makeEvent({ meetingUrl: undefined, provider: undefined });
    const p = plan(base({ events: [noLink], now: openAt }));
    expect(p).toEqual({ due: [], missed: [], headsUps: [], alarms: [] });
  });
  it('reports non-opening decisions as due so the scheduler can record them', () => {
    const p = plan(base({ overrides: { [key]: 'skip' }, now: openAt }));
    expect(p.due[0]?.decision.reason).toBe('skipped');
    const decl = plan(base({ events: [makeEvent({ myStatus: 'declined' })], now: openAt }));
    expect(decl.due[0]?.decision.reason).toBe('declined');
  });
  it('a pause covering the open time makes it due with reason paused', () => {
    const p = plan(base({ pauseUntil: -1, now: openAt }));
    expect(p.due[0]?.decision).toEqual({ willOpen: false, reason: 'paused' });
  });
  it('a pause that ends before the open time does not stop it', () => {
    const p = plan(base({ pauseUntil: T0 - 20 * MIN, now: T0 - 30 * MIN }));
    expect(p.alarms).toHaveLength(1);
    expect(plan(base({ pauseUntil: T0 - 20 * MIN, now: openAt })).due[0]?.decision.willOpen).toBe(true);
  });
  it('plans several events independently', () => {
    const later = makeEvent({ iCalUID: 'u2', startMs: T0 + HOUR, endMs: T0 + 90 * MIN, key: `u2|${T0 + HOUR}` });
    const p = plan(base({ events: [makeEvent(), later], now: openAt }));
    expect(p.due).toHaveLength(1);
    expect(p.alarms).toEqual([{ name: `open|${later.key}`, when: later.startMs - MIN }]);
  });

  describe('heads-up', () => {
    const hs = makeSettings({ leadMinutes: 1, lateJoinMinutes: 10, headsUpMinutes: 5 });
    it('schedules a headsup alarm at start minus headsUpMinutes', () => {
      const p = plan(base({ settings: hs, now: T0 - 30 * MIN }));
      expect(p.alarms).toEqual([
        { name: `open|${key}`, when: openAt },
        { name: `headsup|${key}`, when: T0 - 5 * MIN },
      ]);
      expect(p.headsUps).toEqual([]);
    });
    it('fires once the heads-up time has come (and before the open time)', () => {
      const p = plan(base({ settings: hs, now: T0 - 5 * MIN }));
      expect(p.headsUps.map((e) => e.key)).toEqual([key]);
      expect(p.alarms.map((a) => a.name)).toEqual([`open|${key}`]);
      expect(plan(base({ settings: hs, now: T0 - 2 * MIN })).headsUps).toHaveLength(1);
    });
    it('not when already shown', () => {
      const p = plan(base({ settings: hs, now: T0 - 3 * MIN, headsUpShown: { [key]: 1 } }));
      expect(p.headsUps).toEqual([]);
      expect(p.alarms.map((a) => a.name)).toEqual([`open|${key}`]);
    });
    it('not once the meeting is due', () => {
      expect(plan(base({ settings: hs, now: openAt })).headsUps).toEqual([]);
    });
    it('only when headsUpMinutes is greater than leadMinutes', () => {
      for (const s of [makeSettings({ leadMinutes: 5, headsUpMinutes: 5 }), makeSettings({ leadMinutes: 10, headsUpMinutes: 5 }), makeSettings({ headsUpMinutes: 0 })]) {
        const p = plan(base({ settings: s, now: T0 - 30 * MIN }));
        expect(p.alarms.some((a) => a.name.startsWith('headsup|'))).toBe(false);
        expect(plan(base({ settings: s, now: T0 - 6 * MIN })).headsUps).toEqual([]);
      }
    });
    it('not for meetings that will not open', () => {
      const declined = makeEvent({ myStatus: 'declined' });
      const p = plan(base({ settings: hs, events: [declined], now: T0 - 3 * MIN }));
      expect(p.headsUps).toEqual([]);
      expect(p.alarms.some((a) => a.name.startsWith('headsup|'))).toBe(false);
    });
  });
});

describe('selectDocs / joinUrl', () => {
  const docs: DocLink[] = [
    { url: 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQr/edit', title: 'Att', source: 'attachment' },
    { url: 'https://docs.google.com/spreadsheets/d/1ZzYyXxWwVvUuTtSsRr/edit', title: 'Desc', source: 'description' },
    { url: 'https://example.com/deck.pdf', title: 'Ext', source: 'attachment' },
  ];
  const ev = makeEvent({ docs });
  it('filters by source per settings', () => {
    expect(selectDocs(ev, makeSettings({ openAttachments: true, openDescriptionDocs: false, useAuthUser: false })).map((d) => d.title)).toEqual(['Att', 'Ext']);
    expect(selectDocs(ev, makeSettings({ openAttachments: false, openDescriptionDocs: true, useAuthUser: false })).map((d) => d.title)).toEqual(['Desc']);
    expect(selectDocs(ev, makeSettings({ openAttachments: false, openDescriptionDocs: false }))).toEqual([]);
  });
  it('applies authuser to Google docs only, and does not mutate the event', () => {
    const out = selectDocs(ev, makeSettings({ useAuthUser: true }));
    expect(new URL(out[0]!.url).searchParams.get('authuser')).toBe('me@example.com');
    expect(out[2]?.url).toBe('https://example.com/deck.pdf');
    expect(ev.docs[0]?.url).not.toContain('authuser');
  });
  it('joinUrl applies authuser according to the setting', () => {
    expect(new URL(joinUrl(ev, makeSettings({ useAuthUser: true }))!).searchParams.get('authuser')).toBe('me@example.com');
    expect(joinUrl(ev, makeSettings({ useAuthUser: false }))).toBe(ev.meetingUrl);
    expect(joinUrl(makeEvent({ meetingUrl: undefined }), settings)).toBeUndefined();
  });
  it('joinUrl leaves Zoom links alone', () => {
    expect(joinUrl(makeEvent({ meetingUrl: 'https://zoom.us/j/123456789' }), makeSettings({ useAuthUser: true }))).toBe('https://zoom.us/j/123456789');
  });
});

describe('toViewEvents', () => {
  const input = (events: MeetingEvent[], over = {}) => ({
    events,
    settings: makeSettings({ useAuthUser: true, openAttachments: false }),
    overrides: {},
    handled: {},
    pauseUntil: 0,
    now: T0 - 10 * MIN,
    ...over,
  });
  it('drops finished events but keeps running ones', () => {
    const past = makeEvent({ iCalUID: 'p', startMs: T0 - 2 * HOUR, endMs: T0 - HOUR, key: 'p|1' });
    const running = makeEvent({ iCalUID: 'r', startMs: T0 - 5 * MIN, endMs: T0 + 25 * MIN, key: 'r|1' });
    const out = toViewEvents(input([past, running], { now: T0 }));
    expect(out.map((e) => e.key)).toEqual(['r|1']);
    expect(toViewEvents(input([running], { now: running.endMs }))).toEqual([]);
  });
  it('adds decision, openAtMs, joinUrl, override and handled', () => {
    const ev = makeEvent();
    const handled = { [ev.key]: { action: 'opened' as const, at: 5 } };
    const [view] = toViewEvents(input([ev], { overrides: { [ev.key]: 'skip' }, handled }));
    expect(view?.decision).toEqual({ willOpen: false, reason: 'skipped' });
    expect(view?.openAtMs).toBe(openAt);
    // The popup uses this to stop offering "Open anyway" once it can no longer happen.
    expect(view?.lateLimitMs).toBe(lateLimitMs(ev, input([ev]).settings));
    expect(view?.lateLimitMs).toBeGreaterThan(ev.startMs);
    expect(view?.override).toBe('skip');
    expect(view?.handled).toEqual({ action: 'opened', at: 5 });
    expect(new URL(view!.joinUrl!).searchParams.get('authuser')).toBe('me@example.com');
  });
  it('omits optional fields when not applicable', () => {
    const [view] = toViewEvents(input([makeEvent({ meetingUrl: undefined, provider: undefined })]));
    expect(view?.joinUrl).toBeUndefined();
    expect(view?.override).toBeUndefined();
    expect(view?.handled).toBeUndefined();
    expect(view?.decision.reason).toBe('no_link');
  });
  it('applies doc settings', () => {
    const docs: DocLink[] = [
      { url: 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQr/edit', title: 'A', source: 'attachment' },
      { url: 'https://docs.google.com/spreadsheets/d/1ZzYyXxWwVvUuTtSsRr/edit', title: 'D', source: 'description' },
    ];
    const [view] = toViewEvents(input([makeEvent({ docs })]));
    expect(view?.docs.map((d) => d.title)).toEqual(['D']);
    expect(view?.docs[0]?.url).toContain('authuser=');
  });
  it('shows a meeting after the pause ends as opening', () => {
    const [view] = toViewEvents(input([makeEvent()], { pauseUntil: T0 - 5 * MIN }));
    expect(view?.decision.willOpen).toBe(true);
    const [paused] = toViewEvents(input([makeEvent()], { pauseUntil: -1 }));
    expect(paused?.decision.reason).toBe('paused');
  });
});

describe('nextToOpen', () => {
  const views = (list: Array<Partial<MeetingEvent> & { willOpen: boolean; handled?: boolean }>) =>
    toViewEvents({
      events: list.map((x, i) => makeEvent({ iCalUID: `u${i}`, key: `u${i}|${i}`, startMs: T0 + i * HOUR, endMs: T0 + i * HOUR + 30 * MIN, myStatus: x.willOpen ? 'accepted' : 'declined' })),
      settings: makeSettings(),
      overrides: {},
      handled: Object.fromEntries(list.flatMap((x, i) => (x.handled ? [[`u${i}|${i}`, { action: 'opened' as const, at: 1 }]] : []))),
      pauseUntil: 0,
      now: T0 - HOUR,
    });
  it('skips events that will not open or are handled', () => {
    expect(nextToOpen(views([{ willOpen: false }, { willOpen: true, handled: true }, { willOpen: true }]))?.key).toBe('u2|2');
  });
  it('is undefined when nothing qualifies', () => {
    expect(nextToOpen(views([{ willOpen: false }]))).toBeUndefined();
    expect(nextToOpen([])).toBeUndefined();
  });
});
