import { MAX_DOCS_PER_EVENT } from '../shared/constants';
import type { DocLink, GCalEvent, Provider } from '../shared/types';

// ---------------------------------------------------------------------------
// Finding URLs in free text
// ---------------------------------------------------------------------------

const ENTITY_MAP: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? safeFromCodePoint(code, whole) : whole;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? safeFromCodePoint(code, whole) : whole;
    }
    return ENTITY_MAP[body.toLowerCase()] ?? whole;
  });
}

function safeFromCodePoint(code: number, fallback: string): string {
  try {
    return String.fromCodePoint(code);
  } catch {
    return fallback;
  }
}

/** Removes punctuation that belongs to the sentence, not to the URL. */
function trimUrl(url: string): string {
  let out = url;
  for (;;) {
    const last = out.at(-1);
    if (last === undefined) break;
    if ('.,;:!?\'"'.includes(last)) {
      out = out.slice(0, -1);
    } else if (last === ')' && !out.includes('(')) {
      out = out.slice(0, -1);
    } else if (last === ']' && !out.includes('[')) {
      out = out.slice(0, -1);
    } else {
      break;
    }
  }
  return out;
}

/**
 * Mail and calendar systems wrap links in redirectors. Return the real target
 * so that provider detection sees the meeting URL.
 */
export function unwrapRedirect(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return raw;
  }
  const host = url.hostname.toLowerCase();
  let target: string | null = null;
  if ((host === 'www.google.com' || host === 'google.com') && url.pathname === '/url') {
    target = url.searchParams.get('q') ?? url.searchParams.get('url');
  } else if (host.endsWith('.safelinks.protection.outlook.com')) {
    target = url.searchParams.get('url');
  }
  if (target && /^https?:\/\//i.test(target)) return target;
  return raw;
}

export interface FoundLink {
  url: string;
  /** Anchor text when the link came from an <a> tag and differs from the URL. */
  text?: string;
}

/** Extracts http(s) links from plain text or from Calendar's HTML descriptions. */
export function findLinks(input: string | undefined): FoundLink[] {
  if (!input) return [];
  const found: FoundLink[] = [];
  const seen = new Set<string>();
  const add = (rawUrl: string, text?: string): void => {
    const url = unwrapRedirect(trimUrl(decodeEntities(rawUrl).trim()));
    if (!/^https?:\/\//i.test(url) || seen.has(url)) return;
    seen.add(url);
    const label = text ? decodeEntities(text.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim() : '';
    found.push(label && !/^https?:\/\//i.test(label) ? { url, text: label } : { url });
  };

  // Anchors first, so their text can become a document title.
  const anchor = /<a\s[^>]*?href\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of input.matchAll(anchor)) {
    add(match[1] ?? match[2] ?? '', match[3]);
  }
  // Then bare URLs, with tags stripped so a URL does not swallow markup.
  const bare = input.replace(/<[^>]*>/g, ' ');
  for (const match of bare.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    add(match[0]);
  }
  return found;
}

// ---------------------------------------------------------------------------
// Meeting links
// ---------------------------------------------------------------------------

function isHost(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** Says which video service a URL joins, or undefined if it is not a call link. */
export function classifyMeetingUrl(raw: string): Provider | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  const host = url.hostname.toLowerCase();
  const path = url.pathname;
  const hasPath = path.length > 1;

  if (host === 'meet.google.com' || host === 'stream.meet.google.com') {
    // Marketing and utility pages are not meetings.
    if (!hasPath || /^\/(about|landing|new|calendar|linkredirect|tel)(\/|$)/i.test(path)) return undefined;
    return 'meet';
  }
  if (isHost(host, 'zoom.us') || isHost(host, 'zoomgov.com') || isHost(host, 'zoom.com')) {
    // Join, personal room, webinar, start and web-client links. Recordings
    // (/rec/) and registration pages (/meeting/register/) are not calls.
    return /^\/(j|my|w|s|wc)\//i.test(path) ? 'zoom' : undefined;
  }
  if (host === 'teams.microsoft.com' || host === 'gov.teams.microsoft.us' || host === 'dod.teams.microsoft.us') {
    return /^\/(l\/meetup-join|meet|dl\/launcher)(\/|$)/i.test(path) ? 'teams' : undefined;
  }
  if (host === 'teams.live.com') {
    return /^\/meet\//i.test(path) ? 'teams' : undefined;
  }
  if (isHost(host, 'webex.com')) {
    return /\/(meet|join|wbxmjs|webappng)\//i.test(path) || /\/j\.php$/i.test(path) || /^\/m\//i.test(path)
      ? 'webex'
      : undefined;
  }
  if (host === 'meet.goto.com' || host === 'gotomeet.me') return hasPath ? 'goto' : undefined;
  if (isHost(host, 'gotomeeting.com')) return /^\/join\//i.test(path) ? 'goto' : undefined;
  if (isHost(host, 'whereby.com')) {
    if (!hasPath || /^\/(information|blog|user|org|pricing|product)(\/|$)/i.test(path)) return undefined;
    return 'whereby';
  }
  if (host === 'meet.jit.si' || host === '8x8.vc') return hasPath ? 'jitsi' : undefined;
  if (isHost(host, 'chime.aws')) return hasPath ? 'chime' : undefined;
  if (host === 'v.ringcentral.com') return /^\/join\//i.test(path) ? 'ringcentral' : undefined;
  if (host === 'meetings.ringcentral.com') return /^\/j\//i.test(path) ? 'ringcentral' : undefined;
  if (host === 'app.slack.com') return /^\/huddle\//i.test(path) ? 'slack' : undefined;
  if (host === 'facetime.apple.com') return /^\/join/i.test(path) ? 'facetime' : undefined;
  return undefined;
}

export interface MeetingLink {
  url: string;
  provider: Provider;
}

/**
 * Picks the video call link of an event.
 * Order: structured conference data, the legacy hangoutLink, then known
 * provider links in the location and finally in the description.
 */
export function extractMeeting(raw: GCalEvent): MeetingLink | undefined {
  for (const entry of raw.conferenceData?.entryPoints ?? []) {
    if (entry.entryPointType === 'video' && entry.uri && /^https?:\/\//i.test(entry.uri)) {
      return { url: entry.uri, provider: classifyMeetingUrl(entry.uri) ?? 'other' };
    }
  }
  if (raw.hangoutLink && /^https?:\/\//i.test(raw.hangoutLink)) {
    return { url: raw.hangoutLink, provider: classifyMeetingUrl(raw.hangoutLink) ?? 'meet' };
  }
  for (const text of [raw.location, raw.description]) {
    for (const link of findLinks(text)) {
      const provider = classifyMeetingUrl(link.url);
      if (provider) return { url: link.url, provider };
    }
  }
  return undefined;
}

const PROVIDER_LABELS: Record<Provider, string> = {
  meet: 'Google Meet',
  zoom: 'Zoom',
  teams: 'Microsoft Teams',
  webex: 'Webex',
  goto: 'GoTo Meeting',
  whereby: 'Whereby',
  jitsi: 'Jitsi',
  chime: 'Amazon Chime',
  ringcentral: 'RingCentral',
  slack: 'Slack huddle',
  facetime: 'FaceTime',
  other: 'Video call',
};

export function providerLabel(provider: Provider | undefined): string {
  return PROVIDER_LABELS[provider ?? 'other'];
}

/** Query parameters that say who is looking, not which meeting it is. */
const VIEWER_PARAMS = new Set(['authuser', 'pli', 'hs', 'usp']);

/**
 * Whether host and path alone name the meeting. True for the services whose
 * links carry the room in the path (Meet, Zoom, Teams, ...). False where the
 * room sits in the query or the hash (Webex j.php?MTID=, FaceTime /join#...)
 * and for unknown services, where guessing wrong would mean treating two
 * different meetings as one and never opening the second.
 */
function pathNamesMeeting(url: URL, provider: Provider | undefined): boolean {
  switch (provider) {
    case undefined:
    case 'other':
    case 'facetime':
      return false;
    case 'webex':
      return !/\/j\.php$/i.test(url.pathname);
    default:
      return true;
  }
}

/**
 * Identity of a meeting URL for "is this already open in a tab" checks.
 * Case, a trailing slash and viewer parameters such as authuser never count.
 */
export function meetingIdentity(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  const base = `${url.hostname}${url.pathname.replace(/\/+$/, '')}`.toLowerCase();
  if (pathNamesMeeting(url, classifyMeetingUrl(raw))) return base;
  const query = [...url.searchParams]
    .filter(([name]) => !VIEWER_PARAMS.has(name.toLowerCase()))
    .map(([name, value]) => `${name}=${value}`)
    .sort()
    .join('&');
  return `${base}?${query}${url.hash}`;
}

export function sameMeeting(a: string, b: string): boolean {
  const left = meetingIdentity(a);
  return left !== undefined && left === meetingIdentity(b);
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

const DOC_KINDS: Array<{ test: RegExp; label: string }> = [
  { test: /^\/document\//, label: 'Google Doc' },
  { test: /^\/spreadsheets\//, label: 'Google Sheet' },
  { test: /^\/presentation\//, label: 'Google Slides' },
  { test: /^\/forms\//, label: 'Google Form' },
  { test: /^\/drawings\//, label: 'Google Drawing' },
];

/** Returns a label when the URL is a Google Docs editor or Drive file link. */
export function classifyDocUrl(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:') return undefined;
  const host = url.hostname.toLowerCase();
  if (host === 'docs.google.com') {
    return DOC_KINDS.find((kind) => kind.test.test(url.pathname))?.label;
  }
  if (host === 'drive.google.com') {
    if (/^\/file\/d\//.test(url.pathname)) return 'Drive file';
    if (/^\/drive\/(u\/\d+\/)?folders\//.test(url.pathname)) return 'Drive folder';
    if (url.pathname === '/open' && url.searchParams.has('id')) return 'Drive file';
  }
  return undefined;
}

/** A stable id for a document link, so the same file is not opened twice. */
export function docIdentity(raw: string): string {
  try {
    const url = new URL(raw);
    const fromPath = /\/(?:d|folders)\/([\w-]{10,})/.exec(url.pathname)?.[1];
    const id = fromPath ?? url.searchParams.get('id');
    if (id) return `id:${id}`;
    return `${url.hostname}${url.pathname.replace(/\/+$/, '')}`.toLowerCase();
  } catch {
    return raw;
  }
}

/**
 * Collects the documents of an event: files attached in Calendar, then Google
 * Docs and Drive links found in the description. Both kinds are returned with
 * their source, so a setting can include or exclude either without a resync.
 */
export function extractDocs(raw: GCalEvent, meetingUrl?: string): DocLink[] {
  const docs: DocLink[] = [];
  const seen = new Set<string>();
  const push = (doc: DocLink): void => {
    const id = docIdentity(doc.url);
    if (seen.has(id) || docs.length >= MAX_DOCS_PER_EVENT) return;
    if (meetingUrl && sameMeeting(doc.url, meetingUrl)) return;
    seen.add(id);
    docs.push(doc);
  };

  for (const attachment of raw.attachments ?? []) {
    if (!attachment.fileUrl || !/^https?:\/\//i.test(attachment.fileUrl)) continue;
    const doc: DocLink = {
      url: attachment.fileUrl,
      title: attachment.title?.trim() || 'Attachment',
      source: 'attachment',
    };
    if (attachment.mimeType) doc.mimeType = attachment.mimeType;
    if (attachment.iconLink) doc.iconUrl = attachment.iconLink;
    push(doc);
  }
  for (const link of findLinks(raw.description)) {
    const label = classifyDocUrl(link.url);
    if (!label) continue;
    push({ url: link.url, title: link.text ?? label, source: 'description' });
  }
  return docs;
}

// ---------------------------------------------------------------------------
// Opening links as the right Google account
// ---------------------------------------------------------------------------

/**
 * Adds authuser=<email> to Google URLs. With several accounts signed in, this
 * is what makes Meet and Docs open as the account that owns the event instead
 * of the browser's default account. Other URLs are returned unchanged.
 */
export function withAuthUser(raw: string, email: string): string {
  if (!email) return raw;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return raw;
  }
  if (url.protocol !== 'https:') return raw;
  if (!isHost(url.hostname.toLowerCase(), 'google.com')) return raw;
  url.searchParams.set('authuser', email);
  return url.toString();
}
