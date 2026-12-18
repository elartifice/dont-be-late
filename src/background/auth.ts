import { CONFIG } from '../shared/config';
import { OAUTH_REDIRECT_PATH, SCOPES, TOKEN_SKEW_MS } from '../shared/constants';
import { load, save } from '../shared/storage';
import type { Account, TokenRecord } from '../shared/types';
import { AuthError, REQUEST_TIMEOUT_MS, TransientError, describe, networkError } from './errors';
import { withLock } from './lock';
import * as log from './log';

const CANCELLED = 'Sign-in was cancelled.';
const NOT_CONFIGURED =
  'The Google OAuth client is not set up yet. Follow the setup steps on the options page, ' +
  'then rebuild and reload the extension.';
const NOT_GRANTED = 'Calendar access was not granted. Tick both calendar permissions and try again.';
const NOT_CONNECTED = 'This account is not connected.';
const NEEDS_RECONNECT =
  'Google no longer accepts the saved sign-in for this account. Reconnect it to keep opening its meetings.';

const CALENDAR_SCOPES = SCOPES.filter((scope) => scope.includes('/auth/calendar'));
const REVOKE_TIMEOUT_MS = 8_000;
const KEEP_ALIVE_INTERVAL_MS = 20_000;
/** Google's default lifetime, used only if a token response omits expires_in. */
const DEFAULT_TOKEN_LIFETIME_S = 3600;

/** Fields of a token endpoint answer, success or error. Nothing here may be logged except `error`. */
interface TokenBody {
  access_token?: string;
  expires_in?: number | string;
  refresh_token?: string;
  scope?: string;
  id_token?: string;
  error?: string;
  error_description?: string;
}

interface TokenReply {
  status: number;
  body: TokenBody;
}

interface Identity {
  sub: string;
  email: string;
}

export function redirectUri(): string {
  return chrome.identity.getRedirectURL(OAUTH_REDIRECT_PATH);
}

// ---------------------------------------------------------------------------
// Small crypto helpers
// ---------------------------------------------------------------------------

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function randomToken(byteLength: number): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

async function challengeFor(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

/**
 * Reads who signed in from the id_token. The signature is not checked: the
 * token came straight from Google's token endpoint over TLS, not from the user.
 */
function readIdentity(idToken: string | undefined): Identity {
  try {
    const payload = idToken?.split('.')[1] ?? '';
    const bytes = Uint8Array.from(atob(payload.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));
    const claims = JSON.parse(new TextDecoder().decode(bytes)) as { sub?: unknown; email?: unknown };
    if (typeof claims.sub === 'string' && claims.sub && typeof claims.email === 'string' && claims.email) {
      return { sub: claims.sub, email: claims.email };
    }
  } catch {
    // Reported below with the same message as a token without the claims.
  }
  throw new Error('Google did not say which account signed in. Please try again.');
}

// ---------------------------------------------------------------------------
// Token endpoint
// ---------------------------------------------------------------------------

async function postToken(form: Record<string, string>): Promise<TokenReply> {
  const body = new URLSearchParams({ ...form, client_id: CONFIG.clientId });
  if (CONFIG.clientSecret) body.set('client_secret', CONFIG.clientSecret);

  let response: Response;
  try {
    response = await fetch(CONFIG.tokenEndpoint, {
      method: 'POST',
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw networkError(err);
  }
  if (response.status >= 500 || response.status === 429) {
    throw new TransientError(`Google's sign-in service is having trouble (HTTP ${response.status}).`);
  }
  let parsed: TokenBody = {};
  try {
    parsed = (await response.json()) as TokenBody;
  } catch {
    // A non-JSON answer is judged by its status alone.
  }
  return { status: response.status, body: parsed };
}

function refusal(reply: TokenReply): string {
  return reply.body.error_description ?? reply.body.error ?? `HTTP ${reply.status}`;
}

function expiryOf(body: TokenBody, now: number): number {
  const seconds = Number(body.expires_in);
  return now + (Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_TOKEN_LIFETIME_S) * 1000;
}

function hasCalendarScopes(scope: string | undefined): boolean {
  const granted = new Set((scope ?? '').split(/\s+/));
  return CALENDAR_SCOPES.every((wanted) => granted.has(wanted));
}

// ---------------------------------------------------------------------------
// Interactive sign-in
// ---------------------------------------------------------------------------

function flowError(err: unknown): Error {
  const message = describe(err);
  if (/did not approve|cancel|closed|denied/i.test(message)) return new Error(CANCELLED);
  if (/could not be loaded/i.test(message)) {
    return new Error('The Google sign-in page could not be loaded. Check your internet connection.');
  }
  return new Error(`Sign-in failed: ${message}`);
}

/** Shows Google's consent screen and returns the authorization code. */
async function authorize(challenge: string, loginHint: string | undefined): Promise<string> {
  const state = randomToken(16);
  const query = new URLSearchParams({
    client_id: CONFIG.clientId,
    redirect_uri: redirectUri(),
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    // "consent" is what makes Google hand out a refresh token every time.
    prompt: loginHint ? 'consent' : 'consent select_account',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  });
  if (loginHint) query.set('login_hint', loginHint);

  let redirect: string | undefined;
  try {
    redirect = await chrome.identity.launchWebAuthFlow({ url: `${CONFIG.authEndpoint}?${query}`, interactive: true });
  } catch (err) {
    throw flowError(err);
  }
  if (!redirect) throw new Error(CANCELLED);

  const answer = new URL(redirect).searchParams;
  const error = answer.get('error');
  if (error) throw new Error(error === 'access_denied' ? CANCELLED : `Google sign-in failed (${error}).`);
  if (answer.get('state') !== state) throw new Error('The sign-in answer did not match the request. Please try again.');
  const code = answer.get('code');
  if (!code) throw new Error('Google did not return a sign-in code. Please try again.');
  return code;
}

async function exchangeCode(code: string, verifier: string): Promise<TokenBody> {
  const reply = await postToken({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(),
    code_verifier: verifier,
  });
  if (reply.status !== 200 || !reply.body.access_token) {
    throw new Error(`Google refused the sign-in (${refusal(reply)}).`);
  }
  if (!hasCalendarScopes(reply.body.scope)) throw new Error(NOT_GRANTED);
  return reply.body;
}

/** Saves a fresh grant: a known account gets new tokens, an unknown one is added. */
function storeGrant(identity: Identity, grant: TokenBody): Promise<Account> {
  return withLock(async () => {
    const { accounts, tokens } = await load('accounts', 'tokens');
    const now = Date.now();
    const existing = accounts.find((account) => account.id === identity.sub);
    const refreshToken = grant.refresh_token ?? (existing ? tokens[identity.sub]?.refreshToken : undefined);
    if (!grant.access_token || !refreshToken) {
      throw new Error(
        'Google did not grant long-term access. ' +
          'Remove "Don\'t Be Late" at myaccount.google.com/connections and try again.',
      );
    }
    const record: TokenRecord = {
      accessToken: grant.access_token,
      expiresAt: expiryOf(grant, now),
      refreshToken,
      scope: grant.scope ?? '',
    };
    const account: Account = existing
      ? { ...existing, email: identity.email, status: 'ok' }
      : { id: identity.sub, email: identity.email, addedAt: now, status: 'ok', calendars: [] };
    delete account.lastError;

    await save({
      accounts: existing ? accounts.map((item) => (item.id === account.id ? account : item)) : [...accounts, account],
      tokens: { ...tokens, [account.id]: record },
    });
    return account;
  });
}

/**
 * The sign-in window can stay open for minutes, far longer than Chrome lets an
 * idle worker live. A cheap extension API call now and then counts as activity
 * and keeps the worker (and the PKCE verifier in its memory) alive meanwhile.
 */
function keepWorkerAlive(): () => void {
  const timer = setInterval(() => void chrome.runtime.getPlatformInfo(), KEEP_ALIVE_INTERVAL_MS);
  return () => clearInterval(timer);
}

let signInOpen = false;

async function signIn(expected?: Account): Promise<Account> {
  if (!CONFIG.clientId) throw new Error(NOT_CONFIGURED);
  if (signInOpen) throw new Error('A Google sign-in window is already open.');
  signInOpen = true;
  const release = keepWorkerAlive();
  try {
    const verifier = randomToken(32);
    const code = await authorize(await challengeFor(verifier), expected?.email);
    const grant = await exchangeCode(code, verifier);
    const identity = readIdentity(grant.id_token);
    // login_hint is only a hint: Google still lets the user pick another account.
    if (expected && identity.sub !== expected.id) {
      throw new Error(`You signed in as ${identity.email}. Choose ${expected.email} to reconnect it.`);
    }
    const account = await storeGrant(identity, grant);
    log.info(expected ? 'Account reconnected' : 'Account connected', account.email);
    return account;
  } finally {
    release();
    signInOpen = false;
  }
}

export function addAccount(): Promise<Account> {
  return signIn();
}

export async function reconnectAccount(accountId: string): Promise<Account> {
  const { accounts } = await load('accounts');
  const account = accounts.find((item) => item.id === accountId);
  if (!account) throw new Error('That account is no longer connected.');
  return signIn(account);
}

// ---------------------------------------------------------------------------
// Access tokens
// ---------------------------------------------------------------------------

/** Flags the account, unless it was signed in again while the refresh was under way. */
function markNeedsReconnect(accountId: string, rejectedRefreshToken: string): Promise<void> {
  return withLock(async () => {
    const { accounts, tokens } = await load('accounts', 'tokens');
    if (tokens[accountId]?.refreshToken !== rejectedRefreshToken) return;
    const account = accounts.find((item) => item.id === accountId);
    if (!account) return;
    account.status = 'needs_reconnect';
    account.lastError = NEEDS_RECONNECT;
    await save({ accounts });
    log.warn('Account needs reconnecting', account.email);
  });
}

/**
 * Saves a renewed access token. Reads the tokens again under the lock so that
 * two accounts refreshing at once do not overwrite each other, and so that an
 * account removed or reconnected during the request is left as it is now.
 */
function storeRefreshed(accountId: string, usedRefreshToken: string, body: TokenBody): Promise<string> {
  return withLock(async () => {
    const { tokens } = await load('tokens');
    const current = tokens[accountId];
    if (!current) throw new AuthError(NOT_CONNECTED);
    if (current.refreshToken !== usedRefreshToken) return current.accessToken;
    if (!body.access_token) throw new TransientError('Google did not return a new access token.');
    const record: TokenRecord = {
      accessToken: body.access_token,
      expiresAt: expiryOf(body, Date.now()),
      refreshToken: body.refresh_token ?? current.refreshToken,
      scope: body.scope ?? current.scope,
    };
    await save({ tokens: { ...tokens, [accountId]: record } });
    return record.accessToken;
  });
}

async function refresh(accountId: string): Promise<string> {
  const { tokens } = await load('tokens');
  const record = tokens[accountId];
  if (!record) throw new AuthError(NOT_CONNECTED);

  const reply = await postToken({ grant_type: 'refresh_token', refresh_token: record.refreshToken });
  if (reply.body.error === 'invalid_grant') {
    await markNeedsReconnect(accountId, record.refreshToken);
    throw new AuthError(NEEDS_RECONNECT);
  }
  if (reply.status !== 200 || !reply.body.access_token) {
    // Anything else (a misconfigured client, an odd answer) is not cured by signing in again.
    throw new TransientError(`Google refused to renew the sign-in (${refusal(reply)}).`);
  }
  return storeRefreshed(accountId, record.refreshToken, reply.body);
}

/** In-flight refreshes by account id, so parallel requests share one round trip. */
const refreshes = new Map<string, Promise<string>>();

function refreshOnce(accountId: string): Promise<string> {
  let pending = refreshes.get(accountId);
  if (!pending) {
    pending = refresh(accountId).finally(() => refreshes.delete(accountId));
    refreshes.set(accountId, pending);
  }
  return pending;
}

/**
 * Returns a usable access token, refreshing it when it is about to expire.
 * Throws AuthError when the account must be reconnected and TransientError
 * when Google cannot be reached (the account's status is then left alone).
 */
export async function getAccessToken(accountId: string): Promise<string> {
  const { tokens } = await load('tokens');
  const record = tokens[accountId];
  if (!record) throw new AuthError(NOT_CONNECTED);
  if (record.expiresAt - Date.now() > TOKEN_SKEW_MS) return record.accessToken;
  return refreshOnce(accountId);
}

/**
 * For after a 401: returns a token other than the one the API just rejected.
 * If a parallel request already replaced it, that newer token is reused
 * instead of asking Google again.
 */
export async function renewAccessToken(accountId: string, rejectedToken: string): Promise<string> {
  if (!refreshes.has(accountId)) {
    const { tokens } = await load('tokens');
    const current = tokens[accountId];
    if (current && current.accessToken !== rejectedToken) return current.accessToken;
  }
  return refreshOnce(accountId);
}

// ---------------------------------------------------------------------------
// Removing an account
// ---------------------------------------------------------------------------

async function revoke(refreshToken: string): Promise<void> {
  try {
    const response = await fetch(CONFIG.revokeEndpoint, {
      method: 'POST',
      body: new URLSearchParams({ token: refreshToken }),
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    });
    if (!response.ok) log.warn('Google did not confirm that access was revoked', `HTTP ${response.status}`);
  } catch (err) {
    log.warn('Could not ask Google to revoke access', describe(networkError(err)));
  }
}

/** Revokes the grant at Google (best effort), then forgets the account and everything fetched for it. */
export async function removeAccount(accountId: string): Promise<void> {
  const refreshToken = (await load('tokens')).tokens[accountId]?.refreshToken;
  if (refreshToken) await revoke(refreshToken);

  await withLock(async () => {
    const { accounts, tokens, buckets } = await load('accounts', 'tokens', 'buckets');
    const removed = accounts.find((account) => account.id === accountId);
    delete tokens[accountId];
    for (const [key, bucket] of Object.entries(buckets)) {
      if (bucket.accountId === accountId) delete buckets[key];
    }
    await save({ accounts: accounts.filter((account) => account.id !== accountId), tokens, buckets });
    if (removed) log.info('Account removed', removed.email);
  });
}
