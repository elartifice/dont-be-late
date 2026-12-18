/**
 * Which meetings open by themselves: the answer the user gave to the
 * invitation, the choices made in the popup, the pause, and how late is too late.
 */
import { eventKey, expect, meeting, test } from './fixtures';
import {
  ANA,
  asAccount,
  connect,
  eventRow,
  linkOf,
  navigationsTo,
  openPopup,
  setSetting,
  sleep,
  startOf,
  webUrls,
} from './helpers';

test.describe('answers to the invitation', () => {
  test('accepted, maybe and own meetings open; unanswered and declined ones stay closed', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const accepted = mock.addEvent(ANA, meeting({ startsIn: 10, title: 'Accepted', rsvp: 'accepted' }));
    const maybe = mock.addEvent(ANA, meeting({ startsIn: 12, title: 'Maybe', rsvp: 'tentative' }));
    const own = mock.addEvent(ANA, meeting({ startsIn: 14, title: 'My own', rsvp: 'organizer' }));
    const noGuests = mock.addEvent(ANA, meeting({ startsIn: 16, title: 'Not on the guest list', rsvp: 'none' }));
    const unanswered = mock.addEvent(ANA, meeting({ startsIn: 18, title: 'Unanswered', rsvp: 'needsAction' }));
    const declined = mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Declined', rsvp: 'declined' }));
    await connect(ext, mock, ANA);

    expect(await webUrls(ext)).toEqual([accepted, maybe, own, noGuests].map((event) => asAccount(linkOf(event), ANA)));

    const popup = await openPopup(ext);
    const unansweredRow = eventRow(popup, eventKey(unanswered));
    await expect(unansweredRow).toHaveAttribute('data-will-open', 'false');
    await expect(unansweredRow).toHaveAttribute('data-reason', 'unanswered');
    await expect(unansweredRow.getByTestId('event-status')).toHaveText('Not answered');
    await expect(unansweredRow.getByTestId('event-toggle')).toHaveText('Open anyway');
    const declinedRow = eventRow(popup, eventKey(declined));
    await expect(declinedRow).toHaveAttribute('data-reason', 'declined');
    await expect(declinedRow.getByTestId('event-status')).toHaveText('Declined');
    // Not opening them is not a final word: neither is recorded as dealt with.
    const handled = (await ext.storage()).handled ?? {};
    expect(handled[eventKey(unanswered)]).toBeUndefined();
    expect(handled[eventKey(declined)]).toBeUndefined();
  });

  test('"maybe" meetings stay closed once that setting is off', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const options = await connect(ext, mock, ANA);
    await setSetting(ext, options, 'includeTentative', false);
    const maybe = mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Maybe', rsvp: 'tentative' }));
    await ext.dbl.syncAll();

    expect(await webUrls(ext)).toEqual([]);
    const popup = await openPopup(ext);
    const row = eventRow(popup, eventKey(maybe));
    await expect(row).toHaveAttribute('data-reason', 'tentative');
    await expect(row.getByTestId('event-status')).toHaveText('Maybe');

    // Switching the setting back on opens it, because it is still on time.
    await setSetting(ext, options, 'includeTentative', true);
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(maybe), ANA)]);
  });

  test('unanswered invitations open once that setting is on', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const options = await connect(ext, mock, ANA);
    const unanswered = mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Unanswered', rsvp: 'needsAction' }));
    await ext.dbl.syncAll();
    expect(await webUrls(ext)).toEqual([]);

    await setSetting(ext, options, 'includeUnanswered', true);
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(unanswered), ANA)]);
  });

  test('an invitation accepted after its opening time still opens at the next sync', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const event = mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Late yes', rsvp: 'needsAction' }));
    await connect(ext, mock, ANA);
    expect(await webUrls(ext)).toEqual([]);

    mock.updateEvent(ANA, event.id ?? '', {
      attendees: [{ email: 'host@example.org', organizer: true, responseStatus: 'accepted' }, { email: ANA, self: true, responseStatus: 'accepted' }],
    });
    await ext.dbl.syncAll();
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(event), ANA)]);
  });
});

test.describe('choices in the popup', () => {
  test('Skip keeps a meeting closed when its time comes; Undo opens it while it is still on time', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const event = mock.addEvent(ANA, meeting({ startsIn: 63, title: 'Skippable' }));
    const key = eventKey(event);
    await connect(ext, mock, ANA);

    const popup = await openPopup(ext);
    const row = eventRow(popup, key);
    await expect(row.getByTestId('event-toggle')).toHaveText('Skip');
    await row.getByTestId('event-toggle').click();
    await expect(row).toHaveAttribute('data-reason', 'skipped');
    await expect(row).toHaveAttribute('data-will-open', 'false');
    await expect(row.getByTestId('event-status')).toHaveText('Skipped');
    await expect(row.getByTestId('event-toggle')).toHaveText('Undo');
    expect((await ext.storage()).overrides).toEqual({ [key]: 'skip' });

    // Let the opening time pass.
    await sleep(Math.max(0, startOf(event) - 60_000 - Date.now()) + 300);
    await ext.dbl.runScheduler();
    expect(await webUrls(ext)).toEqual([]);
    await expect(row).toHaveAttribute('data-handled', 'skipped');
    await expect(row.getByTestId('event-toggle')).toHaveText('Undo');

    await row.getByTestId('event-toggle').click();
    await expect(row).toHaveAttribute('data-handled', 'opened');
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(event), ANA)]);
    expect((await ext.storage()).overrides).toEqual({});
  });

  test('Skip and Undo before the opening time leave the meeting armed', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const event = mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'Later' }));
    const key = eventKey(event);
    await connect(ext, mock, ANA);
    const popup = await openPopup(ext);
    const row = eventRow(popup, key);
    const toggle = row.getByTestId('event-toggle');

    await expect(row).toContainText('Opens by itself at');
    await toggle.click();
    await expect(toggle).toHaveText('Undo');
    await expect(row).not.toContainText('Opens by itself');
    expect((await ext.badge()).text).toBe('');
    expect((await ext.alarms()).map((alarm) => alarm.name)).toContain(`open|${key}`);

    await toggle.click();
    await expect(toggle).toHaveText('Skip');
    await expect(row).toHaveAttribute('data-will-open', 'true');
    await expect(row).toHaveAttribute('data-reason', 'ok');
    await expect(row).toContainText('Opens by itself at');
    await expect(row.getByTestId('event-status')).toHaveCount(0);
    expect((await ext.badge()).text).toBe('30m');
    expect((await ext.alarms()).map((alarm) => alarm.name)).toContain(`open|${key}`);
  });

  test('"Open anyway" arms a declined meeting, "Don’t open" takes that back', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const event = mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'Declined', rsvp: 'declined' }));
    const key = eventKey(event);
    await connect(ext, mock, ANA);
    const popup = await openPopup(ext);
    const row = eventRow(popup, key);
    const toggle = row.getByTestId('event-toggle');
    expect((await ext.badge()).text).toBe('');

    await expect(toggle).toHaveText('Open anyway');
    await toggle.click();
    await expect(row).toHaveAttribute('data-reason', 'forced');
    await expect(row).toHaveAttribute('data-will-open', 'true');
    await expect(row.getByTestId('event-status')).toHaveText('Will open anyway');
    await expect(toggle).toHaveText('Don’t open');
    expect((await ext.badge()).text).toBe('30m');

    await toggle.click();
    await expect(row).toHaveAttribute('data-reason', 'declined');
    await expect(row.getByTestId('event-status')).toHaveText('Declined');
    await expect(toggle).toHaveText('Open anyway');
    expect((await ext.storage()).overrides).toEqual({});
    expect(await webUrls(ext)).toEqual([]);
  });

  test('"Open anyway" on a declined meeting that is already under way opens it at once', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const event = mock.addEvent(ANA, meeting({ startsIn: -120, title: 'Changed my mind', rsvp: 'declined' }));
    await connect(ext, mock, ANA);
    expect(await webUrls(ext)).toEqual([]);

    const popup = await openPopup(ext);
    const row = eventRow(popup, eventKey(event));
    await row.getByTestId('event-toggle').click();
    await expect(row).toHaveAttribute('data-handled', 'opened');
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(event), ANA)]);
  });
});

test('once a meeting can no longer open by itself, the popup stops offering it, but joining stays', async ({
  ext,
  mock,
}) => {
  mock.addAccount(ANA);
  const options = await connect(ext, mock, ANA);
  await setSetting(ext, options, 'lateJoinMinutes', 0);
  const event = mock.addEvent(ANA, meeting({ startsIn: -200, title: 'Declined, long under way', rsvp: 'declined' }));
  await ext.dbl.syncAll();

  const popup = await openPopup(ext);
  const row = eventRow(popup, eventKey(event));
  await expect(row).toHaveAttribute('data-reason', 'declined');
  // "Open anyway" would promise something that can no longer happen.
  await expect(row.getByTestId('event-toggle')).toHaveCount(0);
  await row.getByTestId('event-join').click();
  await expect(row).toHaveAttribute('data-handled', 'opened');
  expect(await webUrls(ext)).toEqual([asAccount(linkOf(event), ANA)]);
});

test.describe('pause', () => {
  test('a one-hour pause holds back meetings in that hour, and only those', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const during = mock.addEvent(ANA, meeting({ startsIn: 20, title: 'During the pause' }));
    const after = mock.addEvent(ANA, meeting({ startsIn: 2 * 3600, title: 'After the pause' }));
    await connect(ext, mock, ANA);
    // Connecting opened the first meeting; this test is about the next ones.
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(during), ANA)]);
    const soon = mock.addEvent(ANA, meeting({ startsIn: 63, title: 'Soon, but paused' }));
    await ext.dbl.syncAll();

    const popup = await openPopup(ext);
    await expect(popup.getByTestId('pause-strip')).toHaveCount(0);
    await popup.getByTestId('pause-button').click();
    const before = Date.now();
    await popup.getByTestId('pause-1h').click();

    await expect(popup.getByTestId('pause-label')).toHaveText(/^Paused until \d{1,2}:\d{2} [AP]M$/);
    await expect(popup.getByTestId('pause-strip')).toContainText('Nothing opens by itself until then.');
    const until = (await ext.storage()).pauseUntil ?? 0;
    expect(until).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(until).toBeLessThan(before + 3_600_000 + 5_000);

    const soonRow = eventRow(popup, eventKey(soon));
    await expect(soonRow).toHaveAttribute('data-reason', 'paused');
    await expect(soonRow.getByTestId('event-status')).toHaveText('Paused');
    await expect(soonRow.getByTestId('event-toggle')).toHaveCount(0);
    const afterRow = eventRow(popup, eventKey(after));
    await expect(afterRow).toHaveAttribute('data-will-open', 'true');
    await expect(afterRow).toHaveClass(/event--next/);
    const badge = await ext.badge();
    expect(badge.text).toBe('II');
    expect(badge.color).toBe('#5F6368');
    expect(badge.title).toMatch(/^Don't Be Late: Paused until \d{1,2}:\d{2} [AP]M\. Meetings will not open by themselves\.$/);

    // The paused meeting's time comes and goes.
    await sleep(Math.max(0, startOf(soon) - 60_000 - Date.now()) + 300);
    await ext.dbl.runScheduler();
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(during), ANA)]);
    await expect(soonRow).toHaveAttribute('data-handled', 'skipped');
    await expect(soonRow.getByTestId('event-status')).toHaveText('Skipped');

    // Resuming means "I am back": the meeting the pause passed over can still be joined, so it opens.
    await popup.getByTestId('resume-button').click();
    await expect(popup.getByTestId('pause-strip')).toHaveCount(0);
    await expect(soonRow).toHaveAttribute('data-handled', 'opened');
    expect((await ext.storage()).pauseUntil).toBe(0);
    expect((await ext.badge()).text).toBe('');
    expect(await webUrls(ext)).toEqual([during, soon].map((event) => asAccount(linkOf(event), ANA)));
    expect(navigationsTo(ext, asAccount(linkOf(soon), ANA))).toBe(1);
  });

  test('resuming leaves alone what was skipped by hand and what can no longer be joined', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const options = await connect(ext, mock, ANA);
    const byHand = mock.addEvent(ANA, meeting({ startsIn: 66, title: 'Skipped by hand' }));
    await ext.dbl.syncAll();
    const popup = await openPopup(ext);
    const byHandRow = eventRow(popup, eventKey(byHand));
    await byHandRow.getByTestId('event-toggle').click();
    await expect(byHandRow).toHaveAttribute('data-reason', 'skipped');

    await popup.getByTestId('pause-button').click();
    await popup.getByTestId('pause-forever').click();
    await expect(popup.getByTestId('pause-label')).toHaveText('Paused');

    // A second meeting comes due during the pause; by the time of resuming, its window has closed.
    const tooLate = mock.addEvent(ANA, meeting({ startsIn: -200, title: 'Window closed meanwhile' }));
    await ext.dbl.syncAll();
    await expect(eventRow(popup, eventKey(tooLate))).toHaveAttribute('data-handled', 'skipped');
    // With no late joining, a meeting opens up to two minutes after its opening time and no later.
    await setSetting(ext, options, 'lateJoinMinutes', 0);
    await sleep(Math.max(0, startOf(byHand) - 60_000 - Date.now()) + 300);
    await ext.dbl.runScheduler();
    await expect(byHandRow).toHaveAttribute('data-handled', 'skipped');
    const skippedAt = (await ext.storage()).handled?.[eventKey(byHand)]?.at;
    await sleep(50);

    await popup.getByTestId('resume-button').click();
    await expect(popup.getByTestId('pause-strip')).toHaveCount(0);
    await ext.dbl.runScheduler();
    expect(await webUrls(ext)).toEqual([]);
    const stored = await ext.storage();
    expect(stored.handled?.[eventKey(tooLate)]?.action).toBe('skipped');
    // Not skipped a second time: the record made when it came due is still the one there.
    expect(stored.handled?.[eventKey(byHand)]).toEqual({ action: 'skipped', at: skippedAt });
    expect(stored.overrides?.[eventKey(byHand)]).toBe('skip');
  });

  test('"until I resume" pauses everything, yet joining by hand still works', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    await connect(ext, mock, ANA);
    const popup = await openPopup(ext);
    await popup.getByTestId('pause-button').click();
    await popup.getByTestId('pause-forever').click();
    await expect(popup.getByTestId('pause-label')).toHaveText('Paused');
    await expect(popup.getByTestId('pause-strip')).toContainText('Nothing opens by itself until you resume.');
    expect((await ext.storage()).pauseUntil).toBe(-1);

    const due = mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Due while paused' }));
    const tomorrow = mock.addEvent(ANA, meeting({ startsIn: 23 * 3600, title: 'Far away' }));
    await ext.dbl.syncAll();
    expect(await webUrls(ext)).toEqual([]);
    await expect(eventRow(popup, eventKey(tomorrow))).toHaveAttribute('data-reason', 'paused');
    const dueRow = eventRow(popup, eventKey(due));
    await expect(dueRow).toHaveAttribute('data-handled', 'skipped');
    await expect(dueRow.getByTestId('event-toggle')).toHaveCount(0);

    await dueRow.getByTestId('event-join').click();
    await expect(dueRow).toHaveAttribute('data-handled', 'opened');
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(due), ANA)]);
    expect((await ext.badge()).text).toBe('II');
  });

  test('"until tomorrow" ends at midnight', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    await connect(ext, mock, ANA);
    const popup = await openPopup(ext);
    await popup.getByTestId('pause-button').click();
    await expect(popup.getByTestId('pause-button')).toHaveAttribute('aria-expanded', 'true');
    await popup.getByTestId('pause-tomorrow').click();
    await expect(popup.getByTestId('pause-button')).toHaveAttribute('aria-expanded', 'false');

    const midnight = new Date();
    midnight.setHours(24, 0, 0, 0);
    await expect(popup.getByTestId('pause-label')).toHaveText('Paused until Tomorrow 12:00 AM');
    expect((await ext.storage()).pauseUntil).toBe(midnight.getTime());
  });

  test('a pause that would end in the past is refused', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    await connect(ext, mock, ANA);
    await expect(ext.send({ type: 'setPause', until: Date.now() - 1_000 })).rejects.toThrow('A pause has to end in the future.');
    expect((await ext.storage()).pauseUntil ?? 0).toBe(0);
  });
});

test.describe('joining late', () => {
  test('a meeting that started a few minutes ago still opens when it is found', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const event = mock.addEvent(ANA, meeting({ startsIn: -9 * 60, title: 'Running already' }));
    await connect(ext, mock, ANA);
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(event), ANA)]);

    const popup = await openPopup(ext);
    await expect(eventRow(popup, eventKey(event)).getByTestId('event-countdown')).toHaveText('started 9 min ago');
  });

  test('one that started longer ago than the late-join limit is marked missed, and can be joined by hand', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const event = mock.addEvent(ANA, meeting({ startsIn: -11 * 60, title: 'Too late' }));
    const key = eventKey(event);
    await connect(ext, mock, ANA);

    expect(await webUrls(ext)).toEqual([]);
    expect((await ext.storage()).handled?.[key]?.action).toBe('missed');
    expect(await ext.notifications()).toEqual([]);
    const popup = await openPopup(ext);
    const row = eventRow(popup, key);
    await expect(row).toHaveAttribute('data-handled', 'missed');
    await expect(row.getByTestId('event-status')).toHaveText('Missed');
    await expect(row.getByTestId('event-toggle')).toHaveCount(0);

    await row.getByTestId('event-join').click();
    await expect(row).toHaveAttribute('data-handled', 'opened');
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(event), ANA)]);
  });

  test('the late-join limit follows the setting', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const options = await connect(ext, mock, ANA);
    await setSetting(ext, options, 'lateJoinMinutes', 30);
    const long = mock.addEvent(ANA, meeting({ startsIn: -25 * 60, durationMinutes: 60, title: 'Long one' }));
    await ext.dbl.syncAll();
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(long), ANA)]);

    await setSetting(ext, options, 'lateJoinMinutes', 5);
    const late = mock.addEvent(ANA, meeting({ startsIn: -6 * 60, title: 'Six minutes in' }));
    await ext.dbl.syncAll();
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(long), ANA)]);
    expect((await ext.storage()).handled?.[eventKey(late)]?.action).toBe('missed');
  });

  test('with late joining off, a meeting still opens within moments of its start but not minutes after', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const options = await connect(ext, mock, ANA);
    await setSetting(ext, options, 'lateJoinMinutes', 0);
    const justStarted = mock.addEvent(ANA, meeting({ startsIn: -30, title: 'Just started' }));
    const wellUnderWay = mock.addEvent(ANA, meeting({ startsIn: -180, title: 'Well under way' }));
    await ext.dbl.syncAll();

    expect(await webUrls(ext)).toEqual([asAccount(linkOf(justStarted), ANA)]);
    expect((await ext.storage()).handled?.[eventKey(wellUnderWay)]?.action).toBe('missed');
  });

  test('a meeting that has ended is gone from the list', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    mock.addEvent(ANA, meeting({ startsIn: -40 * 60, durationMinutes: 30, title: 'Over' }));
    await connect(ext, mock, ANA);

    expect(await webUrls(ext)).toEqual([]);
    const popup = await openPopup(ext);
    await expect(popup.getByTestId('event')).toHaveCount(0);
    await expect(popup.getByTestId('empty-state')).toContainText('Nothing to join');
  });
});
