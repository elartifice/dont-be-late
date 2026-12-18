/**
 * The options page below the accounts: settings, the test meeting, and the
 * diagnostics a bug report would be written from.
 */
import type { Settings } from '../../src/shared/types';
import { EXTENSION_REDIRECT_URI, TEST_CLIENT_ID, TEST_CLIENT_SECRET, eventKey, expect, meeting, test } from './fixtures';
import { ANA, clock, connect, eventRow, openPopup, setSetting, startOf, webTabs } from './helpers';

/** The defaults the brief promises a new user. */
const DEFAULTS: Settings = {
  leadMinutes: 1,
  lateJoinMinutes: 10,
  openTarget: 'tab',
  openAttachments: true,
  openDescriptionDocs: true,
  useAuthUser: true,
  includeTentative: true,
  includeUnanswered: false,
  holdWhileLocked: true,
  notifyOnOpen: true,
  headsUpMinutes: 0,
};

const CHANGED: Settings = {
  leadMinutes: 5,
  lateJoinMinutes: 30,
  openTarget: 'window',
  openAttachments: false,
  openDescriptionDocs: false,
  useAuthUser: false,
  includeTentative: false,
  includeUnanswered: true,
  holdWhileLocked: false,
  notifyOnOpen: false,
  headsUpMinutes: 15,
};

test('every setting starts at its default, is saved as soon as it is changed, and survives a reload', async ({ ext }) => {
  const options = await ext.openOptions();
  await expect(options.getByTestId('options-root')).toHaveAttribute('data-state', 'ready');
  const shown = (): Promise<Record<string, string | boolean>> =>
    options.locator('[id^="setting-"]').evaluateAll((controls) =>
      Object.fromEntries(
        controls.map((control) => [
          control.id.replace('setting-', ''),
          control instanceof HTMLInputElement ? control.checked : (control as HTMLSelectElement).value,
        ]),
      ),
    );
  const asShown = (settings: Settings): Record<string, string | boolean> =>
    Object.fromEntries(Object.entries(settings).map(([key, value]) => [key, typeof value === 'boolean' ? value : String(value)]));

  expect(await shown()).toEqual(asShown(DEFAULTS));
  await expect(options.getByTestId('saved-indicator')).not.toHaveClass(/is-visible/);

  const saved = options.getByTestId('saved-indicator');
  for (const key of Object.keys(CHANGED) as Array<keyof Settings>) {
    await setSetting(ext, options, key, CHANGED[key]);
    await expect(saved).toHaveClass(/is-visible/);
    await expect(saved).toHaveText('Saved');
  }
  expect((await ext.storage()).settings).toEqual(CHANGED);
  // The pill goes away again by itself.
  await expect(saved).not.toHaveClass(/is-visible/);

  await options.reload();
  await expect(options.getByTestId('options-root')).toHaveAttribute('data-state', 'ready');
  expect(await shown()).toEqual(asShown(CHANGED));
});

test('every setting comes with an explanation', async ({ ext }) => {
  const options = await ext.openOptions();
  for (const key of Object.keys(DEFAULTS)) {
    const control = options.locator(`#setting-${key}`);
    const helpId = await control.getAttribute('aria-describedby');
    expect(helpId, `setting-${key} should point at its help text`).toBeTruthy();
    await expect(options.locator(`#${helpId}`)).not.toBeEmpty();
  }
});

test('a value outside the offered choices is not stored', async ({ ext }) => {
  await ext.openOptions();
  // 7 minutes is not among the lead-time choices, and "sideways" is not a place to open things.
  const view = await ext.send({
    type: 'updateSettings',
    patch: { leadMinutes: 7, openTarget: 'sideways', notifyOnOpen: 'yes', lateJoinMinutes: 5 } as unknown as Partial<Settings>,
  });
  expect(view.settings).toEqual({ ...DEFAULTS, lateJoinMinutes: 5 });
});

test('the lead time moves the moment a meeting opens', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  const event = mock.addEvent(ANA, meeting({ startsIn: 1800, title: 'Lead time' }));
  const key = eventKey(event);
  const options = await connect(ext, mock, ANA);
  const popup = await openPopup(ext);
  const row = eventRow(popup, key);
  const openAlarm = async (): Promise<number | undefined> =>
    (await ext.alarms()).find((alarm) => alarm.name === `open|${key}`)?.scheduledTime;

  expect(await openAlarm()).toBe(startOf(event) - 60_000);
  await expect(row).toContainText(`Opens by itself at ${clock(startOf(event) - 60_000)}`);

  await setSetting(ext, options, 'leadMinutes', 10);
  expect(await openAlarm()).toBe(startOf(event) - 10 * 60_000);
  await expect(row).toContainText(`Opens by itself at ${clock(startOf(event) - 10 * 60_000)}`);

  await setSetting(ext, options, 'leadMinutes', 0);
  expect(await openAlarm()).toBe(startOf(event));
  await expect(row).toContainText(`Opens by itself at ${clock(startOf(event))}`);
});

test('with no lead time a meeting opens when it starts, not before', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  const options = await connect(ext, mock, ANA);
  await setSetting(ext, options, 'leadMinutes', 0);
  const event = mock.addEvent(ANA, meeting({ startsIn: 4, title: 'On the dot' }));
  await ext.dbl.syncAll();
  expect(await webTabs(ext)).toEqual([]);

  await ext.waitForTab('meet.google.com');
  await ext.dbl.runScheduler();
  const at = (await ext.storage()).handled?.[eventKey(event)]?.at ?? 0;
  expect(at).toBeGreaterThanOrEqual(startOf(event));
  expect(at).toBeLessThan(startOf(event) + 2_000);
});

test('"Send a test meeting" plants a meeting that opens the bundled pages, even with no account', async ({ ext }) => {
  const options = await ext.openOptions();
  const before = Date.now();
  await options.getByTestId('test-meeting').click();
  await expect(options.getByTestId('test-meeting-note')).toHaveText('A test meeting will open in about 15 seconds.');

  // Due fifteen seconds from the click, whatever the lead time is.
  const alarm = (await ext.alarms()).find((entry) => entry.name.startsWith('open|test-'));
  expect(alarm?.scheduledTime).toBeGreaterThanOrEqual(before + 15_000);
  expect(alarm?.scheduledTime).toBeLessThan(before + 17_000);

  const popup = await openPopup(ext);
  await expect(popup.getByTestId('popup-root')).toHaveAttribute('data-state', 'no-accounts');
  const row = popup.getByTestId('event');
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute('data-will-open', 'true');
  await expect(row.getByTestId('event-title')).toHaveText('Test meeting');
  await expect(row.getByTestId('event-account')).toHaveText('Test');
  await expect(row.getByTestId('event-provider')).toHaveText('Video call');
  await expect(row.getByTestId('event-doc')).toHaveText('Sample attached document');
  expect((await ext.badge()).text).toBe('2m');

  // Not waiting out the fifteen seconds here: joining goes down the same opening path.
  await row.getByTestId('event-join').click();
  const meetingPage = await ext.waitForTab('/test-meeting.html');
  const docPage = await ext.waitForTab('/test-doc.html');
  await expect(meetingPage).toHaveTitle("Test meeting · Don't Be Late");
  await expect(docPage).toHaveTitle("Sample document · Don't Be Late");
  const opened = (await ext.tabs()).filter((tab) => /test-(meeting|doc)\.html$/.test(tab.url));
  expect(opened.map((tab) => [tab.url.split('/').at(-1), tab.active])).toEqual([
    ['test-meeting.html', true],
    ['test-doc.html', false],
  ]);
  expect(ext.externalRequests()).toEqual([]);
  expect((await ext.notifications()).map((notification) => notification.title)).toEqual(['Joining: Test meeting']);
});

test('a test meeting survives the syncs that happen before it opens', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  const options = await connect(ext, mock, ANA);
  await options.getByTestId('test-meeting').click();
  await expect(options.getByTestId('test-meeting-note')).toBeVisible();
  await ext.dbl.syncAll();
  await options.getByTestId('sync-now').click();

  const popup = await openPopup(ext);
  await expect(popup.getByTestId('event-title')).toHaveText(['Test meeting']);
  expect((await ext.alarms()).filter((alarm) => alarm.name.startsWith('open|test-'))).toHaveLength(1);
});

test('copied diagnostics describe the setup without giving any secret away', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  mock.addEvent(ANA, meeting({ startsIn: 20, title: 'In the log' }));
  const options = await connect(ext, mock, ANA);
  // The real clipboard belongs to whoever is sitting at this desk.
  await options.evaluate(() => {
    navigator.clipboard.writeText = (text: string) => {
      document.body.dataset.copied = text;
      return Promise.resolve();
    };
  });
  await options.getByTestId('log-refresh').click();
  await expect(options.getByTestId('log-entry').first()).toBeVisible();
  await options.getByTestId('copy-diagnostics').click();
  await expect(options.getByTestId('copy-diagnostics')).toHaveText('Copied');
  const copied = (await options.evaluate(() => document.body.dataset.copied)) ?? '';

  expect(copied.split('\n')[0]).toBe("Don't Be Late 1.0.0 diagnostics");
  expect(copied).toContain('OAuth client: test-client-…');
  expect(copied).toContain(`Redirect URI: ${EXTENSION_REDIRECT_URI}`);
  expect(copied).toContain('Accounts (1)');
  expect(copied).toMatch(new RegExp(`  ${ANA}: ok, last sync \\d{4}-.*, 1 of 1 calendars watched`));
  expect(copied).toContain('  leadMinutes: 1');
  expect(copied).toContain('Opened "In the log"');

  const [record] = Object.values((await ext.storage()).tokens ?? {});
  const exchange = mock.requests({ path: '/token' })[0]?.form;
  const secrets = [record?.accessToken, record?.refreshToken, exchange?.code, exchange?.code_verifier, TEST_CLIENT_SECRET, TEST_CLIENT_ID];
  for (const secret of secrets) {
    expect(secret).toBeTruthy();
    expect(copied).not.toContain(secret);
  }
  await expect(options.getByTestId('copy-diagnostics')).toHaveText('Copy diagnostics');
});

test('diagnostics show the last sync and the activity log, newest first', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Logged meeting' }));
  const options = await connect(ext, mock, ANA);

  await expect(options.getByTestId('diag-last-sync')).toHaveText(/^just now \(\d{1,2}:\d{2} [AP]M\)$/);
  await options.getByTestId('log-refresh').click();
  const entries = options.getByTestId('log-entry');
  await expect(entries.first()).toContainText('Opened "Logged meeting"');
  const lines = await entries.allTextContents();
  const position = (text: string): number => lines.findIndex((line) => line.includes(text));
  expect(position('Opened "Logged meeting"')).toBeLessThan(position('Synced 1 account'));
  expect(position('Synced 1 account')).toBeLessThan(position(`Account connected ${ANA}`));
  await expect(entries.first()).toHaveAttribute('data-level', 'info');

  // A failure shows up in both places.
  mock.setOutage('http');
  await options.getByTestId('sync-now').click();
  await expect(options.getByTestId('diag-last-sync')).toContainText('failed: Google Calendar answered with an error (HTTP 503');
  await options.getByTestId('log-refresh').click();
  await expect(entries.first()).toHaveAttribute('data-level', 'warn');
  await expect(entries.first()).toContainText('could not be read');
});
