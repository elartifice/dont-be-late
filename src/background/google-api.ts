import { CONFIG } from '../shared/config';
import { LOOKAHEAD_MS, MAX_EVENTS_PER_CALENDAR } from '../shared/constants';
import type { GCalCalendarListEntry, GCalEvent } from '../shared/types';
import { getAccessToken, renewAccessToken } from './auth';
import { REQUEST_TIMEOUT_MS, TransientError, networkError } from './errors';

const CALENDAR_FIELDS =
  'items(id,summary,summaryOverride,primary,selected,hidden,deleted,accessRole,backgroundColor),nextPageToken';
const EVENT_FIELDS =
  'items(id,iCalUID,status,summary,description,location,htmlLink,hangoutLink,eventType,start,end,' +
  'organizer(email,self),creator(email,self),attendees(email,self,responseStatus),' +
  'conferenceData(entryPoints(entryPointType,uri,label)),' +
  'attachments(fileUrl,title,mimeType,iconLink,fileId)),nextPageToken';

/** Stops a server that keeps handing out page tokens from holding a sync forever. */
const MAX_PAGES = 20;

interface Page<T> {
  items?: T[];
  nextPageToken?: string;
}

function send(url: string, accessToken: string): Promise<Response> {
  return fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: 'no-store',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch((err: unknown) => {
    throw networkError(err);
  });
}

async function failure(response: Response): Promise<Error> {
  let reason = '';
  try {
    const body = (await response.json()) as { error?: { message?: string } };
    reason = body.error?.message ?? '';
  } catch {
    // The status alone has to do.
  }
  const message = `Google Calendar answered with an error (HTTP ${response.status}${reason ? `: ${reason}` : ''}).`;
  return response.status >= 500 || response.status === 429 ? new TransientError(message) : new Error(message);
}

async function getJson<T>(accountId: string, url: string): Promise<T> {
  const token = await getAccessToken(accountId);
  let response = await send(url, token);
  if (response.status === 401) {
    // Google can drop a token before its stated expiry. One fresh token tells
    // a stale token apart from an account that really lost access.
    response = await send(url, await renewAccessToken(accountId, token));
  }
  if (!response.ok) throw await failure(response);
  try {
    return (await response.json()) as T;
  } catch (err) {
    // The timeout also covers the body, so a stalled download ends up here.
    throw networkError(err);
  }
}

/** Fetches page after page until there are no more, or `limit` items are in hand. */
async function getPaged<T>(
  accountId: string,
  base: string,
  query: Record<string, string>,
  limit: number,
): Promise<T[]> {
  const items: T[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const params = new URLSearchParams(query);
    if (pageToken) params.set('pageToken', pageToken);
    const data = await getJson<Page<T>>(accountId, `${base}?${params}`);
    items.push(...(data.items ?? []));
    pageToken = data.nextPageToken;
    if (!pageToken || items.length >= limit) break;
  }
  return items.slice(0, limit);
}

export function listCalendars(accountId: string): Promise<GCalCalendarListEntry[]> {
  return getPaged<GCalCalendarListEntry>(
    accountId,
    `${CONFIG.calendarApiBase}/users/me/calendarList`,
    { minAccessRole: 'freeBusyReader', maxResults: '250', fields: CALENDAR_FIELDS },
    Number.POSITIVE_INFINITY,
  );
}

/** Events of one calendar that end after `now` and start within the lookahead window. */
export function listEvents(accountId: string, calendarId: string, now: number): Promise<GCalEvent[]> {
  return getPaged<GCalEvent>(
    accountId,
    `${CONFIG.calendarApiBase}/calendars/${encodeURIComponent(calendarId)}/events`,
    {
      singleEvents: 'true',
      orderBy: 'startTime',
      timeMin: new Date(now).toISOString(),
      timeMax: new Date(now + LOOKAHEAD_MS).toISOString(),
      maxResults: String(MAX_EVENTS_PER_CALENDAR),
      fields: EVENT_FIELDS,
    },
    MAX_EVENTS_PER_CALENDAR,
  );
}
