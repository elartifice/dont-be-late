/**
 * Desktop notifications (the "Joining" one and the heads-up with its two
 * buttons) and the hold while the screen is locked. The harness stands in for
 * the desktop: it records what the extension shows and plays the user's clicks.
 */
import { attachment, eventKey, expect, meeting, test } from './fixtures';
import {
  ANA,
  asAccount,
  clock,
  connect,
  eventRow,
  linkOf,
  navigationsTo,
  openPopup,
  setSetting,
  sleep,
  startOf,
  webTabs,
  webUrls,
} from './helpers';

test.describe('the "Joining" notification', () => {
  test('says what was opened, and a click on it brings the meeting tab back', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const options = await connect(ext, mock, ANA);
    const event = mock.addEvent(
      ANA,
      meeting({ startsIn: 20, title: 'Design review', attachments: [attachment('Spec'), attachment('Budget', 'spreadsheet')] }),
    );
    const key = eventKey(event);
    await ext.dbl.syncAll();

    const start = startOf(event);
    expect(await ext.notifications()).toEqual([
      {
        id: `open|${key}`,
        title: 'Joining: Design review',
        message: `${clock(start)} – ${clock(start + 30 * 60_000)} · Google Meet · 2 documents`,
        buttons: [],
        cleared: false,
        times: 1,
      },
    ]);

    // The user wanders off to another tab, then clicks the notification.
    await options.bringToFront();
    await expect.poll(async () => (await webTabs(ext)).map((tab) => tab.active)).toEqual([false, false, false]);
    await ext.clickNotification(`open|${key}`);
    await expect.poll(async () => (await webTabs(ext)).map((tab) => tab.active)).toEqual([true, false, false]);
    await expect.poll(async () => (await ext.notifications())[0]?.cleared).toBe(true);
    expect(navigationsTo(ext, asAccount(linkOf(event), ANA))).toBe(1);
  });

  test('counts a single document in the singular and none not at all', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    mock.addEvent(ANA, meeting({ startsIn: 10, title: 'One', attachments: [attachment('Notes')] }));
    mock.addEvent(ANA, meeting({ startsIn: 20, title: 'None', meetingUrl: 'https://acme.zoom.us/j/5551234567' }));
    await connect(ext, mock, ANA);

    const shown = await ext.notifications();
    expect(shown.map((notification) => notification.title)).toEqual(['Joining: One', 'Joining: None']);
    expect(shown[0]?.message).toMatch(/ · Google Meet · 1 document$/);
    expect(shown[1]?.message).toMatch(/ · Zoom$/);
  });

  test('stays away once it is switched off', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const options = await connect(ext, mock, ANA);
    await setSetting(ext, options, 'notifyOnOpen', false);
    const event = mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Quiet' }));
    await ext.dbl.syncAll();

    expect(await webUrls(ext)).toEqual([asAccount(linkOf(event), ANA)]);
    expect(await ext.notifications()).toEqual([]);
  });
});

test.describe('the heads-up', () => {
  test('comes once, a few minutes ahead, and goes away when the meeting opens', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const options = await connect(ext, mock, ANA);
    await setSetting(ext, options, 'headsUpMinutes', 5);
    const far = mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'Far off' }));
    const near = mock.addEvent(ANA, meeting({ startsIn: 64, title: 'Coming up' }));
    const declined = mock.addEvent(ANA, meeting({ startsIn: 200, title: 'Declined', rsvp: 'declined' }));
    await ext.dbl.syncAll();

    const start = startOf(near);
    expect(await ext.notifications()).toEqual([
      {
        id: `headsup|${eventKey(near)}`,
        title: 'Coming up in 1 min',
        message: `${clock(start)} – ${clock(start + 30 * 60_000)} · Google Meet`,
        buttons: ['Join now', 'Skip this one'],
        cleared: false,
        times: 1,
      },
    ]);
    // The far one gets an alarm for its heads-up; the declined one gets none at all.
    const alarms = new Map((await ext.alarms()).map((alarm) => [alarm.name, alarm.scheduledTime]));
    expect(alarms.get(`headsup|${eventKey(far)}`)).toBe(startOf(far) - 5 * 60_000);
    expect(alarms.has(`headsup|${eventKey(near)}`)).toBe(false);
    expect(alarms.has(`headsup|${eventKey(declined)}`)).toBe(false);

    // Further runs do not nag.
    await ext.dbl.syncAll();
    await ext.dbl.tick();
    expect((await ext.notifications()).map((notification) => notification.times)).toEqual([1]);

    await ext.waitForTab('meet.google.com');
    await ext.dbl.runScheduler();
    const after = await ext.notifications();
    expect(after.map((notification) => [notification.id.split('|')[0], notification.cleared])).toEqual([
      ['headsup', true],
      ['open', false],
    ]);
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(near), ANA)]);
  });

  test('arrives by itself when its moment comes', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const options = await connect(ext, mock, ANA);
    await setSetting(ext, options, 'headsUpMinutes', 5);
    // Five minutes and four seconds away: the heads-up is due in four seconds.
    const event = mock.addEvent(ANA, meeting({ startsIn: 304, title: 'Warned in time' }));
    const dueAt = startOf(event) - 5 * 60_000;
    await ext.dbl.syncAll();
    expect(await ext.notifications()).toEqual([]);
    expect((await ext.alarms()).find((alarm) => alarm.name === `headsup|${eventKey(event)}`)?.scheduledTime).toBe(dueAt);

    await expect.poll(async () => (await ext.notifications()).map((shown) => shown.title), { intervals: [100] }).toEqual([
      'Warned in time in 5 min',
    ]);
    expect(Date.now()).toBeGreaterThanOrEqual(dueAt);
    expect((await ext.storage()).headsUpShown?.[eventKey(event)]).toBeGreaterThanOrEqual(dueAt);
    expect(await webUrls(ext)).toEqual([]);
    expect((await ext.alarms()).map((alarm) => alarm.name).sort()).toEqual([`open|${eventKey(event)}`, 'tick']);
  });

  test('"Join now" opens the meeting on the spot, and it is not opened again at its time', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const options = await connect(ext, mock, ANA);
    await setSetting(ext, options, 'headsUpMinutes', 5);
    const event = mock.addEvent(ANA, meeting({ startsIn: 64, title: 'Early bird' }));
    const key = eventKey(event);
    await ext.dbl.syncAll();
    expect((await ext.notifications()).map((notification) => notification.id)).toEqual([`headsup|${key}`]);
    expect(await webUrls(ext)).toEqual([]);

    await ext.clickNotification(`headsup|${key}`, 0);
    await ext.waitForTab('meet.google.com');
    expect(Date.now()).toBeLessThan(startOf(event) - 60_000);
    await ext.dbl.runScheduler();
    expect((await ext.storage()).handled?.[key]?.action).toBe('opened');
    expect((await ext.notifications()).find((notification) => notification.id === `headsup|${key}`)?.cleared).toBe(true);
    expect((await ext.alarms()).map((alarm) => alarm.name)).toEqual(['tick']);

    await sleep(Math.max(0, startOf(event) - 60_000 - Date.now()) + 400);
    await ext.dbl.runScheduler();
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(event), ANA)]);
    expect(navigationsTo(ext, asAccount(linkOf(event), ANA))).toBe(1);
  });

  test('"Skip this one" keeps the meeting closed and shows it as skipped', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const options = await connect(ext, mock, ANA);
    await setSetting(ext, options, 'headsUpMinutes', 10);
    const event = mock.addEvent(ANA, meeting({ startsIn: 400, title: 'Not today' }));
    const key = eventKey(event);
    await ext.dbl.syncAll();
    expect((await ext.notifications()).map((notification) => notification.title)).toEqual(['Not today in 7 min']);

    const popup = await openPopup(ext);
    const row = eventRow(popup, key);
    await expect(row).toHaveAttribute('data-will-open', 'true');
    await ext.clickNotification(`headsup|${key}`, 1);

    await expect(row).toHaveAttribute('data-reason', 'skipped');
    await expect(row.getByTestId('event-status')).toHaveText('Skipped');
    await expect(row.getByTestId('event-toggle')).toHaveText('Undo');
    expect((await ext.storage()).overrides).toEqual({ [key]: 'skip' });
    expect((await ext.notifications())[0]?.cleared).toBe(true);
    expect((await ext.badge()).text).toBe('');
    expect(await webUrls(ext)).toEqual([]);
  });

  test('is not shown when it would not come before the meeting opens anyway', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const options = await connect(ext, mock, ANA);
    await setSetting(ext, options, 'leadMinutes', 5);
    await setSetting(ext, options, 'headsUpMinutes', 5);
    mock.addEvent(ANA, meeting({ startsIn: 360, title: 'No warning needed' }));
    await ext.dbl.syncAll();

    expect(await ext.notifications()).toEqual([]);
    expect((await ext.alarms()).filter((alarm) => alarm.name.startsWith('headsup|'))).toEqual([]);
  });
});

test.describe('while the screen is locked', () => {
  test('a meeting that comes due waits for the unlock', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    await connect(ext, mock, ANA);
    await ext.setIdleState('locked');
    const event = mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Behind the lock' }));
    const key = eventKey(event);
    await ext.dbl.syncAll();
    await ext.dbl.tick();

    expect(await webUrls(ext)).toEqual([]);
    expect(await ext.notifications()).toEqual([]);
    expect((await ext.storage()).handled?.[key]).toBeUndefined();

    await ext.setIdleState('active');
    await ext.waitForTab('meet.google.com');
    await ext.dbl.runScheduler();
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(event), ANA)]);
    expect((await ext.storage()).handled?.[key]?.action).toBe('opened');
    expect(navigationsTo(ext, asAccount(linkOf(event), ANA))).toBe(1);
  });

  test('going idle without locking does not hold anything back', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    await connect(ext, mock, ANA);
    await ext.setIdleState('idle');
    const event = mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Away from keyboard' }));
    await ext.dbl.syncAll();
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(event), ANA)]);
  });

  test('with the hold switched off, the meeting opens behind the lock', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const options = await connect(ext, mock, ANA);
    await setSetting(ext, options, 'holdWhileLocked', false);
    await ext.setIdleState('locked');
    const event = mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Open regardless' }));
    await ext.dbl.syncAll();
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(event), ANA)]);
  });

  test('a meeting held until its late-join limit has passed is marked missed, not opened', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    await connect(ext, mock, ANA);
    await ext.setIdleState('locked');
    // Started 9 min 56 s ago: the ten-minute limit runs out in four seconds.
    const event = mock.addEvent(ANA, meeting({ startsIn: -(10 * 60 - 4), title: 'Too long away' }));
    const key = eventKey(event);
    await ext.dbl.syncAll();
    expect((await ext.storage()).handled?.[key]).toBeUndefined();

    await sleep(Math.max(0, startOf(event) + 10 * 60_000 - Date.now()) + 300);
    await ext.setIdleState('active');
    await expect.poll(async () => (await ext.storage()).handled?.[key]?.action).toBe('missed');
    expect(await webUrls(ext)).toEqual([]);
  });

  test('joining by hand works behind the lock, and the unlock does not open it again', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    await connect(ext, mock, ANA);
    await ext.setIdleState('locked');
    const notes = attachment('Notes');
    const event = mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Held', attachments: [notes] }));
    await ext.dbl.syncAll();
    const popup = await openPopup(ext);
    const row = eventRow(popup, eventKey(event));
    await expect(row).toHaveAttribute('data-handled', '');

    // The click and the unlock land together: still one meeting tab and one set of documents.
    await Promise.all([row.getByTestId('event-join').click(), ext.setIdleState('active')]);
    await expect(row).toHaveAttribute('data-handled', 'opened');
    await ext.dbl.runScheduler();
    const expected = [asAccount(linkOf(event), ANA), asAccount(notes.fileUrl, ANA)];
    expect(await webUrls(ext)).toEqual(expected);
    for (const url of expected) expect(navigationsTo(ext, url)).toBe(1);
  });
});
