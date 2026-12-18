/**
 * Connecting, failing to connect and removing Google accounts, through the
 * options page and the real chrome.identity sign-in flow.
 */
import { EXTENSION_REDIRECT_URI, TEST_CLIENT_ID, expect, meeting, test } from './fixtures';
import { ANA, BEN, accountCard, calendarRow, connect, openPopup } from './helpers';

const CALENDAR_SCOPES = [
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar.events.readonly',
];

test('connecting an account signs in with PKCE and lists its calendars', async ({ ext, mock }) => {
  const account = mock.addAccount(ANA);
  mock.addCalendar(ANA, { id: 'side@group.calendar.google.com', summary: 'Side projects', backgroundColor: '#7986cb' });
  mock.addCalendar(ANA, { id: 'archive@group.calendar.google.com', summary: 'Archive', selected: false });
  mock.addCalendar(ANA, { id: 'team@group.calendar.google.com', summary: 'Team', accessRole: 'reader' });
  mock.addCalendar(ANA, { id: 'boss@example.com', summary: 'Boss', accessRole: 'freeBusyReader' });
  mock.addCalendar(ANA, {
    id: 'en.usa#holiday@group.v.calendar.google.com',
    summary: 'Holidays in United States',
    accessRole: 'reader',
  });

  const options = await connect(ext, mock, ANA);

  const [consent] = mock.requests({ path: '/o/oauth2/v2/auth' });
  expect(consent?.query).toMatchObject({
    client_id: TEST_CLIENT_ID,
    redirect_uri: EXTENSION_REDIRECT_URI,
    response_type: 'code',
    access_type: 'offline',
    prompt: 'consent select_account',
    code_challenge_method: 'S256',
  });
  expect(consent?.query.scope?.split(' ')).toEqual(expect.arrayContaining(['openid', 'email', ...CALENDAR_SCOPES]));
  expect(consent?.query.state).toBeTruthy();
  expect(consent?.query.login_hint).toBeUndefined();
  const [exchange] = mock.requests({ path: '/token' });
  expect(exchange?.form).toMatchObject({ grant_type: 'authorization_code', redirect_uri: EXTENSION_REDIRECT_URI });
  expect(exchange?.form.code_verifier?.length).toBeGreaterThanOrEqual(43);

  const card = accountCard(options, ANA);
  await expect(card).toHaveAttribute('data-account-id', account.sub);
  await expect(card.getByTestId('account-email')).toHaveText(ANA);
  await expect(card.getByTestId('account-status')).toHaveText('Connected · synced just now');
  await expect(card.getByTestId('account-reconnect')).toHaveCount(0);

  // Primary first, then the user's own calendars, then shared ones, free/busy last.
  const rows = card.getByTestId('calendar');
  await expect(rows).toHaveCount(6);
  const listed = await rows.evaluateAll((items) =>
    items.map((item) => {
      const box = item.querySelector<HTMLInputElement>('[data-testid="calendar-toggle"]');
      return [item.getAttribute('data-calendar-id'), box?.checked, box?.disabled];
    }),
  );
  expect(listed).toEqual([
    [ANA, true, false],
    ['archive@group.calendar.google.com', false, false],
    ['side@group.calendar.google.com', true, false],
    ['en.usa#holiday@group.v.calendar.google.com', false, false],
    ['team@group.calendar.google.com', false, false],
    ['boss@example.com', false, true],
  ]);
  await expect(calendarRow(options, ANA, 'team@group.calendar.google.com')).toContainText('shared with you');
  await expect(calendarRow(options, ANA, 'boss@example.com')).toContainText('free/busy only');
  await expect(calendarRow(options, ANA, 'side@group.calendar.google.com')).toContainText('Side projects');

  // Only watched calendars are read.
  const read = mock.requests({ path: /\/events$/ }).map((entry) => entry.path.split('/')[4]);
  expect(read.sort()).toEqual([ANA, 'side@group.calendar.google.com']);
});

test('tokens and sign-in secrets never reach the pages or the log', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  mock.addEvent(ANA, meeting({ startsIn: 3600, title: 'Later' }));
  const options = await connect(ext, mock, ANA);

  const stored = await ext.storage();
  const [record] = Object.values(stored.tokens ?? {});
  const exchange = mock.requests({ path: '/token' })[0]?.form;
  const secrets = [
    record?.accessToken,
    record?.refreshToken,
    exchange?.code,
    exchange?.code_verifier,
    exchange?.client_secret,
  ];
  for (const secret of secrets) expect(secret).toBeTruthy();

  await options.getByTestId('log-refresh').click();
  await expect(options.getByTestId('log-entry').first()).toBeVisible();
  const seenByPages = [
    JSON.stringify(await ext.send({ type: 'getState' })),
    JSON.stringify(await ext.send({ type: 'getLog' })),
    await options.content(),
    await (await openPopup(ext)).content(),
    ext.log.join('\n'),
  ].join('\n');
  for (const secret of secrets) expect(seenByPages).not.toContain(secret);
});

test('a second account is listed next to the first, and adding one twice changes nothing', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  mock.addAccount(BEN);
  await connect(ext, mock, ANA);
  const options = await connect(ext, mock, BEN);
  await expect(options.getByTestId('account-email')).toHaveText([ANA, BEN]);

  await connect(ext, mock, ANA);
  await expect(options.getByTestId('account-email')).toHaveText([ANA, BEN]);
  expect((await ext.storage()).accounts?.map((account) => account.email)).toEqual([ANA, BEN]);

  const popup = await openPopup(ext);
  await expect(popup.getByTestId('popup-root')).toHaveAttribute('data-state', 'ready');
  await expect(popup.getByTestId('status-line')).toHaveText('2 accounts · synced just now');
});

test('refusing consent is reported as a cancelled sign-in', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  mock.queueDenial();
  const options = await ext.openOptions();
  await options.getByTestId('add-account').click();

  await expect(options.getByTestId('account-error')).toHaveText('Sign-in was cancelled.');
  await expect(options.getByTestId('add-account')).not.toHaveAttribute('aria-busy', 'true');
  await expect(options.getByTestId('add-account')).toHaveText('Add account');
  await expect(options.getByTestId('account')).toHaveCount(0);
  expect(mock.requests({ path: '/token' })).toEqual([]);
  expect((await ext.storage()).accounts ?? []).toEqual([]);
});

test('closing the sign-in window cancels; choosing an account in it connects', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  const options = await ext.openOptions();
  const add = options.getByTestId('add-account');

  // Nothing is queued, so Google's page stays open like it does for a real person.
  await add.click();
  const signIn = await ext.waitForTab(mock.authEndpoint);
  await expect(add).toHaveAttribute('aria-busy', 'true');
  await expect(add).toHaveText('Signing in…');
  await signIn.close();
  await expect(options.getByTestId('account-error')).toHaveText('Sign-in was cancelled.');
  await expect(add).toHaveText('Add account');
  await expect(options.getByTestId('account')).toHaveCount(0);

  await add.click();
  await expect(options.getByTestId('account-error')).toHaveCount(0);
  const again = await ext.waitForTab(mock.authEndpoint);
  await again.locator(`a[data-pick="${ANA}"]`).click();
  await expect(accountCard(options, ANA)).toHaveAttribute('data-status', 'ok');
  await expect(add).not.toHaveAttribute('aria-busy', 'true');
});

test('an account without both calendar permissions is not added', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  mock.queueLogin(ANA, { grantedScopes: ['openid', 'email', CALENDAR_SCOPES[0] ?? ''] });
  const options = await ext.openOptions();
  await options.getByTestId('add-account').click();

  await expect(options.getByTestId('account-error')).toHaveText(
    'Calendar access was not granted. Tick both calendar permissions and try again.',
  );
  await expect(options.getByTestId('account')).toHaveCount(0);
  const stored = await ext.storage();
  expect(stored.accounts ?? []).toEqual([]);
  expect(stored.tokens ?? {}).toEqual({});
});

test('an account Google does not name is not added', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  const options = await ext.openOptions();
  // Without the "email" permission, and then without "openid", there is no telling whose calendars these are.
  for (const identity of [['openid'], ['email']]) {
    mock.queueLogin(ANA, { grantedScopes: [...identity, ...CALENDAR_SCOPES] });
    await options.getByTestId('add-account').click();
    await expect(options.getByTestId('account-error')).toHaveText(
      'Google did not say which account signed in. Please try again.',
    );
    await expect(options.getByTestId('add-account')).not.toHaveAttribute('aria-busy', 'true');
  }
  await expect(options.getByTestId('account')).toHaveCount(0);
  expect((await ext.storage()).tokens ?? {}).toEqual({});
});

test('a sign-in answer that does not belong to this sign-in is thrown away unused', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  mock.queueLogin(ANA, { foreignState: true });
  const options = await ext.openOptions();
  await options.getByTestId('add-account').click();

  await expect(options.getByTestId('account-error')).toHaveText(
    'The sign-in answer did not match the request. Please try again.',
  );
  await expect(options.getByTestId('account')).toHaveCount(0);
  // The code that came with it is never redeemed.
  expect(mock.requests({ path: '/token' })).toEqual([]);
});

test('a second sign-in cannot be started while one is open, and the first one still completes', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  const options = await ext.openOptions();
  await options.getByTestId('add-account').click();
  const signIn = await ext.waitForTab(mock.authEndpoint);

  await expect(ext.send({ type: 'addAccount' })).rejects.toThrow('A Google sign-in window is already open.');
  await signIn.locator(`a[data-pick="${ANA}"]`).click();
  await expect(accountCard(options, ANA)).toHaveAttribute('data-status', 'ok');
  expect(mock.requests({ path: '/o/oauth2/v2/auth' }).filter((request) => !request.query.mock_pick)).toHaveLength(1);
});

test('a new account that comes without long-term access is not added', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  mock.queueLogin(ANA, { omitRefreshToken: true });
  const options = await ext.openOptions();
  await options.getByTestId('add-account').click();

  await expect(options.getByTestId('account-error')).toContainText('Google did not grant long-term access.');
  await expect(options.getByTestId('account')).toHaveCount(0);
  expect((await ext.storage()).tokens ?? {}).toEqual({});
});

test('removing an account asks first, then revokes access and forgets its meetings', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  mock.addAccount(BEN);
  mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'Ana only' }));
  mock.addEvent(BEN, meeting({ startsIn: 2400, title: 'Ben only' }));
  await connect(ext, mock, ANA);
  const options = await connect(ext, mock, BEN);
  const refreshToken = Object.values((await ext.storage()).tokens ?? {})[0]?.refreshToken;
  const popup = await openPopup(ext);
  await expect(popup.getByTestId('event-title')).toHaveText(['Ana only', 'Ben only']);
  expect((await ext.alarms()).filter((alarm) => alarm.name.startsWith('open|'))).toHaveLength(2);

  const card = accountCard(options, ANA);
  await card.getByTestId('account-remove').click();
  await expect(card).toContainText('Remove this account?');
  await card.getByTestId('account-remove-cancel').click();
  await expect(card.getByTestId('account-remove-confirm')).toHaveCount(0);
  expect(mock.requests({ path: '/revoke' })).toEqual([]);

  await card.getByTestId('account-remove').click();
  await card.getByTestId('account-remove-confirm').click();
  await expect(card).toHaveCount(0);
  await expect(options.getByTestId('account-email')).toHaveText([BEN]);

  const [revoke] = mock.requests({ path: '/revoke' });
  expect(revoke).toMatchObject({ method: 'POST', status: 200, account: ANA });
  expect(revoke?.form.token).toBe(refreshToken);

  const stored = await ext.storage();
  expect(stored.accounts?.map((account) => account.email)).toEqual([BEN]);
  expect(Object.keys(stored.tokens ?? {})).toHaveLength(1);
  expect(Object.values(stored.buckets ?? {}).map((bucket) => bucket.calendarId)).toEqual([BEN]);
  await expect(popup.getByTestId('event-title')).toHaveText(['Ben only']);
  expect((await ext.alarms()).filter((alarm) => alarm.name.startsWith('open|'))).toHaveLength(1);
});

test('an account removed in the middle of a sync stays removed', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'Must not come back' }));
  const options = await connect(ext, mock, ANA);

  mock.setDelay(700, /events$/);
  const sync = ext.dbl.syncAll();
  await expect.poll(() => mock.requests({ path: /events$/ }).filter((request) => request.status === 0).length).toBe(1);
  const card = accountCard(options, ANA);
  await card.getByTestId('account-remove').click();
  await card.getByTestId('account-remove-confirm').click();
  await expect(card).toHaveCount(0);
  await sync;
  await ext.dbl.runScheduler();

  const stored = await ext.storage();
  expect(stored.accounts).toEqual([]);
  expect(stored.tokens).toEqual({});
  expect(stored.buckets).toEqual({});
  expect(stored.sync?.inProgress).toBe(false);
  expect((await ext.alarms()).map((alarm) => alarm.name)).toEqual(['tick']);
  const popup = await openPopup(ext);
  await expect(popup.getByTestId('popup-root')).toHaveAttribute('data-state', 'no-accounts');
  await expect(popup.getByTestId('event')).toHaveCount(0);
});

test('an account that needs reconnecting can simply be removed instead', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'From the lost account' }));
  const options = await connect(ext, mock, ANA);
  mock.revokeAccount(ANA);
  await ext.dbl.syncAll();
  const card = accountCard(options, ANA);
  await expect(card).toHaveAttribute('data-status', 'needs_reconnect');
  expect((await ext.badge()).text).toBe('!');

  await card.getByTestId('account-remove').click();
  await card.getByTestId('account-remove-confirm').click();
  await expect(card).toHaveCount(0);
  await expect(options.getByTestId('account-error')).toHaveCount(0);
  expect((await ext.badge()).text).toBe('');
  expect((await ext.alarms()).map((alarm) => alarm.name)).toEqual(['tick']);
  const popup = await openPopup(ext);
  await expect(popup.getByTestId('popup-root')).toHaveAttribute('data-state', 'no-accounts');
  await expect(popup.getByTestId('banner-reconnect')).toHaveCount(0);
});

test('an account can be removed while Google is unreachable', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  const options = await connect(ext, mock, ANA);
  mock.setOutage('network');

  const card = accountCard(options, ANA);
  await card.getByTestId('account-remove').click();
  await card.getByTestId('account-remove-confirm').click();
  await expect(card).toHaveCount(0);
  await expect(options.getByTestId('accounts-empty')).toBeVisible();
  const stored = await ext.storage();
  expect(stored.accounts).toEqual([]);
  expect(stored.tokens).toEqual({});

  const popup = await openPopup(ext);
  await expect(popup.getByTestId('popup-root')).toHaveAttribute('data-state', 'no-accounts');
});
