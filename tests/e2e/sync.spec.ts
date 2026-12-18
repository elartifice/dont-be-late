/**
 * Keeping in step with Google: token renewal, lost access and reconnecting,
 * outages, calendar choices, and what a sync does to the schedule.
 */
import { copyFor, eventKey, expect, meeting, test } from './fixtures';
import {
  ANA,
  BEN,
  accountCard,
  ageLastSync,
  asAccount,
  calendarRow,
  connect,
  eventRow,
  linkOf,
  navigationsTo,
  openPopup,
  startOf,
  webUrls,
} from './helpers';

const NEEDS_RECONNECT =
  'Google no longer accepts the saved sign-in for this account. Reconnect it to keep opening its meetings.';
const TEAM = 'team@group.calendar.google.com';
const SIDE = 'side@group.calendar.google.com';

test.describe('access tokens', () => {
  test('a token Google stopped accepting is renewed without the user noticing', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const options = await connect(ext, mock, ANA);
    const before = (await ext.storage()).tokens ?? {};
    mock.expireAccessTokens(ANA);
    const event = mock.addEvent(ANA, meeting({ startsIn: 20, title: 'After the renewal' }));
    mock.clearRequests();
    await ext.dbl.syncAll();

    expect(await webUrls(ext)).toEqual([asAccount(linkOf(event), ANA)]);
    await expect(accountCard(options, ANA)).toHaveAttribute('data-status', 'ok');
    const seen = mock.requests().map((request) => `${request.method} ${request.path.split('/').at(-1)} ${request.status}`);
    expect(seen.slice(0, 3)).toEqual(['GET calendarList 401', 'POST token 200', 'GET calendarList 200']);
    expect(mock.requests({ path: '/token' }).map((request) => request.form.grant_type)).toEqual(['refresh_token']);

    const [oldRecord] = Object.values(before);
    const [newRecord] = Object.values((await ext.storage()).tokens ?? {});
    expect(newRecord?.accessToken).not.toBe(oldRecord?.accessToken);
    expect(newRecord?.refreshToken).toBe(oldRecord?.refreshToken);
  });

  test('a token about to run out is renewed before it is used', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    mock.setAccessTokenLifetime(90);
    await connect(ext, mock, ANA);
    // From here on Google hands out ordinary one-hour tokens again.
    mock.setAccessTokenLifetime(3600);
    mock.clearRequests();
    await ext.dbl.syncAll();
    await ext.dbl.syncAll();

    const calls = mock.requests();
    expect(calls.filter((request) => request.status === 401)).toEqual([]);
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/token', status: 200 });
    // One renewal covers both syncs.
    expect(mock.requests({ path: '/token' })).toHaveLength(1);
    expect(mock.requests({ path: /calendarList$/ })).toHaveLength(2);
  });
});

test.describe('lost access', () => {
  test('an account whose access was withdrawn is flagged everywhere and left alone', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    mock.addAccount(BEN);
    const bens = mock.addEvent(BEN, meeting({ startsIn: 2400, title: 'Ben only' }));
    await connect(ext, mock, ANA);
    const options = await connect(ext, mock, BEN);

    mock.revokeAccount(ANA);
    await ext.dbl.syncAll();

    const card = accountCard(options, ANA);
    await expect(card).toHaveAttribute('data-status', 'needs_reconnect');
    await expect(card.getByTestId('account-status')).toHaveText('Needs reconnecting');
    await expect(card.getByTestId('account-detail')).toHaveText(NEEDS_RECONNECT);
    await expect(card.getByTestId('account-reconnect')).toHaveText('Reconnect');
    await expect(accountCard(options, BEN)).toHaveAttribute('data-status', 'ok');
    await expect(accountCard(options, BEN).getByTestId('account-reconnect')).toHaveCount(0);

    const badge = await ext.badge();
    expect(badge.text).toBe('!');
    expect(badge.color).toBe('#D93025');
    expect(badge.title).toBe(`Don't Be Late: ${ANA} needs reconnecting. Open the options to fix it.`);

    const popup = await openPopup(ext);
    await expect(popup.getByTestId('banner-reconnect')).toBeVisible();
    await expect(popup.getByTestId('banner-sync-error')).toHaveCount(0);
    // The healthy account carries on.
    await expect(eventRow(popup, eventKey(bens))).toHaveAttribute('data-will-open', 'true');

    // Google is not asked again for an account it has turned away.
    mock.clearRequests();
    await ext.dbl.syncAll();
    expect(mock.requests({ path: '/token' })).toEqual([]);
    expect(mock.requests().map((request) => request.account)).toEqual([BEN, BEN]);

    await popup.getByTestId('banner-reconnect-button').click();
    await expect
      .poll(async () => (await ext.tabs()).filter((tab) => tab.url.endsWith('/options.html')).map((tab) => tab.active))
      .toEqual([true]);
  });

  test('reconnecting signs the same account in again and brings its meetings back', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const options = await connect(ext, mock, ANA);
    const oldToken = Object.values((await ext.storage()).tokens ?? {})[0]?.refreshToken;
    mock.revokeAccount(ANA);
    await ext.dbl.syncAll();
    const card = accountCard(options, ANA);
    await expect(card).toHaveAttribute('data-status', 'needs_reconnect');

    const event = mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'Back again' }));
    mock.clearRequests();
    mock.queueLogin(ANA);
    await card.getByTestId('account-reconnect').click();

    await expect(card).toHaveAttribute('data-status', 'ok');
    await expect(card.getByTestId('account-status')).toHaveText('Connected · synced just now');
    await expect(card.getByTestId('account-detail')).toHaveCount(0);
    await expect(card.getByTestId('account-reconnect')).toHaveCount(0);
    await expect(options.getByTestId('account')).toHaveCount(1);

    const [consent] = mock.requests({ path: '/o/oauth2/v2/auth' });
    expect(consent?.query).toMatchObject({ login_hint: ANA, prompt: 'consent', access_type: 'offline' });
    const newToken = Object.values((await ext.storage()).tokens ?? {})[0]?.refreshToken;
    expect(newToken).toBeTruthy();
    expect(newToken).not.toBe(oldToken);

    const badge = await ext.badge();
    expect(badge.text).toBe('30m');
    const popup = await openPopup(ext);
    await expect(popup.getByTestId('banner-reconnect')).toHaveCount(0);
    await expect(eventRow(popup, eventKey(event))).toHaveAttribute('data-will-open', 'true');
  });

  test('signing the account in through "Add account" repairs it just as well', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const options = await connect(ext, mock, ANA);
    mock.revokeAccount(ANA);
    await ext.dbl.syncAll();
    await expect(accountCard(options, ANA)).toHaveAttribute('data-status', 'needs_reconnect');

    await connect(ext, mock, ANA);
    await expect(options.getByTestId('account')).toHaveCount(1);
    await expect(accountCard(options, ANA).getByTestId('account-reconnect')).toHaveCount(0);
    expect((await ext.badge()).text).toBe('');
  });

  test('reconnecting as a different account is refused and changes nothing', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    mock.addAccount(BEN);
    const options = await connect(ext, mock, ANA);
    mock.revokeAccount(ANA);
    await ext.dbl.syncAll();
    const card = accountCard(options, ANA);
    await expect(card).toHaveAttribute('data-status', 'needs_reconnect');
    const before = await ext.storage();

    mock.queueLogin(BEN);
    await card.getByTestId('account-reconnect').click();
    await expect(options.getByTestId('account-error')).toHaveText(
      `You signed in as ${BEN}. Choose ${ANA} to reconnect it.`,
    );
    await expect(card).toHaveAttribute('data-status', 'needs_reconnect');
    await expect(card.getByTestId('account-reconnect')).toHaveText('Reconnect');
    await expect(options.getByTestId('account')).toHaveCount(1);
    const after = await ext.storage();
    expect(after.accounts).toEqual(before.accounts);
    expect(after.tokens).toEqual(before.tokens);
  });
});

test.describe('outages', () => {
  test('while Google is down, known meetings stay listed and still open on time', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const options = await connect(ext, mock, ANA);
    const event = mock.addEvent(ANA, meeting({ startsIn: 64, title: 'Known before the outage' }));
    const key = eventKey(event);
    await ext.dbl.syncAll();
    const popup = await openPopup(ext);
    await expect(eventRow(popup, key)).toBeVisible();

    mock.setOutage('http');
    await popup.getByTestId('sync-button').click();

    const banner = popup.getByTestId('banner-sync-error');
    await expect(banner).toContainText('Meetings may be out of date');
    await expect(banner).toContainText(
      `Could not refresh ${ANA}: Google Calendar answered with an error (HTTP 503: The service is currently unavailable.).`,
    );
    await expect(eventRow(popup, key)).toHaveAttribute('data-will-open', 'true');
    const card = accountCard(options, ANA);
    await expect(card).toHaveAttribute('data-status', 'error');
    await expect(card.getByTestId('account-status')).toContainText('HTTP 503');
    // A hiccup at Google is no reason to ask the user to sign in again.
    await expect(card.getByTestId('account-reconnect')).toHaveCount(0);
    expect((await ext.badge()).text).not.toBe('!');

    await ext.waitForTab('meet.google.com');
    expect(Date.now()).toBeGreaterThanOrEqual(startOf(event) - 60_000);
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(event), ANA)]);

    mock.setOutage('off');
    await popup.getByTestId('banner-sync-retry').click();
    await expect(banner).toHaveCount(0);
    await expect(card).toHaveAttribute('data-status', 'ok');
    await expect(eventRow(popup, key)).toHaveAttribute('data-handled', 'opened');
  });

  test('without a connection the failure is explained and the last good sync is not forgotten', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const event = mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'Cached' }));
    const options = await connect(ext, mock, ANA);

    // The last sync was six minutes ago; now the connection is gone.
    await ageLastSync(ext, 6);
    mock.setOutage('network');
    await ext.dbl.syncAll();
    expect(mock.requests({ path: /calendarList$/ }).at(-1)?.status).toBe(0);
    const stored = await ext.storage();
    expect(stored.sync).toMatchObject({
      inProgress: false,
      lastError: 'Could not reach Google. Check your internet connection.',
    });
    expect(stored.accounts?.[0]).toMatchObject({ status: 'error', lastError: 'Could not reach Google. Check your internet connection.' });
    await expect(accountCard(options, ANA).getByTestId('account-status')).toHaveText(
      'Could not reach Google. Check your internet connection.',
    );
    const popup = await openPopup(ext);
    await expect(popup.getByTestId('banner-sync-error')).toContainText('Could not reach Google.');
    // The failed attempt is not passed off as a sync.
    await expect(popup.getByTestId('status-line')).toHaveText('1 account · synced 6 min ago');
    await expect(eventRow(popup, eventKey(event))).toBeVisible();

    // Back online.
    mock.setOutage('off');
    await popup.getByTestId('banner-sync-retry').click();
    await expect(popup.getByTestId('banner-sync-error')).toHaveCount(0);
    await expect(popup.getByTestId('status-line')).toHaveText('1 account · synced just now');
    expect((await ext.storage()).sync?.lastError).toBeUndefined();
    await expect(accountCard(options, ANA)).toHaveAttribute('data-status', 'ok');
  });

  test('an account connected while Google Calendar is down is kept, and read once Google is back', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const event = mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Waiting for Google' }));
    mock.setOutage('http', /calendar\/v3/);
    mock.queueLogin(ANA);
    const options = await ext.openOptions();
    await options.getByTestId('add-account').click();

    // The sign-in itself worked, so the account is there; only its calendars are unread.
    const card = accountCard(options, ANA);
    await expect(card).toHaveAttribute('data-status', 'error');
    await expect(card.getByTestId('account-status')).toContainText('HTTP 503');
    await expect(options.getByTestId('account-error')).toHaveCount(0);
    const popup = await openPopup(ext);
    await expect(popup.getByTestId('empty-state')).toContainText('Your calendars could not be read');
    await expect(popup.getByTestId('banner-sync-error')).toContainText(`Could not refresh ${ANA}: `);
    expect(await webUrls(ext)).toEqual([]);

    mock.setOutage('off');
    await popup.getByTestId('banner-sync-retry').click();
    await expect(popup.getByTestId('banner-sync-error')).toHaveCount(0);
    await expect(card).toHaveAttribute('data-status', 'ok');
    await expect(eventRow(popup, eventKey(event))).toHaveAttribute('data-handled', 'opened');
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(event), ANA)]);
  });

  test('one account failing does not stop the other from syncing', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    mock.addAccount(BEN);
    await connect(ext, mock, ANA);
    const options = await connect(ext, mock, BEN);
    mock.setOutage('http', new RegExp(`calendars/${BEN}/`));
    const fresh = mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'Fresh for Ana' }));
    await ext.dbl.syncAll();

    await expect(accountCard(options, ANA)).toHaveAttribute('data-status', 'ok');
    await expect(accountCard(options, BEN)).toHaveAttribute('data-status', 'error');
    const popup = await openPopup(ext);
    await expect(eventRow(popup, eventKey(fresh))).toBeVisible();
    await expect(popup.getByTestId('banner-sync-error')).toContainText(`Could not refresh ${BEN}: `);
    await expect(popup.getByTestId('status-line')).toHaveText('2 accounts · synced just now');
    expect((await ext.storage()).sync?.lastError).toBeUndefined();
  });

  test('a meeting that comes due in the middle of a slow sync still opens on time', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    await connect(ext, mock, ANA);
    const event = mock.addEvent(ANA, meeting({ startsIn: 63, title: 'During a slow sync' }));
    await ext.dbl.syncAll();

    mock.setDelay(4_500, /calendarList$/);
    const slowSync = ext.dbl.syncAll();
    await ext.waitForTab('meet.google.com');
    const openedAt = (await ext.storage()).handled?.[eventKey(event)]?.at ?? 0;
    expect(openedAt).toBeGreaterThanOrEqual(startOf(event) - 60_000);
    expect(openedAt).toBeLessThan(startOf(event) - 60_000 + 2_000);
    expect((await ext.storage()).sync?.inProgress).toBe(true);

    await slowSync;
    expect(await webUrls(ext)).toEqual([asAccount(linkOf(event), ANA)]);
    expect(navigationsTo(ext, asAccount(linkOf(event), ANA))).toBe(1);
  });

  test('one calendar that cannot be read does not hide the others', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    mock.addCalendar(ANA, { id: SIDE, summary: 'Side projects' });
    const side = mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'On the side calendar' }), SIDE);
    const options = await connect(ext, mock, ANA);
    const popup = await openPopup(ext);
    await expect(eventRow(popup, eventKey(side))).toBeVisible();

    mock.setOutage('http', /side@group/);
    const fresh = mock.addEvent(ANA, meeting({ startsIn: 2400, title: 'New on the main calendar' }));
    await ext.dbl.syncAll();

    await expect(eventRow(popup, eventKey(fresh))).toBeVisible();
    await expect(eventRow(popup, eventKey(side))).toBeVisible();
    await expect(accountCard(options, ANA)).toHaveAttribute('data-status', 'ok');
    await expect(popup.getByTestId('banner-sync-error')).toHaveCount(0);
  });

  test('a sign-in page that cannot be loaded is reported as a connection problem', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    mock.setOutage('http', /oauth2/);
    const options = await ext.openOptions();
    await options.getByTestId('add-account').click();
    await expect(options.getByTestId('account-error')).toHaveText(
      'The Google sign-in page could not be loaded. Check your internet connection.',
    );
    await expect(options.getByTestId('account')).toHaveCount(0);

    // The token exchange failing after consent must not leave half an account behind either.
    mock.setOutage('http', /token/);
    mock.queueLogin(ANA);
    await options.getByTestId('add-account').click();
    await expect(options.getByTestId('account-error')).toHaveText(
      "Google's sign-in service is having trouble (HTTP 503).",
    );
    await expect(options.getByTestId('account')).toHaveCount(0);
    expect((await ext.storage()).tokens ?? {}).toEqual({});
  });
});

test.describe('calendars', () => {
  test('a shared calendar is read only once it is switched on, and dropped when switched off', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    mock.addCalendar(ANA, { id: TEAM, summary: 'Team', accessRole: 'reader', backgroundColor: '#0b8043' });
    const event = mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'Team weekly', rsvp: 'none' }), TEAM);
    const key = eventKey(event);
    const options = await connect(ext, mock, ANA);
    const popup = await openPopup(ext);
    await expect(popup.getByTestId('popup-root')).toHaveAttribute('data-state', 'ready');
    await expect(popup.getByTestId('event')).toHaveCount(0);
    expect(mock.requests({ path: new RegExp(`${TEAM}/events$`) })).toEqual([]);

    const toggle = calendarRow(options, ANA, TEAM).getByTestId('calendar-toggle');
    await toggle.check();
    await expect(eventRow(popup, key).getByTestId('event-account')).toHaveText(`${ANA} · Team`);
    expect(mock.requests({ path: new RegExp(`${TEAM}/events$`) })).toHaveLength(1);
    expect((await ext.alarms()).map((alarm) => alarm.name)).toContain(`open|${key}`);
    expect((await ext.badge()).text).toBe('30m');

    // The choice is the user's: a later sync does not reset it.
    await ext.dbl.syncAll();
    await expect(toggle).toBeChecked();
    await expect(eventRow(popup, key)).toBeVisible();

    mock.clearRequests();
    await toggle.uncheck();
    await expect(popup.getByTestId('event')).toHaveCount(0);
    await expect.poll(async () => (await ext.alarms()).map((alarm) => alarm.name)).toEqual(['tick']);
    expect((await ext.badge()).text).toBe('');
    expect(mock.requests()).toEqual([]);
    await ext.dbl.syncAll();
    await expect(toggle).not.toBeChecked();
    expect(mock.requests({ path: new RegExp(`${TEAM}/events$`) })).toEqual([]);
    expect(Object.values((await ext.storage()).buckets ?? {}).map((bucket) => bucket.calendarId)).toEqual([ANA]);
  });

  test('a choice made while a sync is running is kept, whichever way it goes', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    mock.addCalendar(ANA, { id: TEAM, summary: 'Team', accessRole: 'reader' });
    const team = mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'Team thing', rsvp: 'none' }), TEAM);
    mock.addEvent(ANA, meeting({ startsIn: 2400, title: 'Own thing' }));
    const options = await connect(ext, mock, ANA);
    const popup = await openPopup(ext);
    await expect(popup.getByTestId('event-title')).toHaveText(['Own thing']);
    const held = (): Promise<unknown> =>
      expect.poll(() => mock.requests({ path: /events$/ }).filter((request) => request.status === 0).length).toBeGreaterThan(0);

    // Switched on while the sync is still waiting for Google.
    mock.setDelay(700, /events$/);
    let sync = ext.dbl.syncAll();
    await held();
    await calendarRow(options, ANA, TEAM).getByTestId('calendar-toggle').check();
    await sync;
    await expect(calendarRow(options, ANA, TEAM).getByTestId('calendar-toggle')).toBeChecked();
    await expect(popup.getByTestId('event-title')).toHaveText(['Team thing', 'Own thing']);

    // Switched off while the next one is.
    mock.clearRequests();
    sync = ext.dbl.syncAll();
    await held();
    await calendarRow(options, ANA, ANA).getByTestId('calendar-toggle').uncheck();
    await sync;
    mock.setDelay(0);
    await ext.dbl.syncAll();
    await expect(calendarRow(options, ANA, ANA).getByTestId('calendar-toggle')).not.toBeChecked();
    await expect(popup.getByTestId('event-title')).toHaveText(['Team thing']);
    expect((await ext.alarms()).map((alarm) => alarm.name).sort()).toEqual([`open|${eventKey(team)}`, 'tick']);
    expect(Object.values((await ext.storage()).buckets ?? {}).map((bucket) => bucket.calendarId)).toEqual([TEAM]);
  });

  test('a calendar whose id needs escaping in the address can be watched', async ({ ext, mock }) => {
    const holidays = 'en.usa#holiday@group.v.calendar.google.com';
    mock.addAccount(ANA);
    mock.addCalendar(ANA, { id: holidays, summary: 'Holidays in United States', accessRole: 'reader' });
    const event = mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'Holiday call', rsvp: 'none' }), holidays);
    const options = await connect(ext, mock, ANA);
    await calendarRow(options, ANA, holidays).getByTestId('calendar-toggle').check();

    const popup = await openPopup(ext);
    await expect(eventRow(popup, eventKey(event)).getByTestId('event-account')).toHaveText(`${ANA} · Holidays in United States`);
    await expect(accountCard(options, ANA)).toHaveAttribute('data-status', 'ok');
    expect(mock.requests({ path: `/calendar/v3/calendars/${holidays}/events` }).map((request) => request.status)).toEqual([200]);
  });

  test('the main calendar can be switched off too', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const event = mock.addEvent(ANA, meeting({ startsIn: 64, title: 'Not wanted' }));
    const options = await connect(ext, mock, ANA);
    await calendarRow(options, ANA, ANA).getByTestId('calendar-toggle').uncheck();
    await expect.poll(async () => (await ext.alarms()).map((alarm) => alarm.name)).toEqual(['tick']);

    const popup = await openPopup(ext);
    await expect(popup.getByTestId('event')).toHaveCount(0);
    await expect(popup.getByTestId('empty-state')).toContainText('Nothing to join');
    await expect(eventRow(popup, eventKey(event))).toHaveCount(0);

    // Watching nothing is a choice, not a failure.
    mock.clearRequests();
    await ext.dbl.syncAll();
    await expect(accountCard(options, ANA)).toHaveAttribute('data-status', 'ok');
    expect(mock.requests({ path: /events$/ })).toEqual([]);
    await expect(popup.getByTestId('banner-sync-error')).toHaveCount(0);
  });

  test('a calendar switched on and off in quick succession ends up the way it was left', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    mock.addCalendar(ANA, { id: TEAM, summary: 'Team', accessRole: 'reader' });
    const event = mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'Team thing', rsvp: 'none' }), TEAM);
    const options = await connect(ext, mock, ANA);
    const row = calendarRow(options, ANA, TEAM);
    const toggle = row.getByTestId('calendar-toggle');

    mock.setDelay(200);
    for (const wanted of [true, false, true, false, true]) await toggle.setChecked(wanted);
    await expect(row).not.toHaveAttribute('aria-busy', 'true');
    mock.setDelay(0);
    await ext.dbl.syncAll();

    await expect(toggle).toBeChecked();
    expect((await ext.storage()).accounts?.[0]?.calendars.find((calendar) => calendar.id === TEAM)?.enabled).toBe(true);
    const popup = await openPopup(ext);
    await expect(eventRow(popup, eventKey(event))).toBeVisible();
  });

  test('a meeting seen on a shared calendar is judged by the user’s own answer to it', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    mock.addCalendar(ANA, { id: TEAM, summary: 'Team', accessRole: 'reader' });
    const options = await connect(ext, mock, ANA);
    await calendarRow(options, ANA, TEAM).getByTestId('calendar-toggle').check();
    await expect(calendarRow(options, ANA, TEAM).getByTestId('calendar-toggle')).toBeEnabled();

    const declined = meeting({ startsIn: 20, title: 'Declined, but on the team calendar' });
    mock.addEvent(ANA, copyFor(declined, 'declined'));
    mock.addEvent(ANA, copyFor(declined, 'none'), TEAM);
    const teamOnly = mock.addEvent(ANA, meeting({ startsIn: 30, title: 'Only on the team calendar', rsvp: 'none' }), TEAM);
    await ext.dbl.syncAll();

    expect(await webUrls(ext)).toEqual([asAccount(linkOf(teamOnly), ANA)]);
    const popup = await openPopup(ext);
    await expect(popup.getByTestId('event')).toHaveCount(2);
    await expect(eventRow(popup, eventKey(declined))).toHaveAttribute('data-reason', 'declined');
  });

  test('a calendar deleted at Google disappears together with its meetings', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    mock.addCalendar(ANA, { id: SIDE, summary: 'Side projects' });
    const event = mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'Side meeting' }), SIDE);
    const options = await connect(ext, mock, ANA);
    await expect(calendarRow(options, ANA, SIDE)).toBeVisible();
    expect((await ext.alarms()).map((alarm) => alarm.name)).toContain(`open|${eventKey(event)}`);

    mock.removeCalendar(ANA, SIDE);
    await options.getByTestId('sync-now').click();
    await expect(calendarRow(options, ANA, SIDE)).toHaveCount(0);
    await expect.poll(async () => (await ext.alarms()).map((alarm) => alarm.name)).toEqual(['tick']);
    await expect(accountCard(options, ANA)).toHaveAttribute('data-status', 'ok');
  });
});

test.describe('changes on the calendar', () => {
  test('a moved meeting moves its alarm, a cancelled one loses it', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    const event = mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'Moving target' }));
    await connect(ext, mock, ANA);
    const popup = await openPopup(ext);
    const oneShots = async (): Promise<Array<[string, number]>> =>
      (await ext.alarms()).filter((alarm) => alarm.name !== 'tick').map((alarm) => [alarm.name, alarm.scheduledTime]);
    expect(await oneShots()).toEqual([[`open|${eventKey(event)}`, startOf(event) - 60_000]]);

    const later = startOf(event) + 15 * 60_000;
    const moved = mock.updateEvent(ANA, event.id ?? '', {
      start: { dateTime: new Date(later).toISOString() },
      end: { dateTime: new Date(later + 30 * 60_000).toISOString() },
    });
    await popup.getByTestId('sync-button').click();
    await expect(eventRow(popup, eventKey(moved))).toBeVisible();
    await expect(eventRow(popup, eventKey(event))).toHaveCount(0);
    expect(await oneShots()).toEqual([[`open|${eventKey(moved)}`, later - 60_000]]);
    expect((await ext.badge()).text).toBe('45m');

    mock.updateEvent(ANA, event.id ?? '', { status: 'cancelled' });
    await popup.getByTestId('sync-button').click();
    await expect(popup.getByTestId('event')).toHaveCount(0);
    expect(await oneShots()).toEqual([]);
    expect((await ext.badge()).text).toBe('');
  });

  test('a busy day is read page by page', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    for (const name of ['alpha', 'beta', 'gamma']) {
      mock.addCalendar(ANA, { id: `${name}@group.calendar.google.com`, summary: name });
    }
    const events = Array.from({ length: 7 }, (_, index) =>
      mock.addEvent(ANA, meeting({ startsIn: 1800 + index * 900, title: `Meeting ${index + 1}` })),
    );
    mock.setMaxPageSize(3);
    const options = await connect(ext, mock, ANA);

    await expect(accountCard(options, ANA).getByTestId('calendar')).toHaveCount(4);
    const popup = await openPopup(ext);
    await expect(popup.getByTestId('event-title')).toHaveText(events.map((event) => event.summary ?? ''));
    const pages = (path: RegExp): number => mock.requests({ path }).length;
    expect(pages(/calendarList$/)).toBe(2);
    expect(pages(new RegExp(`calendars/${ANA}/events$`))).toBe(3);
    expect(mock.requests({ path: new RegExp(`calendars/${ANA}/events$`) }).filter((request) => request.query.pageToken)).toHaveLength(2);
    expect((await ext.alarms()).filter((alarm) => alarm.name.startsWith('open|'))).toHaveLength(7);
  });

  test('the popup shows a sync in progress and picks up what it brings', async ({ ext, mock }) => {
    mock.addAccount(ANA);
    await connect(ext, mock, ANA);
    const popup = await openPopup(ext);
    await expect(popup.getByTestId('empty-state')).toContainText('No video meetings in the next 24 hours.');

    const event = mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'Fresh' }));
    mock.setDelay(400);
    await popup.getByTestId('sync-button').click();
    await expect(popup.getByTestId('status-line')).toHaveText('Syncing…');
    await expect(popup.getByTestId('sync-button')).toHaveAttribute('aria-busy', 'true');
    await expect(eventRow(popup, eventKey(event))).toBeVisible();
    await expect(popup.getByTestId('status-line')).toHaveText('1 account · synced just now');
    await expect(popup.getByTestId('sync-button')).not.toHaveAttribute('aria-busy', 'true');
    await expect(popup.getByTestId('empty-state')).toHaveCount(0);
  });
});
