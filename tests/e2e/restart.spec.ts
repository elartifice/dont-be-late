/**
 * Chrome stops the service worker after about thirty idle seconds, and the
 * browser itself gets quit and reopened. Neither may lose a meeting or open
 * one twice.
 */
import { attachment, eventKey, expect, meeting, test } from './fixtures';
import {
  ANA,
  accountCard,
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

test.describe('a stopped service worker', () => {
  test('is woken by the meeting’s alarm and opens it, once', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const options = await connect(ext, mock, ANA);
    // The woken worker runs before the harness can stand in for the desktop again.
    await setSetting(ext, options, 'notifyOnOpen', false);
    await setSetting(ext, options, 'holdWhileLocked', false);
    const notes = attachment('Notes');
    const event = mock.addEvent(ANA, meeting({ startsIn: 66, title: 'After a nap', attachments: [notes] }));
    const key = eventKey(event);
    await ext.dbl.syncAll();
    expect((await ext.alarms()).map((alarm) => alarm.name)).toContain(`open|${key}`);

    await ext.stopWorker();
    expect(Date.now()).toBeLessThan(startOf(event) - 60_000);

    await ext.waitForTab('meet.google.com');
    expect(Date.now()).toBeGreaterThanOrEqual(startOf(event) - 60_000);
    await ext.dbl.runScheduler();
    await ext.dbl.tick();
    const expected = [asAccount(linkOf(event), ANA), asAccount(notes.fileUrl, ANA)];
    expect(await webUrls(ext)).toEqual(expected);
    for (const url of expected) expect(navigationsTo(ext, url)).toBe(1);
    expect((await ext.storage()).handled?.[key]?.action).toBe('opened');
  });

  test('comes back for the popup with everything it knew', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const event = mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'Remembered' }));
    const skipped = mock.addEvent(ANA, meeting({ startsIn: 2400, title: 'Skipped earlier' }));
    await connect(ext, mock, ANA);
    await ext.send({ type: 'setOverride', eventKey: eventKey(skipped), override: 'skip' });
    await ext.send({ type: 'setPause', until: -1 });

    await ext.stopWorker();
    const popup = await openPopup(ext);

    await expect(popup.getByTestId('popup-root')).toHaveAttribute('data-state', 'ready');
    await expect(popup.getByTestId('status-line')).toHaveText('1 account · synced just now');
    await expect(popup.getByTestId('pause-label')).toHaveText('Paused');
    await expect(eventRow(popup, eventKey(event))).toHaveAttribute('data-reason', 'paused');
    await expect(eventRow(popup, eventKey(skipped))).toHaveAttribute('data-reason', 'skipped');
    expect((await ext.badge()).text).toBe('II');
    expect((await ext.alarms()).map((alarm) => alarm.name).sort()).toEqual(
      [`open|${eventKey(event)}`, `open|${eventKey(skipped)}`, 'tick'].sort(),
    );
  });

  test('that was stopped in the middle of a sync does not leave the popup "Syncing…" for ever', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    await connect(ext, mock, ANA);
    const popup = await openPopup(ext);
    mock.setDelay(5_000);
    await popup.getByTestId('sync-button').click();
    await expect(popup.getByTestId('status-line')).toHaveText('Syncing…');
    expect((await ext.storage()).sync?.inProgress).toBe(true);

    await ext.stopWorker();
    mock.setDelay(0);
    await popup.reload();
    await expect(popup.getByTestId('status-line')).toHaveText('1 account · synced just now');
    expect((await ext.storage()).sync?.inProgress).toBe(false);
    await expect(popup.getByTestId('sync-button')).not.toHaveClass(/is-spinning/);
  });
});

test.describe('quitting and reopening the browser', () => {
  test('keeps accounts, settings and choices, and opens nothing a second time', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    mock.addCalendar(ANA, { id: 'team@group.calendar.google.com', summary: 'Team', accessRole: 'reader' });
    const opened = mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Opened before the restart' }));
    const skipped = mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'Skipped before the restart' }));
    const waiting = mock.addEvent(ANA, meeting({ startsIn: 2400, title: 'Still to come' }));
    let options = await connect(ext, mock, ANA);
    await setSetting(ext, options, 'lateJoinMinutes', 15);
    await options.locator('[data-calendar-id="team@group.calendar.google.com"]').getByTestId('calendar-toggle').check();
    await ext.send({ type: 'setOverride', eventKey: eventKey(skipped), override: 'skip' });
    const meet = asAccount(linkOf(opened), ANA);
    expect(await webUrls(ext)).toEqual([meet]);
    const tokens = (await ext.storage()).tokens;

    mock.clearRequests();
    await ext.restart();

    // No new sign-in: the stored grant is used for the sync at start-up.
    options = await ext.openOptions();
    await expect(accountCard(options, ANA)).toHaveAttribute('data-status', 'ok');
    await expect.poll(() => mock.requests({ path: /calendarList$/ }).length).toBeGreaterThan(0);
    await ext.dbl.syncAll();
    expect(mock.requests({ path: '/o/oauth2/v2/auth' })).toEqual([]);
    expect((await ext.storage()).tokens).toEqual(tokens);
    await expect(options.locator('#setting-lateJoinMinutes')).toHaveValue('15');
    await expect(options.locator('[data-calendar-id="team@group.calendar.google.com"]').getByTestId('calendar-toggle')).toBeChecked();

    const popup = await openPopup(ext);
    await expect(eventRow(popup, eventKey(opened))).toHaveAttribute('data-handled', 'opened');
    await expect(eventRow(popup, eventKey(skipped))).toHaveAttribute('data-reason', 'skipped');
    await expect(eventRow(popup, eventKey(waiting))).toHaveAttribute('data-will-open', 'true');
    // The tab of the first run went with the old window; the meeting is not opened again.
    expect(await webUrls(ext)).toEqual([]);
    expect(navigationsTo(ext, meet)).toBe(1);
    expect((await ext.alarms()).map((alarm) => alarm.name).sort()).toEqual(
      [`open|${eventKey(skipped)}`, `open|${eventKey(waiting)}`, 'tick'].sort(),
    );
  });

  test('a meeting that came due while the browser was closed opens at start-up, even offline', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    await connect(ext, mock, ANA);
    const event = mock.addEvent(ANA, meeting({ startsIn: 63, title: 'Due during the restart' }));
    await ext.dbl.syncAll();
    expect(await webUrls(ext)).toEqual([]);

    await ext.close();
    mock.setOutage('network');
    await sleep(Math.max(0, startOf(event) - 60_000 - Date.now()) + 200);
    await ext.launch();

    await ext.waitForTab('meet.google.com');
    await ext.dbl.runScheduler();
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(event), ANA)]);
    expect(navigationsTo(ext, asAccount(linkOf(event), ANA))).toBe(1);
    expect((await ext.storage()).handled?.[eventKey(event)]?.action).toBe('opened');
  });
});
