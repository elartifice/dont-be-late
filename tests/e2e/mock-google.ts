/**
 * A stand-in for the parts of Google the extension talks to: the OAuth consent
 * redirect, the token and revoke endpoints, and the two Calendar API methods.
 *
 * It runs inside the Playwright process, so a test changes what "Google" knows
 * by calling plain methods on the MockGoogle instance. Where the real service
 * has behaviour that an extension bug could hide behind (exact redirect URI
 * match, refresh tokens only for offline access, partial responses through
 * `fields`, scope checks), the mock reproduces it rather than being lenient.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type {
  AccessRole,
  GCalAttachment,
  GCalAttendee,
  GCalCalendarListEntry,
  GCalEvent,
} from '../../src/shared/types';

// These mirror the test configuration in scripts/build.mjs and the fixed
// extension id that static/manifest.json's key produces.
export const DEFAULT_MOCK_PORT = 47813;
export const TEST_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
export const TEST_CLIENT_SECRET = 'test-client-secret';
export const EXTENSION_ID = 'dfdonnkkdccekgocenoemblbgfopfamm';
export const EXTENSION_REDIRECT_URI = `https://${EXTENSION_ID}.chromiumapp.org/oauth2`;

const SCOPE_BASE = 'https://www.googleapis.com/auth/';
const CALENDAR_LIST_SCOPES = ['calendar', 'calendar.readonly', 'calendar.calendarlist', 'calendar.calendarlist.readonly'];
const EVENTS_SCOPES = ['calendar', 'calendar.readonly', 'calendar.events', 'calendar.events.readonly'];
const ROLE_RANK: Record<AccessRole, number> = { freeBusyReader: 0, reader: 1, writer: 2, owner: 3 };

/** Google's own default lifetime for an access token. */
const DEFAULT_TOKEN_LIFETIME_S = 3599;
const CALENDAR_LIST_PAGE = 100;
const EVENTS_PAGE = 250;
const MAX_BODY_BYTES = 64 * 1024;

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Cache-Control': 'no-store',
};

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface MockGoogleOptions {
  /** 0 picks a free port. Default: DBL_MOCK_PORT or 47813, like the test build. */
  port?: number;
  clientId?: string;
  /** An empty string means the client has no secret and none may be sent. */
  clientSecret?: string;
  /** Redirect URIs registered for the client; matched exactly, as Google does. */
  redirectUris?: readonly string[];
}

export interface MockAccountInfo {
  email: string;
  /** The stable "sub" claim; the extension uses it as the account id. */
  sub: string;
  primaryCalendarId: string;
}

export interface AccountOptions {
  sub?: string;
  /** Overrides for the primary calendar's list entry. */
  primaryCalendar?: GCalCalendarListEntry;
}

export interface CalendarSpec extends GCalCalendarListEntry {
  id: string;
}

export interface LoginOptions {
  /** Scopes the user leaves ticked on the consent screen. Default: all that were requested. */
  grantedScopes?: readonly string[];
  /** Makes the token response carry no refresh token. */
  omitRefreshToken?: boolean;
  /**
   * Sends the browser back with a `state` that is not the one the client sent,
   * the mark of an answer that belongs to somebody else's sign-in. Google never
   * does this; a client has to notice when anyone does.
   */
  foreignState?: boolean;
}

/**
 * - `http`: the endpoint answers 503, as during a Google incident.
 * - `network`: the connection is dropped, as when the laptop is offline.
 */
export type OutageMode = 'off' | 'http' | 'network';

export interface LoggedRequest {
  at: number;
  method: string;
  /** Decoded path, for example `/calendar/v3/calendars/ana@example.com/events`. */
  path: string;
  query: Record<string, string>;
  /** Form-encoded body fields (token and revoke requests). */
  form: Record<string, string>;
  /** Email of the account the request was made for, once the mock could tell. */
  account?: string;
  /** HTTP status sent, or 0 when the connection was dropped. */
  status: number;
}

export interface RequestFilter {
  method?: string;
  path?: string | RegExp;
}

/** How the signed-in user relates to a generated event. */
export type Rsvp = NonNullable<GCalAttendee['responseStatus']> | 'organizer' | 'none';

export interface MeetingSpec {
  /** Seconds from now until the start. Negative for a meeting already under way. */
  startsIn: number;
  durationMinutes?: number;
  title?: string;
  id?: string;
  /** Give two events the same iCalUID to model one meeting seen from two accounts. */
  iCalUID?: string;
  /** Video link. Omit for a generated Meet link, pass null for an event without one. */
  meetingUrl?: string | null;
  location?: string;
  description?: string;
  attachments?: GCalAttachment[];
  /** Default: accepted. */
  rsvp?: Rsvp;
  status?: GCalEvent['status'];
  eventType?: string;
}

// ---------------------------------------------------------------------------
// Event builders
// ---------------------------------------------------------------------------

function randomId(bytes: number): string {
  return randomBytes(bytes).toString('base64url');
}

function randomLetters(length: number): string {
  return Array.from(randomBytes(length), (byte) => String.fromCharCode(97 + (byte % 26))).join('');
}

function people(rsvp: Rsvp): Pick<GCalEvent, 'organizer' | 'creator' | 'attendees'> {
  if (rsvp === 'organizer') return { organizer: { self: true }, creator: { self: true } };
  const host = { email: 'host@example.org' };
  const attendees: GCalAttendee[] = [{ ...host, organizer: true, responseStatus: 'accepted' }];
  if (rsvp !== 'none') attendees.push({ self: true, responseStatus: rsvp });
  return { organizer: host, creator: host, attendees };
}

function conference(url: string): Pick<GCalEvent, 'hangoutLink' | 'conferenceData'> {
  const entryPoint = { entryPointType: 'video', uri: url, label: url.replace(/^https?:\/\//, '') };
  const data: Pick<GCalEvent, 'hangoutLink' | 'conferenceData'> = { conferenceData: { entryPoints: [entryPoint] } };
  // Only Meet conferences also carry the legacy hangoutLink.
  if (new URL(url).hostname === 'meet.google.com') data.hangoutLink = url;
  return data;
}

/** Builds a timed event the way the Calendar API returns it. */
export function meeting(spec: MeetingSpec): GCalEvent {
  const startMs = Date.now() + spec.startsIn * 1000;
  const endMs = startMs + (spec.durationMinutes ?? 30) * 60_000;
  const id = spec.id ?? randomLetters(26);
  const url =
    spec.meetingUrl === undefined
      ? `https://meet.google.com/${randomLetters(3)}-${randomLetters(4)}-${randomLetters(3)}`
      : spec.meetingUrl;
  const event: GCalEvent = {
    id,
    iCalUID: spec.iCalUID ?? `${id}@google.com`,
    status: spec.status ?? 'confirmed',
    summary: spec.title ?? 'Meeting',
    htmlLink: `https://www.google.com/calendar/event?eid=${Buffer.from(id).toString('base64url')}`,
    eventType: spec.eventType ?? 'default',
    start: { dateTime: new Date(startMs).toISOString(), timeZone: 'UTC' },
    end: { dateTime: new Date(endMs).toISOString(), timeZone: 'UTC' },
    ...people(spec.rsvp ?? 'accepted'),
    ...(url ? conference(url) : {}),
  };
  if (spec.location !== undefined) event.location = spec.location;
  if (spec.description !== undefined) event.description = spec.description;
  if (spec.attachments) event.attachments = spec.attachments;
  return event;
}

/** The same meeting as it sits on another guest's calendar: same id, iCalUID and times, their own answer. */
export function copyFor(event: GCalEvent, rsvp: Rsvp): GCalEvent {
  const copy = structuredClone(event);
  delete copy.organizer;
  delete copy.creator;
  delete copy.attendees;
  return { ...copy, ...people(rsvp) };
}

const DOC_KINDS = {
  document: { path: 'document', mimeType: 'application/vnd.google-apps.document' },
  spreadsheet: { path: 'spreadsheets', mimeType: 'application/vnd.google-apps.spreadsheet' },
  presentation: { path: 'presentation', mimeType: 'application/vnd.google-apps.presentation' },
} as const;

/** A Google Docs file attached to an event, shaped like Calendar's attachment entries. */
export function attachment(title: string, kind: keyof typeof DOC_KINDS = 'document'): GCalAttachment & { fileUrl: string } {
  const fileId = randomId(33);
  const { path, mimeType } = DOC_KINDS[kind];
  return {
    fileUrl: `https://docs.google.com/${path}/d/${fileId}/edit?usp=drive_web`,
    title,
    mimeType,
    iconLink: `https://drive-thirdparty.googleusercontent.com/16/type/${mimeType}`,
    fileId,
  };
}

/** The key the extension gives an occurrence: `${iCalUID}|${startMs}`. */
export function eventKey(event: GCalEvent): string {
  return `${event.iCalUID || event.id}|${startOf(event)}`;
}

function parseTime(value: GCalEvent['start']): number {
  return Date.parse(value?.dateTime ?? value?.date ?? '');
}

function startOf(event: GCalEvent): number {
  return parseTime(event.start);
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

interface Reply {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** Thrown by handlers to answer with an error without threading it through every return. */
class HttpError extends Error {
  readonly reply: Reply;

  constructor(reply: Reply) {
    super(`HTTP ${reply.status}`);
    this.reply = reply;
  }
}

interface Exchange {
  method: string;
  /** Decoded path segments. */
  segments: string[];
  query: URLSearchParams;
  form: Record<string, string>;
  authorization: string;
  entry: LoggedRequest;
}

function json(status: number, value: unknown, headers: Record<string, string> = {}): Reply {
  return { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers }, body: JSON.stringify(value) };
}

function html(status: number, title: string, bodyHtml: string): Reply {
  const page = `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title><h1>${escapeHtml(title)}</h1>${bodyHtml}`;
  return { status, headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: page };
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** Error body of Google's OAuth endpoints. */
function oauthError(status: number, error: string, description: string): HttpError {
  return new HttpError(json(status, { error, error_description: description }));
}

/** Error body of Google's REST APIs. */
function apiError(status: number, message: string, reason: string, headers: Record<string, string> = {}): HttpError {
  const body = { error: { code: status, message, errors: [{ message, domain: 'global', reason }] } };
  return new HttpError(json(status, body, headers));
}

/** The page Google shows instead of redirecting when the request itself is wrong. */
function authErrorPage(status: number, error: string, detail: string): Reply {
  return html(status, `Error ${status}: ${error}`, `<p>${escapeHtml(detail)}</p>`);
}

async function readForm(req: IncomingMessage): Promise<Record<string, string>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) break;
    chunks.push(buffer);
  }
  const type = req.headers['content-type'] ?? '';
  if (!type.startsWith('application/x-www-form-urlencoded')) return {};
  return Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
}

function decodeSegments(pathname: string): string[] {
  return pathname
    .split('/')
    .filter(Boolean)
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Partial responses (`fields`)
// ---------------------------------------------------------------------------

/** A parsed `fields` selector; null selects the whole value. */
type FieldMask = Map<string, FieldMask | null>;

function mergeField(mask: FieldMask, name: string, sub: FieldMask | null): void {
  const existing = mask.get(name);
  if (existing === null) return;
  if (existing === undefined || sub === null) {
    mask.set(name, sub);
    return;
  }
  for (const [child, childMask] of sub) mergeField(existing, child, childMask);
}

/** Parses Google's selector syntax: `a,b(c,d(e)),f/g`. */
function parseFieldMask(text: string): FieldMask {
  const invalid = (): HttpError => apiError(400, `Invalid field selection ${text}`, 'invalidParameter');
  let pos = 0;

  const selector = (): [string, FieldMask | null] => {
    const start = pos;
    while (pos < text.length && !',()/'.includes(text.charAt(pos))) pos += 1;
    const name = text.slice(start, pos).trim();
    if (!name) throw invalid();
    if (text.charAt(pos) === '/') {
      pos += 1;
      return [name, new Map([selector()])];
    }
    if (text.charAt(pos) !== '(') return [name, null];
    pos += 1;
    const sub = list();
    if (text.charAt(pos) !== ')') throw invalid();
    pos += 1;
    return [name, sub];
  };

  const list = (): FieldMask => {
    const mask: FieldMask = new Map();
    for (;;) {
      const [name, sub] = selector();
      mergeField(mask, name, sub);
      if (text.charAt(pos) !== ',') return mask;
      pos += 1;
    }
  };

  const mask = list();
  if (pos !== text.length) throw invalid();
  return mask;
}

function project(value: unknown, mask: FieldMask | null): unknown {
  if (mask === null || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => project(item, mask));
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [name, sub] of mask) {
    const names = name === '*' ? Object.keys(source) : [name];
    for (const key of names) {
      if (source[key] !== undefined) out[key] = project(source[key], sub);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

interface MockCalendar {
  entry: CalendarSpec;
  events: GCalEvent[];
}

interface MockAccount {
  email: string;
  sub: string;
  primaryCalendarId: string;
  calendars: Map<string, MockCalendar>;
  /** Google only repeats a refresh token after the first consent when asked with prompt=consent. */
  consentedBefore: boolean;
}

/** One consent given by a user: what a refresh token stands for. */
interface Grant {
  email: string;
  scope: string;
  revoked: boolean;
}

interface AuthCode {
  email: string;
  scope: string;
  challenge: string;
  redirectUri: string;
  withRefreshToken: boolean;
  used: boolean;
}

interface AccessToken {
  grant: Grant;
  expiresAt: number;
}

type QueuedSignIn = ({ kind: 'login'; email: string } & LoginOptions) | { kind: 'denial'; error: string };

interface Fault {
  mode: OutageMode;
  delayMs: number;
  /** Limits the outage or delay to matching paths. */
  outageOnly?: RegExp;
  delayOnly?: RegExp;
}

function noFault(): Fault {
  return { mode: 'off', delayMs: 0 };
}

/** A 21-digit id derived from the email, so the same address always gets the same `sub`. */
function stableSub(email: string): string {
  const digest = createHash('sha256').update(email).digest();
  return Array.from(digest.subarray(0, 21), (byte) => String(byte % 10)).join('');
}

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function hasScope(granted: string, accepted: readonly string[]): boolean {
  const scopes = new Set(granted.split(/\s+/));
  return accepted.some((name) => scopes.has(`${SCOPE_BASE}${name}`));
}

/**
 * Same three-part shape as a Google id_token. The signature is a placeholder:
 * the extension reads the payload it received straight from the token endpoint.
 */
function idToken(account: MockAccount, scope: string, clientId: string, origin: string): string {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    iss: origin,
    azp: clientId,
    aud: clientId,
    sub: account.sub,
    iat: nowSeconds,
    exp: nowSeconds + DEFAULT_TOKEN_LIFETIME_S,
  };
  if (scope.split(/\s+/).includes('email')) {
    payload.email = account.email;
    payload.email_verified = true;
  }
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  return [encode({ alg: 'RS256', kid: 'mock', typ: 'JWT' }), encode(payload), randomId(32)].join('.');
}

// ---------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------

export class MockGoogle {
  readonly port: number;
  readonly origin: string;
  readonly authEndpoint: string;
  readonly tokenEndpoint: string;
  readonly revokeEndpoint: string;
  readonly calendarApiBase: string;

  private readonly server: Server;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly redirectUris: ReadonlySet<string>;

  private accounts = new Map<string, MockAccount>();
  private codes = new Map<string, AuthCode>();
  private refreshTokens = new Map<string, Grant>();
  private accessTokens = new Map<string, AccessToken>();
  private signIns: QueuedSignIn[] = [];
  private log: LoggedRequest[] = [];
  private fault = noFault();
  private tokenLifetimeS = DEFAULT_TOKEN_LIFETIME_S;
  private maxPageSize = Number.POSITIVE_INFINITY;

  /** Use startMockGoogle(): the instance is only useful once it is listening. */
  constructor(server: Server, port: number, options: MockGoogleOptions) {
    this.server = server;
    this.port = port;
    this.origin = `http://127.0.0.1:${port}`;
    this.authEndpoint = `${this.origin}/o/oauth2/v2/auth`;
    this.tokenEndpoint = `${this.origin}/token`;
    this.revokeEndpoint = `${this.origin}/revoke`;
    this.calendarApiBase = `${this.origin}/calendar/v3`;
    this.clientId = options.clientId ?? TEST_CLIENT_ID;
    this.clientSecret = options.clientSecret ?? TEST_CLIENT_SECRET;
    this.redirectUris = new Set(options.redirectUris ?? [EXTENSION_REDIRECT_URI]);
    server.on('request', (req: IncomingMessage, res: ServerResponse) => {
      this.handle(req, res).catch((error: unknown) => {
        // A bug in the mock must be loud in the test output, not a hung request.
        console.error('[mock-google] handler failed', error);
        if (!res.headersSent) res.writeHead(500, CORS_HEADERS);
        res.end();
      });
    });
  }

  /** Stops listening and drops open keep-alive connections so nothing outlives the test run. */
  async stop(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
  }

  /** Back to an empty Google: no accounts, tokens, queued sign-ins, faults or log. */
  reset(): void {
    this.accounts = new Map();
    this.codes = new Map();
    this.refreshTokens = new Map();
    this.accessTokens = new Map();
    this.signIns = [];
    this.log = [];
    this.fault = noFault();
    this.tokenLifetimeS = DEFAULT_TOKEN_LIFETIME_S;
    this.maxPageSize = Number.POSITIVE_INFINITY;
  }

  // ----- Accounts, calendars, events ---------------------------------------

  /** Creates a Google account with its primary calendar (whose id is the email, as at Google). */
  addAccount(email: string, options: AccountOptions = {}): MockAccountInfo {
    if (this.accounts.has(email)) throw new Error(`Mock account ${email} already exists`);
    const account: MockAccount = {
      email,
      sub: options.sub ?? stableSub(email),
      primaryCalendarId: email,
      calendars: new Map(),
      consentedBefore: false,
    };
    this.accounts.set(email, account);
    this.addCalendar(email, {
      id: email,
      summary: email,
      primary: true,
      accessRole: 'owner',
      selected: true,
      backgroundColor: '#9fe1e7',
      ...options.primaryCalendar,
    });
    return { email, sub: account.sub, primaryCalendarId: account.primaryCalendarId };
  }

  /** Adds a calendar to an account's list, or replaces the entry of an existing one. */
  addCalendar(email: string, spec: CalendarSpec): void {
    const account = this.requireAccount(email);
    const existing = account.calendars.get(spec.id);
    const entry: CalendarSpec = { accessRole: 'owner', selected: true, ...spec };
    account.calendars.set(spec.id, { entry, events: existing?.events ?? [] });
  }

  removeCalendar(email: string, calendarId: string): void {
    this.requireAccount(email).calendars.delete(calendarId);
  }

  /** Adds an event to a calendar (the primary one by default) and returns it as stored. */
  addEvent(email: string, event: GCalEvent, calendarId?: string): GCalEvent {
    const account = this.requireAccount(email);
    if (!event.id) throw new Error('A mock event needs an id');
    if (!Number.isFinite(parseTime(event.start)) || !Number.isFinite(parseTime(event.end))) {
      throw new Error(`Mock event ${event.id} needs a valid start and end`);
    }
    const stored = this.asSeenBy(account, event);
    const calendar = this.requireCalendar(account, calendarId ?? account.primaryCalendarId);
    calendar.events = [...calendar.events.filter((other) => other.id !== stored.id), stored];
    return stored;
  }

  /** Changes fields of a stored event, for example `{ status: 'cancelled' }` or a new RSVP. */
  updateEvent(email: string, eventId: string, patch: Partial<GCalEvent>, calendarId?: string): GCalEvent {
    const account = this.requireAccount(email);
    const calendar = this.requireCalendar(account, calendarId ?? account.primaryCalendarId);
    const current = calendar.events.find((event) => event.id === eventId);
    if (!current) throw new Error(`No mock event ${eventId} in ${calendar.entry.id}`);
    return this.addEvent(email, { ...current, ...patch }, calendar.entry.id);
  }

  removeEvent(email: string, eventId: string, calendarId?: string): void {
    const account = this.requireAccount(email);
    const calendar = this.requireCalendar(account, calendarId ?? account.primaryCalendarId);
    calendar.events = calendar.events.filter((event) => event.id !== eventId);
  }

  // ----- Sign-in -----------------------------------------------------------

  /** The next visit to the consent page signs this account in and redirects at once. */
  queueLogin(email: string, options: LoginOptions = {}): void {
    this.requireAccount(email);
    this.signIns.push({ kind: 'login', email, ...options });
  }

  /** The next visit to the consent page is refused by the user. */
  queueDenial(error = 'access_denied'): void {
    this.signIns.push({ kind: 'denial', error });
  }

  // ----- Faults ------------------------------------------------------------

  /** Makes every access token issued so far (for one account, or all) stop working. */
  expireAccessTokens(email?: string): void {
    for (const token of this.accessTokens.values()) {
      if (email === undefined || token.grant.email === email) token.expiresAt = 0;
    }
  }

  /**
   * The user removed the app's access at Google: refreshing now fails with
   * invalid_grant and existing access tokens stop working. A new sign-in
   * creates a fresh grant, so the account can be reconnected.
   */
  revokeAccount(email: string): void {
    this.requireAccount(email);
    const grants = new Set([...this.refreshTokens.values(), ...[...this.accessTokens.values()].map((token) => token.grant)]);
    for (const grant of grants) {
      if (grant.email === email) grant.revoked = true;
    }
  }

  /** Simulates Google being down or unreachable, optionally only for paths matching `only`. */
  setOutage(mode: OutageMode, only?: RegExp): void {
    this.fault.mode = mode;
    this.fault.outageOnly = only;
  }

  /** Delays answers, to hold a sync open while a test does something else. */
  setDelay(ms: number, only?: RegExp): void {
    this.fault.delayMs = ms;
    this.fault.delayOnly = only;
  }

  /** Lifetime (`expires_in`) of access tokens issued from now on. */
  setAccessTokenLifetime(seconds: number): void {
    this.tokenLifetimeS = seconds;
  }

  /** Caps list pages so a test can make the client follow nextPageToken with few items. */
  setMaxPageSize(size: number): void {
    this.maxPageSize = size;
  }

  // ----- Observation -------------------------------------------------------

  /** Requests received so far, oldest first. */
  requests(filter: RequestFilter = {}): LoggedRequest[] {
    const { method, path } = filter;
    return this.log.filter((entry) => {
      if (method !== undefined && entry.method !== method) return false;
      if (path === undefined) return true;
      return typeof path === 'string' ? entry.path === path : path.test(entry.path);
    });
  }

  clearRequests(): void {
    this.log = [];
  }

  // ----- Request handling --------------------------------------------------

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.origin);
    const segments = decodeSegments(url.pathname);
    const entry: LoggedRequest = {
      at: Date.now(),
      method: req.method ?? 'GET',
      path: `/${segments.join('/')}`,
      query: Object.fromEntries(url.searchParams),
      form: await readForm(req),
      status: 0,
    };
    this.log.push(entry);

    // Read once: a test may change the fault while this request is waiting.
    const { mode, delayMs, outageOnly, delayOnly } = this.fault;
    if (delayMs > 0 && (!delayOnly || delayOnly.test(entry.path))) await sleep(delayMs);
    const down = mode !== 'off' && (!outageOnly || outageOnly.test(entry.path));
    if (down && mode === 'network') {
      req.socket.destroy();
      return;
    }

    const reply = down
      ? json(503, { error: { code: 503, message: 'The service is currently unavailable.', status: 'UNAVAILABLE' } })
      : this.answer({
          method: entry.method,
          segments,
          query: url.searchParams,
          form: entry.form,
          authorization: req.headers.authorization ?? '',
          entry,
        });
    entry.status = reply.status;
    res.writeHead(reply.status, { ...CORS_HEADERS, ...reply.headers });
    res.end(reply.body);
  }

  private answer(exchange: Exchange): Reply {
    try {
      return this.route(exchange);
    } catch (error) {
      if (error instanceof HttpError) return error.reply;
      throw error;
    }
  }

  private route(exchange: Exchange): Reply {
    const { method, segments } = exchange;
    const path = segments.join('/');
    if (method === 'OPTIONS') return { status: 204, headers: {}, body: '' };
    if (method === 'GET' && path === 'o/oauth2/v2/auth') return this.authorize(exchange);
    if (method === 'POST' && path === 'token') return this.token(exchange);
    if (method === 'POST' && path === 'revoke') return this.revoke(exchange);
    if (method === 'GET' && path === 'calendar/v3/users/me/calendarList') return this.calendarList(exchange);
    const [api, version, collection, calendarId, resource] = segments;
    if (
      method === 'GET' &&
      segments.length === 5 &&
      api === 'calendar' &&
      version === 'v3' &&
      collection === 'calendars' &&
      calendarId !== undefined &&
      resource === 'events'
    ) {
      return this.events(exchange, calendarId);
    }
    throw apiError(404, 'Not Found', 'notFound');
  }

  // ----- OAuth -------------------------------------------------------------

  private authorize({ query }: Exchange): Reply {
    const redirectUri = query.get('redirect_uri') ?? '';
    const challenge = query.get('code_challenge') ?? '';
    const scope = (query.get('scope') ?? '').trim();
    if (query.get('client_id') !== this.clientId) {
      return authErrorPage(401, 'invalid_client', 'The OAuth client was not found.');
    }
    if (!this.redirectUris.has(redirectUri)) {
      return authErrorPage(400, 'redirect_uri_mismatch', `redirect_uri is not registered for this client: ${redirectUri}`);
    }
    if (query.get('response_type') !== 'code') {
      return authErrorPage(400, 'unsupported_response_type', 'This mock only supports response_type=code.');
    }
    if (!scope) return authErrorPage(400, 'invalid_request', 'Missing required parameter: scope');
    // An S256 challenge is always 43 base64url characters.
    if (query.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
      return authErrorPage(400, 'invalid_request', 'A PKCE code_challenge with code_challenge_method=S256 is required.');
    }

    const signIn = this.nextSignIn(query);
    if (!signIn) return this.chooserPage(query);

    const target = new URL(redirectUri);
    const state = query.get('state');
    if (state !== null) target.searchParams.set('state', state);
    if (signIn.kind === 'denial') {
      target.searchParams.set('error', signIn.error);
      return { status: 302, headers: { Location: target.toString() }, body: '' };
    }

    if (signIn.foreignState) target.searchParams.set('state', `not-yours-${randomId(8)}`);
    const account = this.requireAccount(signIn.email);
    const granted = signIn.grantedScopes ? signIn.grantedScopes.join(' ') : scope;
    const consentAsked = (query.get('prompt') ?? '').split(/\s+/).includes('consent');
    const code = `4/0${randomId(32)}`;
    this.codes.set(code, {
      email: account.email,
      scope: granted,
      challenge,
      redirectUri,
      withRefreshToken:
        !signIn.omitRefreshToken && query.get('access_type') === 'offline' && (consentAsked || !account.consentedBefore),
      used: false,
    });
    account.consentedBefore = true;
    target.searchParams.set('code', code);
    target.searchParams.set('scope', granted);
    return { status: 302, headers: { Location: target.toString() }, body: '' };
  }

  /** A queued sign-in, or the choice made on the chooser page. */
  private nextSignIn(query: URLSearchParams): QueuedSignIn | undefined {
    const picked = query.get('mock_pick');
    if (picked === 'deny') return { kind: 'denial', error: 'access_denied' };
    if (picked !== null) return { kind: 'login', email: picked };
    return this.signIns.shift();
  }

  /**
   * With nothing queued the consent page stays open, like a user who has not
   * decided yet. A test can close that window (a cancelled sign-in) or click
   * one of the links.
   */
  private chooserPage(query: URLSearchParams): Reply {
    const link = (pick: string, label: string): string => {
      const next = new URLSearchParams(query);
      next.set('mock_pick', pick);
      return `<li><a data-pick="${escapeHtml(pick)}" href="/o/oauth2/v2/auth?${escapeHtml(next.toString())}">${escapeHtml(label)}</a></li>`;
    };
    const items = [...this.accounts.keys()].map((email) => link(email, email));
    items.push(link('deny', 'Cancel'));
    return html(200, 'Mock Google sign-in', `<p>Choose an account</p><ul>${items.join('')}</ul>`);
  }

  private token({ form, entry }: Exchange): Reply {
    if (form.client_id !== this.clientId) throw oauthError(401, 'invalid_client', 'The OAuth client was not found.');
    if ((form.client_secret ?? '') !== this.clientSecret) throw oauthError(401, 'invalid_client', 'Unauthorized');
    switch (form.grant_type) {
      case 'authorization_code':
        return this.exchangeCode(form, entry);
      case 'refresh_token':
        return this.refresh(form, entry);
      default:
        throw oauthError(400, 'unsupported_grant_type', `Invalid grant_type: ${form.grant_type ?? ''}`);
    }
  }

  private exchangeCode(form: Record<string, string>, entry: LoggedRequest): Reply {
    const record = this.codes.get(form.code ?? '');
    if (!record || record.used) throw oauthError(400, 'invalid_grant', 'Bad Request');
    entry.account = record.email;
    if (form.redirect_uri !== record.redirectUri) throw oauthError(400, 'redirect_uri_mismatch', 'Bad Request');
    if (!form.code_verifier) throw oauthError(400, 'invalid_grant', 'Missing code verifier.');
    if (pkceChallenge(form.code_verifier) !== record.challenge) {
      throw oauthError(400, 'invalid_grant', 'Invalid code verifier.');
    }
    record.used = true;

    const grant: Grant = { email: record.email, scope: record.scope, revoked: false };
    const body = this.tokenResponse(grant);
    if (record.withRefreshToken) {
      const refreshToken = `1//mock-${randomId(32)}`;
      this.refreshTokens.set(refreshToken, grant);
      body.refresh_token = refreshToken;
    }
    return json(200, body);
  }

  private refresh(form: Record<string, string>, entry: LoggedRequest): Reply {
    const grant = this.refreshTokens.get(form.refresh_token ?? '');
    if (grant) entry.account = grant.email;
    if (!grant || grant.revoked || !this.accounts.has(grant.email)) {
      throw oauthError(400, 'invalid_grant', 'Token has been expired or revoked.');
    }
    return json(200, this.tokenResponse(grant));
  }

  private tokenResponse(grant: Grant): Record<string, unknown> {
    const account = this.requireAccount(grant.email);
    const accessToken = `ya29.mock-${randomId(32)}`;
    this.accessTokens.set(accessToken, { grant, expiresAt: Date.now() + this.tokenLifetimeS * 1000 });
    const body: Record<string, unknown> = {
      access_token: accessToken,
      expires_in: this.tokenLifetimeS,
      scope: grant.scope,
      token_type: 'Bearer',
    };
    // Google only issues an id_token when the openid scope was granted.
    if (grant.scope.split(/\s+/).includes('openid')) {
      body.id_token = idToken(account, grant.scope, this.clientId, this.origin);
    }
    return body;
  }

  private revoke({ form, query, entry }: Exchange): Reply {
    const token = form.token ?? query.get('token') ?? '';
    const grant = this.refreshTokens.get(token) ?? this.accessTokens.get(token)?.grant;
    if (!grant) throw oauthError(400, 'invalid_token', 'Token expired or revoked');
    entry.account = grant.email;
    grant.revoked = true;
    return json(200, {});
  }

  // ----- Calendar API ------------------------------------------------------

  private authenticate({ authorization, entry }: Exchange, acceptedScopes: readonly string[]): MockAccount {
    const bearer = /^Bearer\s+(\S+)$/i.exec(authorization)?.[1];
    const token = bearer === undefined ? undefined : this.accessTokens.get(bearer);
    const account = token && this.accounts.get(token.grant.email);
    if (account) entry.account = account.email;
    if (!token || !account || token.grant.revoked || token.expiresAt <= Date.now()) {
      throw apiError(401, 'Invalid Credentials', 'authError', {
        'WWW-Authenticate': 'Bearer realm="https://accounts.google.com/", error="invalid_token"',
      });
    }
    if (!hasScope(token.grant.scope, acceptedScopes)) {
      throw apiError(403, 'Request had insufficient authentication scopes.', 'insufficientPermissions');
    }
    return account;
  }

  private calendarList(exchange: Exchange): Reply {
    const account = this.authenticate(exchange, CALENDAR_LIST_SCOPES);
    const { query } = exchange;
    const minRole = query.get('minAccessRole') ?? 'freeBusyReader';
    if (!Object.hasOwn(ROLE_RANK, minRole)) throw apiError(400, 'Invalid Value', 'invalid');
    const minRank = ROLE_RANK[minRole as AccessRole];
    const entries = [...account.calendars.values()]
      .map((calendar) => calendar.entry)
      .filter((entry) => ROLE_RANK[entry.accessRole ?? 'reader'] >= minRank)
      // Like Google: hidden and deleted entries are only listed on request.
      .filter((entry) => !entry.hidden || query.get('showHidden') === 'true')
      .filter((entry) => !entry.deleted || query.get('showDeleted') === 'true');
    return this.page(query, entries, 'calendar#calendarList', CALENDAR_LIST_PAGE);
  }

  private events(exchange: Exchange, requestedId: string): Reply {
    const account = this.authenticate(exchange, EVENTS_SCOPES);
    const { query } = exchange;
    const calendar = account.calendars.get(requestedId === 'primary' ? account.primaryCalendarId : requestedId);
    if (!calendar) throw apiError(404, 'Not Found', 'notFound');

    const expanded = query.get('singleEvents') === 'true';
    const byStart = query.get('orderBy') === 'startTime';
    if (byStart && !expanded) {
      throw apiError(400, 'The requested order is not available when singleEvents is not set.', 'badRequest');
    }
    const timeMin = this.timeBound(query, 'timeMin', Number.NEGATIVE_INFINITY);
    const timeMax = this.timeBound(query, 'timeMax', Number.POSITIVE_INFINITY);
    if (timeMin >= timeMax) throw apiError(400, 'The specified time range is empty.', 'timeRangeEmpty');

    const showDeleted = query.get('showDeleted') === 'true';
    const events = calendar.events
      // timeMin bounds the END of an event and timeMax its START, both exclusive.
      .filter((event) => parseTime(event.end) > timeMin && startOf(event) < timeMax)
      .filter((event) => showDeleted || event.status !== 'cancelled');
    if (byStart) events.sort((a, b) => startOf(a) - startOf(b));
    return this.page(query, events, 'calendar#events', EVENTS_PAGE);
  }

  private timeBound(query: URLSearchParams, name: string, fallback: number): number {
    const raw = query.get(name);
    if (raw === null) return fallback;
    const value = Date.parse(raw);
    if (!Number.isFinite(value)) throw apiError(400, 'Bad Request', 'badRequest');
    return value;
  }

  private page(query: URLSearchParams, items: readonly unknown[], kind: string, defaultSize: number): Reply {
    const requested = Number(query.get('maxResults') ?? defaultSize);
    if (!Number.isInteger(requested) || requested < 1) throw apiError(400, 'Invalid Value', 'invalid');
    const size = Math.min(requested, this.maxPageSize);
    const offset = this.pageOffset(query.get('pageToken'));
    const body: Record<string, unknown> = { kind, items: items.slice(offset, offset + size) };
    if (offset + size < items.length) body.nextPageToken = Buffer.from(String(offset + size)).toString('base64url');
    const fields = query.get('fields');
    return json(200, fields ? project(body, parseFieldMask(fields)) : body);
  }

  private pageOffset(token: string | null): number {
    if (token === null) return 0;
    const offset = Number(Buffer.from(token, 'base64url').toString('utf8'));
    if (!Number.isInteger(offset) || offset < 0) throw apiError(400, 'Invalid Value', 'invalid');
    return offset;
  }

  // ----- Helpers -----------------------------------------------------------

  private requireAccount(email: string): MockAccount {
    const account = this.accounts.get(email);
    if (!account) throw new Error(`No mock account ${email}: call addAccount first`);
    return account;
  }

  private requireCalendar(account: MockAccount, calendarId: string): MockCalendar {
    const calendar = account.calendars.get(calendarId);
    if (!calendar) throw new Error(`No mock calendar ${calendarId} for ${account.email}: call addCalendar first`);
    return calendar;
  }

  /** Copies an event, filling in the account's email wherever the event says "self". */
  private asSeenBy(account: MockAccount, event: GCalEvent): GCalEvent {
    const copy = structuredClone(event);
    const claim = <T extends { email?: string; self?: boolean }>(person: T): T =>
      person.self && !person.email ? { ...person, email: account.email } : person;
    if (copy.organizer) copy.organizer = claim(copy.organizer);
    if (copy.creator) copy.creator = claim(copy.creator);
    if (copy.attendees) copy.attendees = copy.attendees.map(claim);
    return copy;
  }
}

/** Starts the mock on 127.0.0.1 and resolves once it accepts connections. */
export async function startMockGoogle(options: MockGoogleOptions = {}): Promise<MockGoogle> {
  const wanted = options.port ?? Number(process.env.DBL_MOCK_PORT ?? DEFAULT_MOCK_PORT);
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      const hint = error.code === 'EADDRINUSE' ? ` (port ${wanted} is busy: is another test run still going?)` : '';
      reject(new Error(`Mock Google server could not start${hint}: ${error.message}`));
    });
    server.listen(wanted, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : wanted;
  return new MockGoogle(server, port, options);
}
