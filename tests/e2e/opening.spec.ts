/**
 * What gets opened, when, where and as whom: the meeting tab, the documents
 * next to it, and the guarantee that each meeting opens once.
 */
import type { GCalEvent } from '../../src/shared/types';
import { attachment, copyFor, eventKey, expect, meeting, test } from './fixtures';
import {
  ANA,
  BEN,
  asAccount,
  connect,
  eventRow,
  linkOf,
  navigationsTo,
  openPopup,
  setSetting,
  startOf,
  webTabs,
  webUrls,
} from './helpers';

const DECK = 'https://docs.google.com/presentation/d/1AbCdEfGhIjKlMnOpQrStUv/edit';

test('a meeting opens one minute before it starts, documents behind it, and only once', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  await connect(ext, mock, ANA);
  const agenda = attachment('Agenda');
  const numbers = attachment('Numbers', 'spreadsheet');
  const event = mock.addEvent(
    ANA,
    meeting({
      startsIn: 64,
      title: 'Planning',
      attachments: [agenda, numbers],
      description: `Slides for today: <a href="${DECK}">Deck</a>`,
    }),
  );
  const key = eventKey(event);
  const openAt = startOf(event) - 60_000;
  await ext.dbl.syncAll();

  // Too early: nothing is open, and an alarm is set for the exact moment.
  expect(Date.now()).toBeLessThan(openAt);
  expect(await webUrls(ext)).toEqual([]);
  expect((await ext.alarms()).find((alarm) => alarm.name === `open|${key}`)?.scheduledTime).toBe(openAt);
  expect((await ext.storage()).handled?.[key]).toBeUndefined();

  const meet = await ext.waitForTab('meet.google.com');
  await ext.dbl.runScheduler();

  const expected = [linkOf(event), agenda.fileUrl, numbers.fileUrl, DECK].map((url) => asAccount(url, ANA));
  const tabs = await webTabs(ext);
  expect(tabs.map((tab) => tab.url)).toEqual(expected);
  expect(tabs.map((tab) => tab.active)).toEqual([true, false, false, false]);
  expect(new Set(tabs.map((tab) => tab.windowId)).size).toBe(1);

  const record = (await ext.storage()).handled?.[key];
  expect(record?.action).toBe('opened');
  expect(record?.at).toBeGreaterThanOrEqual(openAt);
  expect(record?.at).toBeLessThan(openAt + 2_000);

  // Nothing that runs later opens it a second time.
  await ext.dbl.tick();
  await ext.dbl.syncAll();
  await ext.dbl.runScheduler();
  expect(await webUrls(ext)).toEqual(expected);
  for (const url of expected) expect(navigationsTo(ext, url)).toBe(1);
  expect((await ext.alarms()).map((alarm) => alarm.name)).toEqual(['tick']);

  // Not even after the user has left the call and closed its tab.
  await meet.close();
  await ext.dbl.tick();
  await ext.dbl.syncAll();
  expect(await webUrls(ext)).toEqual(expected.slice(1));
  expect(navigationsTo(ext, expected[0] ?? '')).toBe(1);
});

test('a meeting found when it should already be open opens straight away', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  const event = mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Stand-up' }));
  await connect(ext, mock, ANA);

  expect(await webUrls(ext)).toEqual([asAccount(linkOf(event), ANA)]);
  expect((await ext.storage()).handled?.[eventKey(event)]?.action).toBe('opened');

  const popup = await openPopup(ext);
  const row = eventRow(popup, eventKey(event));
  await expect(row).toHaveAttribute('data-handled', 'opened');
  await expect(row.getByTestId('event-status')).toHaveText('Opened');
  await expect(row.getByTestId('event-toggle')).toHaveCount(0);
});

test('two meetings that are due together both open, the earlier one first', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  const second = mock.addEvent(ANA, meeting({ startsIn: 40, title: 'Second' }));
  const first = mock.addEvent(ANA, meeting({ startsIn: 10, title: 'First' }));
  await connect(ext, mock, ANA);

  expect(await webUrls(ext)).toEqual([asAccount(linkOf(first), ANA), asAccount(linkOf(second), ANA)]);
  const handled = (await ext.storage()).handled ?? {};
  expect(handled[eventKey(first)]?.action).toBe('opened');
  expect(handled[eventKey(second)]?.action).toBe('opened');
});

test('a meeting two accounts are invited to opens once, as the account that accepted', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  mock.addAccount(BEN);
  const shared = meeting({ startsIn: 20, title: 'All hands', attachments: [attachment('Agenda')] });
  const later = meeting({ startsIn: 1800, title: 'Retrospective' });
  for (const event of [shared, later]) {
    mock.addEvent(ANA, copyFor(event, 'needsAction'));
    mock.addEvent(BEN, copyFor(event, 'accepted'));
  }

  // The account that has not answered comes first and opens nothing.
  await connect(ext, mock, ANA);
  expect(await webUrls(ext)).toEqual([]);
  await connect(ext, mock, BEN);

  const meet = asAccount(linkOf(shared), BEN);
  expect(await webUrls(ext)).toEqual([meet, asAccount(shared.attachments?.[0]?.fileUrl ?? '', BEN)]);
  expect(navigationsTo(ext, meet)).toBe(1);
  expect(ext.externalRequests().filter((request) => request.url.includes(encodeURIComponent(ANA)))).toEqual([]);

  // Each meeting is listed once, under the account that will open it, with one alarm.
  const popup = await openPopup(ext);
  await expect(popup.getByTestId('event')).toHaveCount(2);
  const row = eventRow(popup, eventKey(later));
  await expect(row).toHaveAttribute('data-will-open', 'true');
  await expect(row.getByTestId('event-account')).toHaveText(BEN);
  expect((await ext.alarms()).filter((alarm) => alarm.name.startsWith('open|'))).toHaveLength(1);
});

test('when both accounts accepted, the meeting opens as the account connected first', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  mock.addAccount(BEN);
  const shared = meeting({ startsIn: 20, title: 'All hands' });
  mock.addEvent(BEN, copyFor(shared, 'accepted'));
  await connect(ext, mock, BEN);
  expect(await webUrls(ext)).toEqual([asAccount(linkOf(shared), BEN)]);

  // The other account's copy arrives later: same meeting, nothing new to open.
  mock.addEvent(ANA, copyFor(shared, 'accepted'));
  await connect(ext, mock, ANA);
  expect(await webUrls(ext)).toEqual([asAccount(linkOf(shared), BEN)]);
  const popup = await openPopup(ext);
  await expect(popup.getByTestId('event')).toHaveCount(1);
  await expect(popup.getByTestId('event-status')).toHaveText('Opened');
});

test('a meeting whose tab is already open is brought to the front, not opened again', async ({ ext, mock, context }) => {
  mock.addAccount(ANA);
  const options = await connect(ext, mock, ANA);
  const event = mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Already here', attachments: [attachment('Notes')] }));

  // The user joined by hand a while ago, then went on working in another tab.
  const joined = await context.newPage();
  await joined.goto(`${linkOf(event)}?pli=1`);
  await options.bringToFront();
  await expect.poll(async () => (await webTabs(ext)).map((tab) => tab.active)).toEqual([false]);

  await ext.dbl.syncAll();

  const tabs = await webTabs(ext);
  expect(tabs.map((tab) => [tab.url, tab.active])).toEqual([[`${linkOf(event)}?pli=1`, true]]);
  expect((await ext.storage()).handled?.[eventKey(event)]?.action).toBe('opened');
  // Nothing new was opened, so there is nothing to announce.
  expect(await ext.notifications()).toEqual([]);
});

test('with "new window" chosen, the meeting and its documents get a window of their own', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  const options = await connect(ext, mock, ANA);
  await setSetting(ext, options, 'openTarget', 'window');
  const notes = attachment('Notes');
  const event = mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Review', attachments: [notes] }));
  await ext.dbl.syncAll();

  const all = await ext.tabs();
  const home = all.find((tab) => tab.url.endsWith('/options.html'));
  const web = all.filter((tab) => tab.url.startsWith('https://'));
  expect(web.map((tab) => [tab.url, tab.index, tab.active])).toEqual([
    [asAccount(linkOf(event), ANA), 0, true],
    [asAccount(notes.fileUrl, ANA), 1, false],
  ]);
  expect(new Set(web.map((tab) => tab.windowId)).size).toBe(1);
  expect(web[0]?.windowId).not.toBe(home?.windowId);
  expect(all.filter((tab) => tab.windowId === home?.windowId).map((tab) => tab.url)).toEqual([home?.url]);
});

test('with no browser window open, the meeting gets a window of its own', async ({ ext, mock, context }) => {
  mock.addAccount(ANA);
  await connect(ext, mock, ANA);
  const notes = attachment('Notes');
  const event = mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Nobody home', attachments: [notes] }));

  // On a Mac, Chrome keeps running after its last window is closed.
  for (const page of context.pages()) await page.close();
  expect(await ext.tabs()).toEqual([]);

  await ext.dbl.syncAll();
  const tabs = await ext.tabs();
  expect(tabs.map((tab) => [tab.url, tab.index, tab.active])).toEqual([
    [asAccount(linkOf(event), ANA), 0, true],
    [asAccount(notes.fileUrl, ANA), 1, false],
  ]);
  expect(new Set(tabs.map((tab) => tab.windowId)).size).toBe(1);
});

test('links of other video services are found in the location and the description', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  const zoom = 'https://acme.zoom.us/j/98765432100?pwd=QWxhZGRpbjpvcGVuIHNlc2FtZQ';
  const teams = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=%7b%22Tid%22%3a%221%22%7d&anon=true';
  const byLocation = mock.addEvent(ANA, meeting({ startsIn: 10, title: 'Vendor call', meetingUrl: null, location: zoom }));
  const byDescription = mock.addEvent(
    ANA,
    meeting({
      startsIn: 20,
      title: 'Client sync',
      meetingUrl: null,
      location: 'Room 4, second floor',
      description: `<p>Join here:</p><a href="${teams.replace(/&/g, '&amp;')}">Click here to join the meeting</a>.<br>See you there!`,
    }),
  );
  await connect(ext, mock, ANA);

  // Not Google addresses, so they are opened exactly as written.
  expect(await webUrls(ext)).toEqual([zoom, teams]);
  const popup = await openPopup(ext);
  await expect(eventRow(popup, eventKey(byLocation)).getByTestId('event-provider')).toHaveText('Zoom');
  await expect(eventRow(popup, eventKey(byDescription)).getByTestId('event-provider')).toHaveText('Microsoft Teams');
});

test('events that are not video meetings are listed apart and never opened', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Dentist', meetingUrl: null, location: 'Main Street 5' }));
  mock.addEvent(ANA, meeting({ startsIn: 30, title: 'Lunch', meetingUrl: null, description: 'Menu: https://example.com/menu' }));
  mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Called off', status: 'cancelled' }));
  mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Out of office', eventType: 'outOfOffice' }));
  mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Focus time', eventType: 'focusTime' }));
  const allDay: GCalEvent = meeting({ startsIn: 0, title: 'Company offsite' });
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  allDay.start = { date: today };
  allDay.end = { date: tomorrow };
  mock.addEvent(ANA, allDay);
  await connect(ext, mock, ANA);

  expect(await webUrls(ext)).toEqual([]);
  expect(ext.externalRequests()).toEqual([]);
  expect((await ext.storage()).handled ?? {}).toEqual({});

  const popup = await openPopup(ext);
  await expect(popup.getByTestId('event')).toHaveCount(0);
  await expect(popup.getByTestId('empty-state')).toContainText('Nothing to join');
  await expect(popup.getByTestId('no-link-count')).toHaveText('2 other events have no video link');
});

test('document settings decide which documents come along', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  const options = await connect(ext, mock, ANA);
  const notes = attachment('Notes');
  const withBoth = (startsIn: number, title: string): GCalEvent =>
    mock.addEvent(ANA, meeting({ startsIn, title, attachments: [notes], description: `Deck: ${DECK}` }));

  await setSetting(ext, options, 'openAttachments', false);
  const first = withBoth(10, 'Linked only');
  await ext.dbl.syncAll();
  expect(await webUrls(ext)).toEqual([asAccount(linkOf(first), ANA), asAccount(DECK, ANA)]);

  await setSetting(ext, options, 'openAttachments', true);
  await setSetting(ext, options, 'openDescriptionDocs', false);
  const second = withBoth(20, 'Attached only');
  await ext.dbl.syncAll();
  expect((await webUrls(ext)).slice(2)).toEqual([asAccount(linkOf(second), ANA), asAccount(notes.fileUrl, ANA)]);

  await setSetting(ext, options, 'openAttachments', false);
  const third = withBoth(30, 'Just the call');
  await ext.dbl.syncAll();
  expect((await webUrls(ext)).slice(4)).toEqual([asAccount(linkOf(third), ANA)]);
});

test('with account matching off, links are opened exactly as the calendar has them', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  const options = await connect(ext, mock, ANA);
  await setSetting(ext, options, 'useAuthUser', false);
  const notes = attachment('Notes');
  const event = mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Plain', attachments: [notes] }));
  await ext.dbl.syncAll();

  expect(await webUrls(ext)).toEqual([linkOf(event), notes.fileUrl]);
});

test('a document that is attached and also linked opens once, and at most six come along', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  const files = ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven'].map((title) => attachment(title));
  const [one] = files;
  const event = mock.addEvent(
    ANA,
    meeting({
      startsIn: 20,
      title: 'Paper trail',
      attachments: files,
      // The first attachment again, as a differently written link to the same file.
      description: `Agenda: ${one?.fileUrl.replace('/edit?usp=drive_web', '/view#heading=h.1')}`,
    }),
  );
  await connect(ext, mock, ANA);

  const urls = await webUrls(ext);
  expect(urls).toEqual([linkOf(event), ...files.slice(0, 6).map((file) => file.fileUrl)].map((url) => asAccount(url, ANA)));
});

test('"Join now" opens a meeting ahead of time and the scheduler then leaves it alone', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  const notes = attachment('Notes');
  const event = mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'Workshop', attachments: [notes] }));
  const key = eventKey(event);
  await connect(ext, mock, ANA);
  expect((await ext.alarms()).map((alarm) => alarm.name)).toContain(`open|${key}`);

  const popup = await openPopup(ext);
  const row = eventRow(popup, key);
  await expect(row).toHaveClass(/event--next/);
  await expect(row.getByTestId('event-join')).toHaveText('Join now');
  await row.getByTestId('event-join').click();

  await expect(row).toHaveAttribute('data-handled', 'opened');
  await expect(row.getByTestId('event-status')).toHaveText('Opened');
  await expect(row.getByTestId('event-toggle')).toHaveCount(0);
  const expected = [asAccount(linkOf(event), ANA), asAccount(notes.fileUrl, ANA)];
  expect(await webUrls(ext)).toEqual(expected);
  expect((await ext.alarms()).map((alarm) => alarm.name)).toEqual(['tick']);

  // Joining again from the popup goes back to the tab that is already there.
  await popup.bringToFront();
  await row.getByTestId('event-join').click();
  await expect.poll(async () => (await webTabs(ext)).map((tab) => tab.active)).toEqual([true, false]);
  expect(await webUrls(ext)).toEqual(expected);
  expect(navigationsTo(ext, expected[0] ?? '')).toBe(1);
});

test('an impatient double click, or several requests at once, still open one tab', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  const first = mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'Double click', attachments: [attachment('Notes')] }));
  const second = mock.addEvent(ANA, meeting({ startsIn: 2400, title: 'Three at once', attachments: [attachment('Plan')] }));
  await connect(ext, mock, ANA);
  const popup = await openPopup(ext);
  const row = eventRow(popup, eventKey(first));

  await row.getByTestId('event-join').dblclick();
  await expect(row).toHaveAttribute('data-handled', 'opened');
  await ext.dbl.runScheduler();
  expect(await webUrls(ext)).toHaveLength(2);

  const request = { type: 'openNow', eventKey: eventKey(second) } as const;
  await Promise.all([ext.send(request), ext.send(request), ext.send(request)]);
  const urls = await webUrls(ext);
  expect(urls).toHaveLength(4);
  for (const url of urls) expect(navigationsTo(ext, url)).toBe(1);
});

test('a document chip in the popup opens that document as the right account', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  const notes = attachment('Meeting notes');
  const event = mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'Workshop', attachments: [notes] }));
  await connect(ext, mock, ANA);

  const popup = await openPopup(ext);
  const chip = eventRow(popup, eventKey(event)).getByTestId('event-doc');
  await expect(chip).toHaveText('Meeting notes');
  await chip.click();
  await ext.waitForTab('docs.google.com');
  expect(await webUrls(ext)).toEqual([asAccount(notes.fileUrl, ANA)]);
  // Looking at a document is not joining: the meeting still opens at its time.
  expect((await ext.storage()).handled ?? {}).toEqual({});
});
