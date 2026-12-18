/**
 * A meeting must not be opened from old news. What the extension knows comes
 * from the last sync, and a computer that slept through the night, or a
 * browser started in the middle of the morning, knows yesterday's calendar.
 * So a meeting that is due is looked up again first, for a few seconds at
 * most: with Google out of reach it opens from what is known.
 */
import { eventKey, expect, meeting, test } from './fixtures';
import {
  ANA,
  accountCard,
  ageEvents,
  ageLastSync,
  asAccount,
  connect,
  linkOf,
  openPopup,
  sleep,
  startOf,
  webUrls,
} from './helpers';

const EVENTS = { path: /\/events$/ };

test('a meeting cancelled since the last sync is looked up again, and not opened', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  await connect(ext, mock, ANA);
  const event = mock.addEvent(ANA, meeting({ startsIn: 66, title: 'Cancelled overnight' }));
  const key = eventKey(event);
  await ext.dbl.syncAll();
  expect((await ext.alarms()).map((alarm) => alarm.name)).toContain(`open|${key}`);

  // Cancelled at Google. The extension has not heard, and what it knows is eight hours old.
  mock.removeEvent(ANA, event.id ?? '');
  await ageEvents(ext, 8 * 60);
  mock.clearRequests();

  await sleep(Math.max(0, startOf(event) - 60_000 - Date.now()) + 2_500);
  expect(mock.requests(EVENTS).length).toBeGreaterThan(0);
  expect(await webUrls(ext)).toEqual([]);
  expect((await ext.storage()).handled?.[key]).toBeUndefined();
  expect((await ext.alarms()).map((alarm) => alarm.name)).not.toContain(`open|${key}`);
});

test('a meeting moved since the last sync opens at its new time, not the old one', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  await connect(ext, mock, ANA);
  const event = mock.addEvent(ANA, meeting({ startsIn: 66, title: 'Pushed back an hour' }));
  await ext.dbl.syncAll();

  const later = new Date(startOf(event) + 3_600_000);
  const moved = mock.updateEvent(ANA, event.id ?? '', {
    start: { dateTime: later.toISOString() },
    end: { dateTime: new Date(later.getTime() + 1_800_000).toISOString() },
  });
  await ageEvents(ext, 8 * 60);

  await sleep(Math.max(0, startOf(event) - 60_000 - Date.now()) + 2_500);
  expect(await webUrls(ext)).toEqual([]);
  const alarms = await ext.alarms();
  expect(alarms.find((alarm) => alarm.name === `open|${eventKey(moved)}`)?.scheduledTime).toBe(
    startOf(moved) - 60_000,
  );
});

test('with Google out of reach, the meeting opens from what is known', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  await connect(ext, mock, ANA);
  const event = mock.addEvent(ANA, meeting({ startsIn: 66, title: 'Offline in the morning' }));
  await ext.dbl.syncAll();
  await ageEvents(ext, 8 * 60);
  mock.setOutage('network');

  await ext.waitForTab('meet.google.com');
  const due = startOf(event) - 60_000;
  expect(Date.now()).toBeGreaterThanOrEqual(due);
  expect(Date.now()).toBeLessThan(due + 4_000);
  expect(await webUrls(ext)).toEqual([asAccount(linkOf(event), ANA)]);
});

test('a slow answer holds the meeting up for five seconds, not longer', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  await connect(ext, mock, ANA);
  const event = mock.addEvent(ANA, meeting({ startsIn: 66, title: 'On hotel wifi' }));
  await ext.dbl.syncAll();
  await ageEvents(ext, 8 * 60);
  mock.setDelay(20_000);

  await ext.waitForTab('meet.google.com', { timeout: 20_000 });
  const due = startOf(event) - 60_000;
  expect(Date.now()).toBeGreaterThanOrEqual(due + 4_500);
  expect(Date.now()).toBeLessThan(due + 9_000);
  expect(await webUrls(ext)).toEqual([asAccount(linkOf(event), ANA)]);
});

test('events a moment old are trusted: a meeting that is due opens without asking again', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  await connect(ext, mock, ANA);
  const event = mock.addEvent(ANA, meeting({ startsIn: 64, title: 'Fresh enough' }));
  await ext.dbl.syncAll();
  mock.clearRequests();

  await ext.waitForTab('meet.google.com');
  expect(mock.requests(EVENTS)).toEqual([]);
  expect(await webUrls(ext)).toEqual([asAccount(linkOf(event), ANA)]);
});

test('the tick refreshes every five minutes, and every minute while a meeting is close', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  mock.addEvent(ANA, meeting({ startsIn: 3600, title: 'In an hour' }));
  await connect(ext, mock, ANA);
  const fetches = (): number => mock.requests(EVENTS).length;

  // Nothing near: two minutes after a sync the tick leaves Google alone, after five it asks.
  await ageLastSync(ext, 2);
  mock.clearRequests();
  await ext.dbl.tick();
  expect(fetches()).toBe(0);
  await ageLastSync(ext, 5);
  await ext.dbl.tick();
  expect(fetches()).toBeGreaterThan(0);

  // A meeting eight minutes away: a tick a minute after the last sync asks again.
  mock.addEvent(ANA, meeting({ startsIn: 8 * 60, title: 'Close' }));
  await ext.dbl.syncAll();
  mock.clearRequests();
  await ext.dbl.tick();
  expect(fetches()).toBe(0);
  await ageLastSync(ext, 1);
  await ext.dbl.tick();
  expect(fetches()).toBeGreaterThan(0);
});

test('before any account is connected nothing is asked of Google and nothing passed off as a sync', async ({
  ext,
  mock,
}) => {
  mock.clearRequests();
  // The tick does not even try: the activity log is not filled with a "synced" line a minute.
  const logged = (await ext.send({ type: 'getLog' })).length;
  await ext.dbl.tick();
  await ext.dbl.tick();
  expect((await ext.send({ type: 'getLog' })).length).toBe(logged);

  await ext.dbl.syncAll();
  expect(mock.requests()).toEqual([]);
  expect((await ext.storage()).sync?.lastSyncAt ?? 0).toBe(0);
});

test('an account connected while Google Calendar is down does not claim to have synced', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  mock.setOutage('http', /calendar\/v3/);
  mock.queueLogin(ANA);
  const options = await ext.openOptions();
  await options.getByTestId('add-account').click();
  await expect(accountCard(options, ANA)).toHaveAttribute('data-status', 'error');
  const popup = await openPopup(ext);
  await expect(popup.getByTestId('status-line')).toHaveText('1 account · not synced yet');
  expect((await ext.storage()).sync?.lastSyncAt ?? 0).toBe(0);
});

test('a tick alarm that a clock change left far in the future is put right when the worker starts', async ({ ext }) => {
  const worker = await ext.worker();
  await worker.evaluate(() => chrome.alarms.create('tick', { when: Date.now() + 3 * 3_600_000, periodInMinutes: 1 }));
  const tickIn = async (): Promise<number> =>
    ((await ext.alarms()).find((alarm) => alarm.name === 'tick')?.scheduledTime ?? Number.POSITIVE_INFINITY) - Date.now();
  expect(await tickIn()).toBeGreaterThan(2 * 3_600_000);

  await ext.stopWorker();
  await openPopup(ext);
  await expect.poll(tickIn).toBeLessThanOrEqual(60_000);
});
