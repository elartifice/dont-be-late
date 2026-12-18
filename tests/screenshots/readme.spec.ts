/**
 * Takes the screenshots in the README: the real popup and options page,
 * driven against the mock Google server with made-up accounts and meetings.
 *
 *   npm run screenshots
 *
 * Writes PNGs to docs/screenshots/, each in a light and a dark version. Not
 * part of `npm test`: it checks nothing, it only takes pictures.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { attachment, expect, meeting, test } from '../e2e/fixtures';
import { connect, openPopup } from '../e2e/helpers';

const OUT_DIR = fileURLToPath(new URL('../../docs/screenshots/', import.meta.url));

const WORK = 'ana@acme.example';
const HOME = 'ana@example.com';
const TEAM = 'team@group.calendar.google.com';
const FAMILY = 'family@group.calendar.google.com';
const HOLIDAYS = 'en.usa#holiday@group.v.calendar.google.com';

const HALF_HOUR_MS = 30 * 60_000;

/**
 * Seconds from now until a start on the half hour, so the pictures read
 * "5:30 – 6:15" rather than "5:47 – 6:32". Slot 0 is the first half hour at
 * least ten minutes away: far enough that nothing opens mid-shoot. Rounded
 * up: a start a few milliseconds early would print as 5:29.
 */
function slot(n: number): number {
  const first = Math.ceil((Date.now() + 10 * 60_000) / HALF_HOUR_MS) * HALF_HOUR_MS;
  return Math.ceil((first + n * HALF_HOUR_MS - Date.now()) / 1000);
}

/** Tomorrow at a given local hour, kept inside the 24 hours the extension reads ahead. */
function tomorrowAt(hours: number): number {
  const at = new Date();
  at.setDate(at.getDate() + 1);
  at.setHours(hours, 0, 0, 0);
  return Math.min(Math.ceil((at.getTime() - Date.now()) / 1000), 23 * 3600);
}

/**
 * Saves `page` from its top down to the bottom of `until` (default: the whole
 * page), at twice the pixel density, once light and once dark.
 *
 * Done through the DevTools protocol rather than page.screenshot(): Playwright
 * keeps its own idea of the viewport and pixel ratio, and when it re-applies
 * that (emulateMedia does) the page is laid out at one width and captured at
 * another. Here layout, colour scheme and capture all go through one session.
 */
async function shoot(page: Page, name: string, width: number, until = 'body'): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 2, mobile: false });
    await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; }' });
    for (const scheme of ['light', 'dark'] as const) {
      await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
      // Two frames: one to restyle, one to paint.
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      const bottom = await page.locator(until).first().evaluate((element) => element.getBoundingClientRect().bottom + window.scrollY);
      const height = Math.ceil(until === 'body' ? bottom : bottom + 12);
      const { data } = await cdp.send('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width, height, scale: 1 },
      });
      await writeFile(`${OUT_DIR}${name}-${scheme}.png`, Buffer.from(data, 'base64'));
    }
  } finally {
    await cdp.detach();
  }
}

test('README screenshots', async ({ ext, mock }) => {
  await mkdir(OUT_DIR, { recursive: true });

  mock.addAccount(WORK);
  mock.addCalendar(WORK, { id: TEAM, summary: 'Team', backgroundColor: '#33b679' });
  mock.addCalendar(WORK, { id: HOLIDAYS, summary: 'Holidays in United States', backgroundColor: '#0b8043', accessRole: 'reader' });
  mock.addAccount(HOME);
  mock.addCalendar(HOME, { id: FAMILY, summary: 'Family', backgroundColor: '#f6bf26' });

  const shown = [
    mock.addEvent(
      WORK,
      meeting({
        startsIn: slot(0),
        durationMinutes: 45,
        title: 'Design review',
        attachments: [attachment('Design review notes'), attachment('Checkout redesign', 'presentation')],
      }),
    ),
    mock.addEvent(
      WORK,
      meeting({ startsIn: slot(2), title: 'Customer call · Northwind', meetingUrl: 'https://acme.zoom.us/j/5551234567' }),
      TEAM,
    ),
    mock.addEvent(
      WORK,
      meeting({
        startsIn: slot(3),
        title: 'Vendor pitch',
        rsvp: 'needsAction',
        meetingUrl: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0',
      }),
    ),
    mock.addEvent(WORK, meeting({ startsIn: slot(4), title: 'All-hands rehearsal', rsvp: 'declined' })),
    mock.addEvent(
      HOME,
      meeting({ startsIn: slot(6), title: 'Call with Grandma', rsvp: 'organizer', meetingUrl: 'https://facetime.apple.com/join#v=1' }),
      FAMILY,
    ),
    mock.addEvent(HOME, meeting({ startsIn: tomorrowAt(10), title: 'Book club', meetingUrl: 'https://meet.jit.si/AnaBookClub' })),
  ];

  const options = await connect(ext, mock, WORK);
  await connect(ext, mock, HOME);

  const popup = await openPopup(ext);
  await expect(popup.getByTestId('event-title')).toHaveCount(shown.length);
  await shoot(popup, 'popup', 380);

  await options.bringToFront();
  await shoot(options, 'options', 820, '#settings-fields > .card');
});
