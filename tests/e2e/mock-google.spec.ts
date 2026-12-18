/**
 * The mock Google server on its own, over plain HTTP and without a browser.
 * If these fail, nothing the extension tests say about OAuth or sync can be trusted.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { GCalCalendarListEntry, GCalEvent } from '../../src/shared/types';
import { EXTENSION_REDIRECT_URI, TEST_CLIENT_ID, TEST_CLIENT_SECRET, attachment, eventKey, expect, meeting, test } from './fixtures';
import type { MockGoogle } from './fixtures';

const ANA = 'ana@example.com';
const SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar.events.readonly',
];

interface TokenBody {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope: string;
  token_type: string;
  id_token?: string;
  error?: string;
  error_description?: string;
}

interface ListBody<T> {
  kind?: string;
  items: T[];
  nextPageToken?: string;
}

function challengeFor(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function newVerifier(): string {
  return randomBytes(32).toString('base64url');
}

/** Visits the consent URL the way the browser does, without following the redirect. */
async function visitConsent(mock: MockGoogle, verifier: string, overrides: Record<string, string> = {}): Promise<Response> {
  const params = new URLSearchParams({
    client_id: TEST_CLIENT_ID,
    redirect_uri: EXTENSION_REDIRECT_URI,
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent select_account',
    code_challenge: challengeFor(verifier),
    code_challenge_method: 'S256',
    state: 'state-123',
    ...overrides,
  });
  return fetch(`${mock.authEndpoint}?${params.toString()}`, { redirect: 'manual' });
}

function redirectOf(response: Response): URL {
  expect(response.status).toBe(302);
  return new URL(response.headers.get('location') ?? '');
}

async function postForm(url: string, form: Record<string, string>): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });
}

async function exchangeCode(mock: MockGoogle, code: string, verifier: string, overrides: Record<string, string> = {}): Promise<Response> {
  return postForm(mock.tokenEndpoint, {
    grant_type: 'authorization_code',
    code,
    client_id: TEST_CLIENT_ID,
    client_secret: TEST_CLIENT_SECRET,
    redirect_uri: EXTENSION_REDIRECT_URI,
    code_verifier: verifier,
    ...overrides,
  });
}

async function refresh(mock: MockGoogle, refreshToken: string): Promise<Response> {
  return postForm(mock.tokenEndpoint, {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: TEST_CLIENT_ID,
    client_secret: TEST_CLIENT_SECRET,
  });
}

/** The whole sign-in for an account that already exists in the mock. */
async function signIn(mock: MockGoogle, email: string): Promise<TokenBody & { refresh_token: string }> {
  const verifier = newVerifier();
  mock.queueLogin(email);
  const code = redirectOf(await visitConsent(mock, verifier)).searchParams.get('code') ?? '';
  const response = await exchangeCode(mock, code, verifier);
  expect(response.status).toBe(200);
  const body = (await response.json()) as TokenBody;
  expect(body.refresh_token).toBeTruthy();
  return { ...body, refresh_token: body.refresh_token ?? '' };
}

async function api(mock: MockGoogle, pathAndQuery: string, accessToken: string): Promise<Response> {
  return fetch(`${mock.calendarApiBase}${pathAndQuery}`, { headers: { Authorization: `Bearer ${accessToken}` } });
}

function eventsPath(calendarId: string, query: Record<string, string> = {}): string {
  const params = new URLSearchParams({ singleEvents: 'true', orderBy: 'startTime', ...query });
  return `/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`;
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const [, payload = ''] = token.split('.');
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
}

test.describe('OAuth', () => {
  test('authorization code flow with PKCE issues tokens for the queued account', async ({ mock }) => {
    const account = mock.addAccount(ANA);
    mock.queueLogin(ANA);
    const verifier = newVerifier();

    const back = redirectOf(await visitConsent(mock, verifier));
    expect(`${back.origin}${back.pathname}`).toBe(EXTENSION_REDIRECT_URI);
    expect(back.searchParams.get('state')).toBe('state-123');
    const code = back.searchParams.get('code') ?? '';
    expect(code).not.toBe('');

    const response = await exchangeCode(mock, code, verifier);
    expect(response.status).toBe(200);
    const tokens = (await response.json()) as TokenBody;
    expect(tokens.token_type).toBe('Bearer');
    expect(tokens.expires_in).toBeGreaterThan(0);
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeTruthy();
    expect(tokens.scope.split(' ')).toEqual(expect.arrayContaining(SCOPES));

    const claims = decodeJwtPayload(tokens.id_token ?? '');
    expect(claims.sub).toBe(account.sub);
    expect(claims.email).toBe(ANA);

    const list = await api(mock, '/users/me/calendarList', tokens.access_token);
    expect(list.status).toBe(200);
  });

  test('a wrong code verifier is rejected, and a code works only once', async ({ mock }) => {
    mock.addAccount(ANA);
    mock.queueLogin(ANA);
    const verifier = newVerifier();
    const code = redirectOf(await visitConsent(mock, verifier)).searchParams.get('code') ?? '';

    const wrong = await exchangeCode(mock, code, newVerifier());
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as TokenBody).error).toBe('invalid_grant');

    const missing = await exchangeCode(mock, code, '');
    expect(missing.status).toBe(400);

    expect((await exchangeCode(mock, code, verifier)).status).toBe(200);
    const replay = await exchangeCode(mock, code, verifier);
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as TokenBody).error).toBe('invalid_grant');
  });

  test('the token endpoint checks the client, its secret and the redirect URI', async ({ mock }) => {
    mock.addAccount(ANA);
    mock.queueLogin(ANA);
    const verifier = newVerifier();
    const code = redirectOf(await visitConsent(mock, verifier)).searchParams.get('code') ?? '';

    expect((await exchangeCode(mock, code, verifier, { client_id: 'someone-else' })).status).toBe(401);
    expect((await exchangeCode(mock, code, verifier, { client_secret: 'wrong' })).status).toBe(401);
    const mismatch = await exchangeCode(mock, code, verifier, { redirect_uri: `${EXTENSION_REDIRECT_URI}/` });
    expect(mismatch.status).toBe(400);
    expect(((await mismatch.json()) as TokenBody).error).toBe('redirect_uri_mismatch');
    expect((await postForm(mock.tokenEndpoint, { grant_type: 'password', client_id: TEST_CLIENT_ID, client_secret: TEST_CLIENT_SECRET })).status).toBe(400);
  });

  test('a malformed consent request gets an error page, never a redirect', async ({ mock }) => {
    mock.addAccount(ANA);
    const verifier = newVerifier();
    const cases: Array<Record<string, string>> = [
      { client_id: 'someone-else' },
      { redirect_uri: 'https://evil.example/oauth2' },
      { response_type: 'token' },
      { code_challenge_method: 'plain' },
      { code_challenge: 'too-short' },
      { scope: '' },
    ];
    for (const overrides of cases) {
      const response = await visitConsent(mock, verifier, overrides);
      expect(response.status, JSON.stringify(overrides)).toBeGreaterThanOrEqual(400);
      expect(response.headers.get('location'), JSON.stringify(overrides)).toBeNull();
    }
  });

  test('a queued denial redirects with error=access_denied', async ({ mock }) => {
    mock.addAccount(ANA);
    mock.queueDenial();
    const back = redirectOf(await visitConsent(mock, newVerifier()));
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('state')).toBe('state-123');
    expect(back.searchParams.has('code')).toBe(false);
  });

  test('with nothing queued the consent page waits and offers the accounts', async ({ mock }) => {
    mock.addAccount(ANA);
    const verifier = newVerifier();
    const waiting = await visitConsent(mock, verifier);
    expect(waiting.status).toBe(200);
    const page = await waiting.text();
    expect(page).toContain('Mock Google sign-in');
    expect(page).toContain(`data-pick="${ANA}"`);

    const picked = redirectOf(await visitConsent(mock, verifier, { mock_pick: ANA }));
    expect((await exchangeCode(mock, picked.searchParams.get('code') ?? '', verifier)).status).toBe(200);
  });

  test('scopes the user unticks are missing from the grant', async ({ mock }) => {
    mock.addAccount(ANA);
    const verifier = newVerifier();
    mock.queueLogin(ANA, { grantedScopes: ['openid', 'email', 'https://www.googleapis.com/auth/calendar.calendarlist.readonly'] });
    const code = redirectOf(await visitConsent(mock, verifier)).searchParams.get('code') ?? '';
    const tokens = (await (await exchangeCode(mock, code, verifier)).json()) as TokenBody;
    expect(tokens.scope).not.toContain('calendar.events.readonly');
    expect((await api(mock, '/users/me/calendarList', tokens.access_token)).status).toBe(200);
    expect((await api(mock, eventsPath(ANA), tokens.access_token)).status).toBe(403);
  });

  test('a refresh token is only issued for offline access with consent', async ({ mock }) => {
    mock.addAccount(ANA);
    const grant = async (overrides: Record<string, string>, login = {}): Promise<TokenBody> => {
      const verifier = newVerifier();
      mock.queueLogin(ANA, login);
      const code = redirectOf(await visitConsent(mock, verifier, overrides)).searchParams.get('code') ?? '';
      return (await (await exchangeCode(mock, code, verifier)).json()) as TokenBody;
    };
    expect((await grant({ access_type: 'online' })).refresh_token).toBeUndefined();
    // Google does not repeat the refresh token for an app the user already approved.
    expect((await grant({ prompt: 'select_account' })).refresh_token).toBeUndefined();
    expect((await grant({})).refresh_token).toBeTruthy();
    expect((await grant({}, { omitRefreshToken: true })).refresh_token).toBeUndefined();
  });

  test('refresh returns a new access token and no new refresh token', async ({ mock }) => {
    mock.addAccount(ANA);
    const first = await signIn(mock, ANA);
    mock.setAccessTokenLifetime(120);

    const response = await refresh(mock, first.refresh_token);
    expect(response.status).toBe(200);
    const next = (await response.json()) as TokenBody;
    expect(next.access_token).not.toBe(first.access_token);
    expect(next.expires_in).toBe(120);
    expect(next.refresh_token).toBeUndefined();
    expect((await api(mock, '/users/me/calendarList', next.access_token)).status).toBe(200);

    expect((await refresh(mock, 'not-a-token')).status).toBe(400);
  });

  test('a revoked account cannot refresh: invalid_grant, until it signs in again', async ({ mock }) => {
    mock.addAccount(ANA);
    const tokens = await signIn(mock, ANA);
    mock.revokeAccount(ANA);

    const response = await refresh(mock, tokens.refresh_token);
    expect(response.status).toBe(400);
    expect(((await response.json()) as TokenBody).error).toBe('invalid_grant');
    expect((await api(mock, '/users/me/calendarList', tokens.access_token)).status).toBe(401);

    const again = await signIn(mock, ANA);
    expect((await refresh(mock, again.refresh_token)).status).toBe(200);
  });

  test('POST /revoke ends the grant behind a refresh token', async ({ mock }) => {
    mock.addAccount(ANA);
    const tokens = await signIn(mock, ANA);
    expect((await postForm(mock.revokeEndpoint, { token: tokens.refresh_token })).status).toBe(200);
    expect((await refresh(mock, tokens.refresh_token)).status).toBe(400);
    expect((await postForm(mock.revokeEndpoint, { token: 'unknown' })).status).toBe(400);
    expect(mock.requests({ path: '/revoke' })[0]?.account).toBe(ANA);
  });
});

test.describe('Calendar API', () => {
  test('an expired or unknown access token gets 401, and a refreshed one works', async ({ mock }) => {
    mock.addAccount(ANA);
    const tokens = await signIn(mock, ANA);
    expect((await api(mock, '/users/me/calendarList', tokens.access_token)).status).toBe(200);

    mock.expireAccessTokens(ANA);
    const expired = await api(mock, '/users/me/calendarList', tokens.access_token);
    expect(expired.status).toBe(401);
    expect(((await expired.json()) as { error: { code: number } }).error.code).toBe(401);
    expect((await api(mock, eventsPath(ANA), tokens.access_token)).status).toBe(401);
    expect((await api(mock, '/users/me/calendarList', 'made-up')).status).toBe(401);
    expect((await fetch(`${mock.calendarApiBase}/users/me/calendarList`)).status).toBe(401);

    const fresh = (await (await refresh(mock, tokens.refresh_token)).json()) as TokenBody;
    expect((await api(mock, '/users/me/calendarList', fresh.access_token)).status).toBe(200);
  });

  test('calendar list returns the calendars of the account and honours fields, role and hidden', async ({ mock }) => {
    mock.addAccount(ANA);
    mock.addCalendar(ANA, { id: 'team@group.calendar.google.com', summary: 'Team', accessRole: 'reader', backgroundColor: '#7986cb' });
    mock.addCalendar(ANA, { id: 'busy@example.com', summary: 'Busy only', accessRole: 'freeBusyReader' });
    mock.addCalendar(ANA, { id: 'hidden@group.calendar.google.com', summary: 'Hidden', hidden: true });
    mock.addAccount('ben@example.com');
    const { access_token: token } = await signIn(mock, ANA);

    const full = (await (await api(mock, '/users/me/calendarList', token)).json()) as ListBody<GCalCalendarListEntry>;
    expect(full.kind).toBe('calendar#calendarList');
    expect(full.items.map((entry) => entry.id)).toEqual([ANA, 'team@group.calendar.google.com', 'busy@example.com']);
    expect(full.items[0]).toMatchObject({ primary: true, accessRole: 'owner', selected: true });

    const fields = 'items(id,accessRole),nextPageToken';
    const partial = await api(mock, `/users/me/calendarList?minAccessRole=reader&fields=${encodeURIComponent(fields)}`, token);
    expect(await partial.json()).toEqual({
      items: [
        { id: ANA, accessRole: 'owner' },
        { id: 'team@group.calendar.google.com', accessRole: 'reader' },
      ],
    });

    const withHidden = (await (await api(mock, '/users/me/calendarList?showHidden=true', token)).json()) as ListBody<GCalCalendarListEntry>;
    expect(withHidden.items).toHaveLength(4);
  });

  test('events are filtered by the time window, sorted, and seen through the signed-in account', async ({ mock }) => {
    mock.addAccount(ANA);
    const over = mock.addEvent(ANA, meeting({ startsIn: -3600, durationMinutes: 30, title: 'Over' }));
    const running = mock.addEvent(ANA, meeting({ startsIn: -300, durationMinutes: 30, title: 'Running', rsvp: 'tentative' }));
    mock.addEvent(ANA, meeting({ startsIn: 25 * 3600, title: 'Tomorrow' }));
    const soon = mock.addEvent(
      ANA,
      meeting({ startsIn: 600, title: 'Soon', meetingUrl: 'https://zoom.us/j/123456789', attachments: [attachment('Agenda')] }),
    );
    mock.addEvent(ANA, meeting({ startsIn: 1200, title: 'Cancelled', status: 'cancelled' }));
    const { access_token: token } = await signIn(mock, ANA);

    const list = async (query: Record<string, string>): Promise<GCalEvent[]> => {
      const response = await api(mock, eventsPath(ANA, query), token);
      expect(response.status).toBe(200);
      return ((await response.json()) as ListBody<GCalEvent>).items;
    };
    const titles = (events: GCalEvent[]): Array<string | undefined> => events.map((event) => event.summary);
    const now = new Date().toISOString();
    const inADay = new Date(Date.now() + 24 * 3600_000).toISOString();

    const window = await list({ timeMin: now, timeMax: inADay });
    expect(titles(window)).toEqual(['Running', 'Soon']);
    expect(window[0]?.attendees?.find((attendee) => attendee.self)).toMatchObject({ email: ANA, responseStatus: 'tentative' });
    expect(window[1]?.conferenceData?.entryPoints?.[0]?.uri).toBe('https://zoom.us/j/123456789');
    expect(window[1]?.hangoutLink).toBeUndefined();
    expect(window[1]?.attachments?.[0]?.title).toBe('Agenda');
    expect(eventKey(soon)).toBe(`${soon.iCalUID}|${Date.parse(soon.start?.dateTime ?? '')}`);

    // Both bounds are exclusive: timeMin against the end, timeMax against the start.
    expect(titles(await list({ timeMin: over.end?.dateTime ?? '', timeMax: now }))).toEqual(['Running']);
    expect(titles(await list({ timeMin: now, timeMax: soon.start?.dateTime ?? '' }))).toEqual(['Running']);
    expect(titles(await list({ timeMin: now, timeMax: new Date(Date.parse(soon.start?.dateTime ?? '') + 1).toISOString() }))).toEqual(['Running', 'Soon']);
    expect(titles(await list({}))).toEqual(['Over', 'Running', 'Soon', 'Tomorrow']);
    expect(titles(await list({ showDeleted: 'true', timeMin: now, timeMax: inADay }))).toContain('Cancelled');

    const partial = await api(mock, eventsPath(ANA, { timeMin: now, timeMax: inADay, fields: 'items(id,start/dateTime,attendees(self))' }), token);
    const [first] = ((await partial.json()) as ListBody<GCalEvent>).items;
    expect(first).toEqual({ id: running.id, start: { dateTime: running.start?.dateTime }, attendees: [{}, { self: true }] });
  });

  test('an unknown calendar is 404, also when it belongs to another account', async ({ mock }) => {
    mock.addAccount(ANA);
    mock.addAccount('ben@example.com');
    mock.addCalendar('ben@example.com', { id: 'ben-private@group.calendar.google.com', summary: 'Private' });
    const { access_token: token } = await signIn(mock, ANA);

    expect((await api(mock, eventsPath('nope@group.calendar.google.com'), token)).status).toBe(404);
    expect((await api(mock, eventsPath('ben-private@group.calendar.google.com'), token)).status).toBe(404);
    expect((await api(mock, eventsPath('primary'), token)).status).toBe(200);
    expect((await api(mock, '/users/me/settings', token)).status).toBe(404);
  });

  test('invalid list requests are refused like Google refuses them', async ({ mock }) => {
    mock.addAccount(ANA);
    const { access_token: token } = await signIn(mock, ANA);
    const path = (query: string): string => `/calendars/${encodeURIComponent(ANA)}/events?${query}`;
    expect((await api(mock, path('orderBy=startTime'), token)).status).toBe(400);
    expect((await api(mock, path('timeMin=yesterday'), token)).status).toBe(400);
    expect((await api(mock, path('fields=items(id'), token)).status).toBe(400);
    expect((await api(mock, path('maxResults=0'), token)).status).toBe(400);
  });

  test('long lists are paged with nextPageToken', async ({ mock }) => {
    mock.addAccount(ANA);
    for (let index = 0; index < 5; index += 1) mock.addEvent(ANA, meeting({ startsIn: 600 + index * 60, title: `Event ${index}` }));
    const { access_token: token } = await signIn(mock, ANA);
    mock.setMaxPageSize(2);

    const titles: Array<string | undefined> = [];
    let pageToken: string | undefined;
    let pages = 0;
    do {
      const query: Record<string, string> = { maxResults: '100', fields: 'items(summary),nextPageToken' };
      if (pageToken) query.pageToken = pageToken;
      const body = (await (await api(mock, eventsPath(ANA, query), token)).json()) as ListBody<GCalEvent>;
      titles.push(...body.items.map((event) => event.summary));
      pageToken = body.nextPageToken;
      pages += 1;
    } while (pageToken);
    expect(pages).toBe(3);
    expect(titles).toEqual(['Event 0', 'Event 1', 'Event 2', 'Event 3', 'Event 4']);
  });
});

test.describe('Controls', () => {
  test('an outage answers 503 or drops the connection, and can be limited to some paths', async ({ mock }) => {
    mock.addAccount(ANA);
    const tokens = await signIn(mock, ANA);

    mock.setOutage('http');
    expect((await api(mock, '/users/me/calendarList', tokens.access_token)).status).toBe(503);
    expect((await refresh(mock, tokens.refresh_token)).status).toBe(503);

    mock.setOutage('network');
    await expect(api(mock, '/users/me/calendarList', tokens.access_token)).rejects.toThrow();

    mock.setOutage('http', /\/events$/);
    expect((await api(mock, '/users/me/calendarList', tokens.access_token)).status).toBe(200);
    expect((await api(mock, eventsPath(ANA), tokens.access_token)).status).toBe(503);

    mock.setOutage('off');
    expect((await api(mock, eventsPath(ANA), tokens.access_token)).status).toBe(200);
    expect(mock.requests({ path: '/calendar/v3/users/me/calendarList' }).map((entry) => entry.status)).toEqual([503, 0, 200]);
  });

  test('a delay holds answers back', async ({ mock }) => {
    mock.addAccount(ANA);
    const { access_token: token } = await signIn(mock, ANA);
    mock.setDelay(300, /calendarList/);
    const started = Date.now();
    expect((await api(mock, '/users/me/calendarList', token)).status).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(280);
  });

  test('requests are logged with query, form and account, and reset clears everything', async ({ mock }) => {
    mock.addAccount(ANA);
    const tokens = await signIn(mock, ANA);
    await api(mock, eventsPath(ANA, { timeMin: new Date().toISOString() }), tokens.access_token);

    const [consent] = mock.requests({ path: '/o/oauth2/v2/auth' });
    expect(consent).toMatchObject({ method: 'GET', status: 302 });
    expect(consent?.query).toMatchObject({ access_type: 'offline', code_challenge_method: 'S256', prompt: 'consent select_account' });
    const [exchange] = mock.requests({ method: 'POST', path: '/token' });
    expect(exchange).toMatchObject({ status: 200, account: ANA });
    expect(exchange?.form.grant_type).toBe('authorization_code');
    const [events] = mock.requests({ path: /\/events$/ });
    expect(events).toMatchObject({ path: `/calendar/v3/calendars/${ANA}/events`, account: ANA, status: 200 });
    expect(events?.query.singleEvents).toBe('true');

    mock.reset();
    expect(mock.requests()).toEqual([]);
    expect((await api(mock, '/users/me/calendarList', tokens.access_token)).status).toBe(401);
    expect(() => mock.queueLogin(ANA)).toThrow(/No mock account/);
  });

  test('every answer allows cross-origin callers, and OPTIONS is answered', async ({ mock }) => {
    const preflight = await fetch(`${mock.calendarApiBase}/users/me/calendarList`, { method: 'OPTIONS' });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
    expect(preflight.headers.get('access-control-allow-headers')).toContain('authorization');

    const unauthorised = await fetch(`${mock.calendarApiBase}/users/me/calendarList`);
    expect(unauthorised.headers.get('access-control-allow-origin')).toBe('*');
  });
});
