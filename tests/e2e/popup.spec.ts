/**
 * What the popup shows: the list itself, live updates, failed actions, and the
 * guarantee that text coming from a calendar is only ever shown as text.
 */
import type { GCalEvent } from '../../src/shared/types';
import { attachment, eventKey, expect, meeting, test } from './fixtures';
import { ANA, BEN, asAccount, calendarRow, clock, connect, eventRow, linkOf, openPopup, startOf, webUrls } from './helpers';

test.describe('the meeting list', () => {
  test('groups meetings by day and says when, where and for which account', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    mock.addAccount(BEN);
    mock.addCalendar(BEN, { id: 'side@group.calendar.google.com', summary: 'Side projects', backgroundColor: '#f6bf26' });
    const first = mock.addEvent(ANA, meeting({ startsIn: 25 * 60, durationMinutes: 45, title: 'Weekly sync' }));
    const second = mock.addEvent(
      BEN,
      meeting({ startsIn: 50 * 60, title: 'Vendor demo', meetingUrl: 'https://acme.zoom.us/j/5551234567' }),
      'side@group.calendar.google.com',
    );
    const lastStart = 23 * 3600;
    const last = mock.addEvent(ANA, meeting({ startsIn: lastStart, title: 'Tomorrow, probably' }));
    await connect(ext, mock, ANA);
    await connect(ext, mock, BEN);
    const popup = await openPopup(ext);

    await expect(popup.getByTestId('status-line')).toHaveText('2 accounts · synced just now');
    await expect(popup.getByTestId('event-title')).toHaveText(['Weekly sync', 'Vendor demo', 'Tomorrow, probably']);

    // Day headers follow the local calendar day of each meeting.
    const day = (ms: number): string => {
      const midnight = (value: number): number => new Date(value).setHours(0, 0, 0, 0);
      const days = Math.round((midnight(ms) - midnight(Date.now())) / 86_400_000);
      return days === 0 ? 'Today' : 'Tomorrow';
    };
    const headers = [...new Set([first, second, last].map((event) => day(startOf(event))))];
    await expect(popup.getByTestId('day-header')).toHaveText(headers);

    const firstRow = eventRow(popup, eventKey(first));
    await expect(firstRow).toHaveClass(/event--next/);
    await expect(firstRow).toContainText('Up next');
    await expect(firstRow.getByTestId('event-time')).toHaveText(
      `${clock(startOf(first))} – ${clock(startOf(first) + 45 * 60_000)}`,
    );
    await expect(firstRow.getByTestId('event-provider')).toHaveText('Google Meet');
    await expect(firstRow.getByTestId('event-countdown')).toHaveText('in 25 min');
    await expect(firstRow.getByTestId('event-account')).toHaveText(ANA);
    await expect(firstRow.getByTestId('event-join')).toHaveText('Join now');
    await expect(firstRow.getByTestId('event-toggle')).toHaveText('Skip');
    await expect(firstRow.getByTestId('event-status')).toHaveCount(0);

    const secondRow = eventRow(popup, eventKey(second));
    await expect(secondRow).not.toHaveClass(/event--next/);
    await expect(secondRow.getByTestId('event-provider')).toHaveText('Zoom');
    await expect(secondRow.getByTestId('event-countdown')).toHaveText('in 50 min');
    await expect(secondRow.getByTestId('event-account')).toHaveText(`${BEN} · Side projects`);
    await expect(secondRow.getByTestId('event-join')).toHaveText('Join');

    await expect(eventRow(popup, eventKey(last)).getByTestId('event-countdown')).toHaveText('in 23 h');
  });

  test('follows what the worker does without being reopened', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    await connect(ext, mock, ANA);
    const popup = await openPopup(ext);
    await expect(popup.getByTestId('empty-state')).toBeVisible();

    const event = mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Appears and opens' }));
    await ext.dbl.syncAll();
    const row = eventRow(popup, eventKey(event));
    await expect(row).toHaveAttribute('data-handled', 'opened');
    await expect(row.getByTestId('event-countdown')).toHaveText('in under a minute');
    await expect(popup.getByTestId('empty-state')).toHaveCount(0);
  });

  test('the gear opens the options page', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    await connect(ext, mock, ANA);
    const popup = await openPopup(ext);
    await popup.getByTestId('options-button').click();
    await expect
      .poll(async () => (await ext.tabs()).filter((tab) => tab.url.endsWith('/options.html')).map((tab) => tab.active))
      .toEqual([true]);
  });

  test('the pause menu can be worked with the keyboard', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    await connect(ext, mock, ANA);
    const popup = await openPopup(ext);
    const button = popup.getByTestId('pause-button');

    await button.focus();
    await popup.keyboard.press('Enter');
    await expect(popup.getByTestId('pause-1h')).toBeFocused();
    await popup.keyboard.press('ArrowDown');
    await expect(popup.getByTestId('pause-tomorrow')).toBeFocused();
    await popup.keyboard.press('End');
    await expect(popup.getByTestId('pause-forever')).toBeFocused();
    await popup.keyboard.press('Escape');
    await expect(popup.getByTestId('pause-forever')).toBeHidden();
    await expect(button).toBeFocused();
    expect((await ext.storage()).pauseUntil ?? 0).toBe(0);

    await popup.keyboard.press('Enter');
    await popup.keyboard.press('Enter');
    await expect(popup.getByTestId('pause-label')).toHaveText(/^Paused until /);
  });

  test('an action the worker refuses is explained in a toast', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const event = mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'About to vanish' }));
    await connect(ext, mock, ANA);
    const popup = await openPopup(ext);
    const row = eventRow(popup, eventKey(event));
    await expect(row).toBeVisible();

    // The meeting is deleted and the user clicks "Join" in the instant before
    // the list catches up. Holding the popup's timers still makes that instant last.
    await popup.clock.install();
    await popup.clock.pauseAt(Date.now() + 1_000);
    mock.removeEvent(ANA, event.id ?? '');
    await ext.dbl.syncAll();
    await row.getByTestId('event-join').click();

    await expect(popup.getByTestId('error-toast')).toHaveText('That meeting is no longer on your calendars.');
    await expect(row.getByTestId('event-join')).not.toHaveAttribute('aria-busy', 'true');
    expect(await webUrls(ext)).toEqual([]);

    await popup.clock.resume();
    await expect(row).toHaveCount(0);
    await expect(popup.getByTestId('empty-state')).toBeVisible();
  });
});

test.describe('text from the calendar is never treated as markup', () => {
  const PAYLOAD = '<img src=x onerror="document.body.dataset.pwned=1"><script>document.body.dataset.pwned=1</script>';

  test('titles, calendar names and document titles show up as plain text everywhere', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    mock.addCalendar(ANA, { id: 'odd@group.calendar.google.com', summary: `Odd ${PAYLOAD}` });
    const doc = attachment(`Doc ${PAYLOAD}`);
    const event = mock.addEvent(
      ANA,
      meeting({ startsIn: 1800, title: `Title ${PAYLOAD}`, attachments: [doc] }),
      'odd@group.calendar.google.com',
    );
    const due = mock.addEvent(ANA, meeting({ startsIn: 20, title: `Due ${PAYLOAD}` }));
    const options = await connect(ext, mock, ANA);
    const popup = await openPopup(ext);

    const row = eventRow(popup, eventKey(event));
    await expect(row.getByTestId('event-title')).toHaveText(`Title ${PAYLOAD}`);
    await expect(row.getByTestId('event-account')).toHaveText(`${ANA} · Odd ${PAYLOAD}`);
    await expect(row.getByTestId('event-doc')).toHaveText(`Doc ${PAYLOAD}`);
    await expect(calendarRow(options, ANA, 'odd@group.calendar.google.com')).toContainText(`Odd ${PAYLOAD}`);
    await options.getByTestId('log-refresh').click();
    await expect(options.getByTestId('log-entry').first()).toContainText(`Opened "Due ${PAYLOAD}"`);

    for (const page of [popup, options]) {
      // The pages' own logo and bundle are the only image and script there may be.
      expect(await page.locator('img:not([src^="icons/"]), script:not([src]), [onerror]').count()).toBe(0);
      expect(await page.evaluate(() => document.body.dataset.pwned)).toBeUndefined();
    }
    expect((await ext.notifications()).map((notification) => notification.title)).toEqual([`Joining: Due ${PAYLOAD}`]);
    expect((await ext.badge()).title).toContain(`Title ${PAYLOAD}`);
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(due), ANA)]);
  });

  test('only web addresses are ever opened, whatever an event claims its links are', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const hostile: GCalEvent = meeting({
      startsIn: 20,
      title: 'Hostile invitation',
      meetingUrl: null,
      location: 'javascript:alert(1)',
      description:
        '<a href="javascript:alert(document.domain)">Join the call</a> ' +
        '<a href="chrome://settings/">settings</a> <a href="file:///etc/passwd">notes</a> ' +
        'data:text/html,<script>alert(1)</script>',
      attachments: [
        { fileUrl: 'javascript:alert(2)', title: 'Script' },
        { fileUrl: 'chrome-extension://dfdonnkkdccekgocenoemblbgfopfamm/options.html', title: 'Inside' },
        { fileUrl: 'file:///etc/hosts', title: 'Local file' },
      ],
    });
    hostile.hangoutLink = 'javascript:alert(3)';
    hostile.conferenceData = { entryPoints: [{ entryPointType: 'video', uri: 'chrome://crash', label: 'crash' }] };
    mock.addEvent(ANA, hostile);

    const mixed = mock.addEvent(
      ANA,
      meeting({
        startsIn: 25,
        title: 'Real call, bad attachments',
        attachments: [
          { fileUrl: 'javascript:alert(4)', title: 'Script' },
          { fileUrl: 'file:///etc/hosts', title: 'Local file' },
        ],
      }),
    );
    await connect(ext, mock, ANA);

    expect((await ext.tabs()).map((tab) => tab.url).filter((url) => !url.endsWith('/options.html'))).toEqual([
      asAccount(linkOf(mixed), ANA),
    ]);
    const popup = await openPopup(ext);
    await expect(popup.getByTestId('event')).toHaveCount(1);
    await expect(popup.getByTestId('event-doc')).toHaveCount(0);
    await expect(popup.getByTestId('no-link-count')).toHaveText('1 other event has no video link');
  });
});
