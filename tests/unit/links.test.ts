import { describe, expect, it } from 'vitest';
import { MAX_DOCS_PER_EVENT } from '../../src/shared/constants';
import {
  classifyDocUrl,
  classifyMeetingUrl,
  decodeEntities,
  extractDocs,
  extractMeeting,
  findLinks,
  providerLabel,
  sameMeeting,
  unwrapRedirect,
  withAuthUser,
} from '../../src/core/links';
import { makeRawEvent } from './helpers';

const DOC = 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQr/edit';
const SHEET = 'https://docs.google.com/spreadsheets/d/1ZzYyXxWwVvUuTtSsRr/edit#gid=0';

describe('decodeEntities', () => {
  it('decodes named and numeric entities', () => {
    expect(decodeEntities('a&amp;b &lt;c&gt; &quot;d&quot; &#39;e&#39; &#x41;')).toBe('a&b <c> "d" \'e\' A');
  });
  it('leaves unknown entities alone', () => {
    expect(decodeEntities('x &bogus; y')).toBe('x &bogus; y');
  });
});

describe('unwrapRedirect', () => {
  it('unwraps google.com/url?q=', () => {
    expect(unwrapRedirect('https://www.google.com/url?q=https%3A%2F%2Fzoom.us%2Fj%2F123&sa=D')).toBe(
      'https://zoom.us/j/123',
    );
  });
  it('unwraps Outlook safelinks', () => {
    const wrapped =
      'https://eur01.safelinks.protection.outlook.com/?url=https%3A%2F%2Fteams.microsoft.com%2Fl%2Fmeetup-join%2F19%253ameeting&data=05';
    expect(unwrapRedirect(wrapped)).toContain('https://teams.microsoft.com/l/meetup-join/');
  });
  it('returns other URLs and garbage unchanged', () => {
    expect(unwrapRedirect('https://example.com/a?q=https://zoom.us/j/1')).toBe('https://example.com/a?q=https://zoom.us/j/1');
    expect(unwrapRedirect('not a url')).toBe('not a url');
  });
  it('does not unwrap a non-http target', () => {
    const u = 'https://www.google.com/url?q=javascript:alert(1)';
    expect(unwrapRedirect(u)).toBe(u);
  });
});

describe('findLinks', () => {
  it('finds bare URLs in prose and strips trailing punctuation', () => {
    const links = findLinks('Join at https://zoom.us/j/123456789. Or see (https://example.com/a), thanks!');
    expect(links.map((l) => l.url)).toEqual(['https://zoom.us/j/123456789', 'https://example.com/a']);
  });
  it('keeps a closing parenthesis that belongs to the URL', () => {
    expect(findLinks('see https://en.wikipedia.org/wiki/Foo_(bar) ok')[0]?.url).toBe(
      'https://en.wikipedia.org/wiki/Foo_(bar)',
    );
  });
  it('decodes &amp; in hrefs', () => {
    const links = findLinks('<a href="https://example.com/x?a=1&amp;b=2">Link</a>');
    expect(links).toEqual([{ url: 'https://example.com/x?a=1&b=2', text: 'Link' }]);
  });
  it('records anchor text only when it is not itself a URL', () => {
    expect(findLinks(`<a href="${DOC}">${DOC}</a>`)).toEqual([{ url: DOC }]);
    expect(findLinks(`<a href="${DOC}">Agenda</a>`)).toEqual([{ url: DOC, text: 'Agenda' }]);
  });
  it('does not duplicate a URL found as anchor and as text', () => {
    expect(findLinks(`<a href="${DOC}">Agenda</a><br>${DOC}`)).toHaveLength(1);
  });
  it('unwraps redirect links in HTML', () => {
    const html = `<a href="https://www.google.com/url?q=${encodeURIComponent(DOC)}&amp;sa=D">Notes</a>`;
    expect(findLinks(html)).toEqual([{ url: DOC, text: 'Notes' }]);
  });
  it('handles empty input and ignores non-http hrefs', () => {
    expect(findLinks(undefined)).toEqual([]);
    expect(findLinks('')).toEqual([]);
    expect(findLinks('<a href="mailto:a@b.com">mail</a>')).toEqual([]);
  });
  it('does not let a URL swallow markup', () => {
    expect(findLinks('<p>https://zoom.us/j/55555</p><p>next</p>').map((l) => l.url)).toEqual(['https://zoom.us/j/55555']);
  });
});

describe('classifyMeetingUrl', () => {
  it.each([
    ['https://meet.google.com/abc-defg-hij', 'meet'],
    ['https://zoom.us/j/123456789?pwd=abc', 'zoom'],
    ['https://acme.zoom.us/j/123456789', 'zoom'],
    ['https://us02web.zoom.us/wc/join/123', 'zoom'],
    ['https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0?context=x', 'teams'],
    ['https://teams.live.com/meet/9876543210', 'teams'],
    ['https://acme.webex.com/meet/jdoe', 'webex'],
    ['https://meet.goto.com/123456789', 'goto'],
    ['https://whereby.com/my-room', 'whereby'],
    ['https://meet.jit.si/SomeRoom', 'jitsi'],
    ['https://chime.aws/1234567890', 'chime'],
    ['https://app.slack.com/huddle/T123/C456', 'slack'],
    ['https://facetime.apple.com/join#v=1', 'facetime'],
  ])('%s -> %s', (url, provider) => {
    expect(classifyMeetingUrl(url)).toBe(provider);
  });

  it.each([
    'https://zoom.us/pricing',
    'https://zoom.us/',
    'https://zoom.us/download',
    'https://meet.google.com/',
    'https://meet.google.com',
    'https://meet.google.com/landing',
    'https://teams.microsoft.com/',
    'https://whereby.com/',
    'https://www.google.com/',
    'https://example.com/j/123456',
    'ftp://zoom.us/j/123',
    'garbage',
  ])('rejects %s', (url) => {
    expect(classifyMeetingUrl(url)).toBeUndefined();
  });

  it('does not match look-alike hosts', () => {
    expect(classifyMeetingUrl('https://notzoom.us/j/123456')).toBeUndefined();
    expect(classifyMeetingUrl('https://zoom.us.evil.com/j/123456')).toBeUndefined();
  });
});

describe('extractMeeting', () => {
  it('prefers the conferenceData video entry point', () => {
    const raw = makeRawEvent({
      hangoutLink: 'https://meet.google.com/old-link-xxx',
      conferenceData: {
        entryPoints: [
          { entryPointType: 'phone', uri: 'tel:+34123456' },
          { entryPointType: 'video', uri: 'https://meet.google.com/abc-defg-hij' },
        ],
      },
    });
    expect(extractMeeting(raw)).toEqual({ url: 'https://meet.google.com/abc-defg-hij', provider: 'meet' });
  });
  it('falls back to the legacy hangoutLink', () => {
    expect(extractMeeting(makeRawEvent({ hangoutLink: 'https://meet.google.com/abc-defg-hij' }))).toEqual({
      url: 'https://meet.google.com/abc-defg-hij',
      provider: 'meet',
    });
  });
  it('classifies a Zoom conference entry point as zoom', () => {
    const raw = makeRawEvent({
      conferenceData: { entryPoints: [{ entryPointType: 'video', uri: 'https://zoom.us/j/123456789' }] },
    });
    expect(extractMeeting(raw)?.provider).toBe('zoom');
  });
  it('finds a Zoom link in the location', () => {
    const raw = makeRawEvent({ location: 'https://acme.zoom.us/j/987654321?pwd=xyz' });
    expect(extractMeeting(raw)).toEqual({ url: 'https://acme.zoom.us/j/987654321?pwd=xyz', provider: 'zoom' });
  });
  it('finds a Teams link in an HTML description wrapped in an Outlook safelink', () => {
    const teams = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=%7b%7d';
    const wrapped = `https://nam02.safelinks.protection.outlook.com/ap/t-59584e83/?url=${encodeURIComponent(teams)}&amp;data=05%7C02`;
    const raw = makeRawEvent({
      description: `<p>Microsoft Teams meeting</p><a href="${wrapped}">Join the meeting now</a><br>Meeting ID: 123`,
    });
    const found = extractMeeting(raw);
    expect(found?.provider).toBe('teams');
    expect(found?.url.startsWith('https://teams.microsoft.com/l/meetup-join/')).toBe(true);
  });
  it('unwraps a google.com/url wrapped Zoom link', () => {
    const raw = makeRawEvent({
      description: '<a href="https://www.google.com/url?q=https://zoom.us/j/123456789&amp;sa=D&amp;ust=1">Join</a>',
    });
    expect(extractMeeting(raw)).toEqual({ url: 'https://zoom.us/j/123456789', provider: 'zoom' });
  });
  it('ignores marketing URLs', () => {
    const raw = makeRawEvent({ description: 'Get Zoom: https://zoom.us/pricing and https://meet.google.com/' });
    expect(extractMeeting(raw)).toBeUndefined();
  });
  it('picks the meeting link when the description also has a doc link', () => {
    const raw = makeRawEvent({ description: `Agenda: ${DOC}\nJoin: https://zoom.us/j/123456789.` });
    expect(extractMeeting(raw)?.url).toBe('https://zoom.us/j/123456789');
  });
  it('returns undefined when there is no link at all', () => {
    expect(extractMeeting(makeRawEvent({ description: 'Lunch at the office' }))).toBeUndefined();
  });
  it('ignores a conference entry point with a non-http uri', () => {
    const raw = makeRawEvent({ conferenceData: { entryPoints: [{ entryPointType: 'video', uri: 'sip:x@y' }] } });
    expect(extractMeeting(raw)).toBeUndefined();
  });
});

describe('providerLabel', () => {
  it('labels providers, defaulting to a generic label', () => {
    expect(providerLabel('meet')).toBe('Google Meet');
    expect(providerLabel('zoom')).toBe('Zoom');
    expect(providerLabel(undefined)).toBe('Video call');
  });
});

describe('sameMeeting', () => {
  it('ignores query, hash and trailing slash and case of host', () => {
    expect(sameMeeting('https://meet.google.com/abc-defg-hij?authuser=1', 'https://meet.google.com/abc-defg-hij')).toBe(true);
    expect(sameMeeting('https://meet.google.com/abc-defg-hij/', 'https://meet.google.com/abc-defg-hij')).toBe(true);
    expect(sameMeeting('https://zoom.us/j/123?pwd=a#x', 'https://ZOOM.us/j/123?pwd=b')).toBe(true);
  });
  it('distinguishes different meetings and invalid URLs', () => {
    expect(sameMeeting('https://meet.google.com/abc-defg-hij', 'https://meet.google.com/xyz-xxxx-yyy')).toBe(false);
    expect(sameMeeting('https://zoom.us/j/1', 'https://zoom.us/j/2')).toBe(false);
    expect(sameMeeting('nope', 'nope')).toBe(false);
  });
});

describe('classifyDocUrl', () => {
  it.each([
    [DOC, 'Google Doc'],
    [SHEET, 'Google Sheet'],
    ['https://docs.google.com/presentation/d/1AbCdEfGhIjKlMn/edit', 'Google Slides'],
    ['https://drive.google.com/file/d/1AbCdEfGhIjKlMn/view', 'Drive file'],
    ['https://drive.google.com/drive/folders/1AbCdEfGhIjKlMn', 'Drive folder'],
    ['https://drive.google.com/open?id=1AbCdEfGhIjKlMn', 'Drive file'],
  ])('%s', (url, label) => {
    expect(classifyDocUrl(url)).toBe(label);
  });
  it('rejects non-document Google links and other hosts', () => {
    expect(classifyDocUrl('https://docs.google.com/')).toBeUndefined();
    expect(classifyDocUrl('https://drive.google.com/')).toBeUndefined();
    expect(classifyDocUrl('https://example.com/document/d/abc')).toBeUndefined();
  });
});

describe('extractDocs', () => {
  it('returns attachments with metadata and a fallback title', () => {
    const docs = extractDocs(
      makeRawEvent({
        attachments: [
          { fileUrl: DOC, title: ' Agenda ', mimeType: 'application/vnd.google-apps.document', iconLink: 'https://i/x.png' },
          { fileUrl: SHEET },
        ],
      }),
    );
    expect(docs[0]).toEqual({
      url: DOC,
      title: 'Agenda',
      source: 'attachment',
      mimeType: 'application/vnd.google-apps.document',
      iconUrl: 'https://i/x.png',
    });
    expect(docs[1]?.title).toBe('Attachment');
  });
  it('finds description doc links and uses anchor text as the title', () => {
    const docs = extractDocs(makeRawEvent({ description: `<a href="${DOC}">Q3 planning notes</a>` }));
    expect(docs).toEqual([{ url: DOC, title: 'Q3 planning notes', source: 'description' }]);
  });
  it('falls back to the kind label when there is no anchor text', () => {
    expect(extractDocs(makeRawEvent({ description: `Notes: ${SHEET}` }))[0]?.title).toBe('Google Sheet');
  });
  it('de-duplicates the same file across attachments and description, attachment first', () => {
    const docs = extractDocs(
      makeRawEvent({
        attachments: [{ fileUrl: DOC, title: 'Agenda' }],
        description: `<a href="${DOC.replace('/edit', '/edit?usp=sharing')}">Agenda again</a>`,
      }),
    );
    expect(docs).toHaveLength(1);
    expect(docs[0]?.source).toBe('attachment');
  });
  it('treats /view and /edit of one Drive file as the same file', () => {
    const docs = extractDocs(
      makeRawEvent({
        attachments: [{ fileUrl: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMn/view?usp=drive_web', title: 'x' }],
        description: 'https://drive.google.com/open?id=1AbCdEfGhIjKlMn',
      }),
    );
    expect(docs).toHaveLength(1);
  });
  it('caps the number of docs', () => {
    const attachments = Array.from({ length: MAX_DOCS_PER_EVENT + 4 }, (_, i) => ({
      fileUrl: `https://docs.google.com/document/d/file${String(i).padStart(12, '0')}/edit`,
      title: `Doc ${i}`,
    }));
    expect(extractDocs(makeRawEvent({ attachments }))).toHaveLength(MAX_DOCS_PER_EVENT);
  });
  it('skips attachments without a usable URL', () => {
    expect(extractDocs(makeRawEvent({ attachments: [{ title: 'x' }, { fileUrl: 'ftp://x/y' }] }))).toEqual([]);
  });
  it('keeps the meeting link out of the docs and ignores non-Google links', () => {
    const docs = extractDocs(
      makeRawEvent({ description: `Join https://zoom.us/j/123456789 agenda ${DOC} slides https://example.com/deck.pdf` }),
      'https://zoom.us/j/123456789',
    );
    expect(docs.map((d) => d.url)).toEqual([DOC]);
  });
  it('does not treat a description with both a doc and a meeting link as two docs', () => {
    const docs = extractDocs(makeRawEvent({ description: `${DOC} https://meet.google.com/abc-defg-hij` }));
    expect(docs).toHaveLength(1);
  });
});

describe('withAuthUser', () => {
  const email = 'me@example.com';
  const authuser = (u: string): string | null => new URL(u).searchParams.get('authuser');

  it('adds authuser to a Meet URL', () => {
    const out = withAuthUser('https://meet.google.com/abc-defg-hij', email);
    expect(authuser(out)).toBe(email);
    expect(out.startsWith('https://meet.google.com/abc-defg-hij?')).toBe(true);
  });
  it('keeps an existing query string', () => {
    const out = withAuthUser('https://docs.google.com/document/d/abc/edit?usp=sharing', email);
    const url = new URL(out);
    expect(url.searchParams.get('usp')).toBe('sharing');
    expect(url.searchParams.get('authuser')).toBe(email);
  });
  it('replaces an existing authuser instead of duplicating it', () => {
    const out = withAuthUser('https://meet.google.com/abc-defg-hij?authuser=3', email);
    expect(new URL(out).searchParams.getAll('authuser')).toEqual([email]);
  });
  it('preserves the hash', () => {
    const out = withAuthUser(SHEET, email);
    expect(new URL(out).hash).toBe('#gid=0');
    expect(authuser(out)).toBe(email);
  });
  it('leaves non-Google URLs, look-alikes and invalid input untouched', () => {
    expect(withAuthUser('https://zoom.us/j/123456789', email)).toBe('https://zoom.us/j/123456789');
    expect(withAuthUser('https://teams.microsoft.com/l/meetup-join/x', email)).toBe(
      'https://teams.microsoft.com/l/meetup-join/x',
    );
    expect(withAuthUser('https://notgoogle.com/x', email)).toBe('https://notgoogle.com/x');
    expect(withAuthUser('https://evilgoogle.com/x', email)).toBe('https://evilgoogle.com/x');
    expect(withAuthUser('garbage', email)).toBe('garbage');
  });
  it('is a no-op without an email', () => {
    expect(withAuthUser('https://meet.google.com/abc-defg-hij', '')).toBe('https://meet.google.com/abc-defg-hij');
  });
});

describe('meetings told apart by more than their path', () => {
  it('treats two Webex j.php links with different MTIDs as different meetings', () => {
    const a = 'https://acme.webex.com/acme/j.php?MTID=m111';
    const b = 'https://acme.webex.com/acme/j.php?MTID=m222';
    expect(sameMeeting(a, b)).toBe(false);
    expect(sameMeeting(a, `${a}&authuser=me%40example.com`)).toBe(true);
  });
  it('still matches Webex personal rooms by path', () => {
    expect(sameMeeting('https://acme.webex.com/meet/ada?x=1', 'https://acme.webex.com/meet/ada')).toBe(true);
  });
  it('treats two FaceTime links with different hashes as different meetings', () => {
    const a = 'https://facetime.apple.com/join#v=1&p=AAA&k=111';
    const b = 'https://facetime.apple.com/join#v=1&p=BBB&k=222';
    expect(sameMeeting(a, b)).toBe(false);
    expect(sameMeeting(a, a)).toBe(true);
  });
  it('compares the query of links from unknown services, ignoring parameter order', () => {
    expect(sameMeeting('https://calls.example.com/room?id=1', 'https://calls.example.com/room?id=2')).toBe(false);
    expect(sameMeeting('https://calls.example.com/room?a=1&b=2', 'https://calls.example.com/room?b=2&a=1')).toBe(true);
  });
});

describe('Zoom pages that are not calls', () => {
  it.each([
    'https://zoom.us/rec/share/AbCdEf123',
    'https://us02web.zoom.us/rec/play/xyz',
    'https://zoom.us/meeting/register/tJ0abc',
    'https://zoom.us/meeting/123456789',
  ])('%s is not a meeting link', (url) => {
    expect(classifyMeetingUrl(url)).toBeUndefined();
  });
  it('picks the join link when a recording link comes first in the description', () => {
    const raw = makeRawEvent({
      description: 'Recording: https://zoom.us/rec/share/AbCdEf123 Join: https://zoom.us/j/555',
    });
    expect(extractMeeting(raw)?.url).toBe('https://zoom.us/j/555');
  });
});
