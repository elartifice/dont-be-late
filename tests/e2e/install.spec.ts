/**
 * The first minutes after installing: what opens by itself, and what the popup
 * and options pages say before any account is connected.
 */
import { EXTENSION_REDIRECT_URI, expect, test } from './fixtures';
import { openPopup } from './helpers';

test('installing opens the options page by itself, ready for the first account', async ({ ext, mock }) => {
  const options = ext.installPage;
  expect(options, 'the extension should open its options page on install').toBeDefined();
  if (!options) return;

  await expect(options.getByTestId('options-root')).toHaveAttribute('data-state', 'ready');
  await expect(options.getByTestId('setup-card')).toHaveCount(0);
  await expect(options.getByTestId('add-account')).toBeEnabled();
  await expect(options.getByTestId('accounts-empty')).toContainText('No accounts yet');
  await expect(options.getByTestId('account')).toHaveCount(0);

  await expect(options.getByTestId('diag-version')).toHaveText('1.0.0');
  await expect(options.getByTestId('diag-client')).toHaveText('test-client-…');
  await expect(options.getByTestId('diag-redirect-uri')).toHaveText(EXTENSION_REDIRECT_URI);

  const optionTabs = (await ext.tabs()).filter((tab) => tab.url.endsWith('/options.html'));
  expect(optionTabs).toHaveLength(1);
  // With no account there is nobody to ask Google about.
  expect(mock.requests()).toEqual([]);
  expect(ext.externalRequests()).toEqual([]);
});

test('the popup of a fresh install leads to the options page', async ({ ext }) => {
  const popup = await openPopup(ext);
  await expect(popup.getByTestId('popup-root')).toHaveAttribute('data-state', 'no-accounts');
  await expect(popup.getByTestId('status-line')).toHaveText('No account connected');
  await expect(popup.getByTestId('event-list')).toHaveCount(0);
  await expect(popup.getByTestId('empty-state')).toHaveCount(0);
  await expect(popup.getByTestId('banner-reconnect')).toHaveCount(0);
  await expect(popup.getByTestId('pause-label')).toHaveCount(0);

  await popup.getByTestId('connect-button').click();
  await expect
    .poll(async () => (await ext.tabs()).filter((tab) => tab.url.endsWith('/options.html')).map((tab) => tab.active))
    .toEqual([true]);
});

test('the worker arms its minute tick and leaves the badge empty', async ({ ext }) => {
  await expect.poll(async () => (await ext.alarms()).map((alarm) => [alarm.name, alarm.periodInMinutes])).toEqual([['tick', 1]]);
  const badge = await ext.badge();
  expect(badge.text).toBe('');
  expect(badge.title).toBe("Don't Be Late: connect a Google account to get started");

  const stored = await ext.storage();
  expect(stored.accounts ?? []).toEqual([]);
  expect(stored.tokens ?? {}).toEqual({});
});

test.describe('before the Google OAuth client is set up', () => {
  test.use({ oauthClient: 'missing' });

  test('the options page explains the one-time setup and offers no sign-in', async ({ ext, mock }) => {
    const options = ext.installPage ?? (await ext.openOptions());
    await expect(options.getByTestId('options-root')).toHaveAttribute('data-state', 'unconfigured');
    const card = options.getByTestId('setup-card');
    await expect(card).toContainText('Finish setup: add a Google OAuth client');
    await expect(card.getByTestId('redirect-uri')).toHaveText(EXTENSION_REDIRECT_URI);
    await expect(card).toContainText('.env');
    await expect(card).toContainText('npm run build');
    await expect(options.getByTestId('add-account')).toBeDisabled();
    await expect(options.getByTestId('accounts-empty')).toContainText('Finish the setup above');
    await expect(options.getByTestId('diag-client')).toHaveText('Not set up');

    // The address to register at Google can be copied (into a stand-in: the real clipboard is the user's).
    await options.evaluate(() => {
      navigator.clipboard.writeText = (text: string) => {
        document.body.dataset.copied = text;
        return Promise.resolve();
      };
    });
    await card.getByTestId('copy-redirect-uri').click();
    await expect(card.getByTestId('copy-redirect-uri')).toHaveText('Copied');
    expect(await options.evaluate(() => document.body.dataset.copied)).toBe(EXTENSION_REDIRECT_URI);
    await expect(options.getByTestId('diag-redirect-uri')).toHaveText(EXTENSION_REDIRECT_URI);

    // Even asked directly, the worker refuses instead of sending the user to a broken Google page.
    await expect(ext.send({ type: 'addAccount' })).rejects.toThrow('The Google OAuth client is not set up yet.');
    expect(mock.requests()).toEqual([]);
  });

  test('the popup points to the setup instead of an empty meeting list', async ({ ext }) => {
    const popup = await openPopup(ext);
    await expect(popup.getByTestId('popup-root')).toHaveAttribute('data-state', 'unconfigured');
    await expect(popup.getByTestId('status-line')).toHaveText('Setup needed');
    await expect(popup.getByTestId('setup-state')).toContainText('One-time setup needed');
    await expect(popup.getByTestId('connect-state')).toHaveCount(0);
    await expect(popup.getByTestId('empty-state')).toHaveCount(0);

    await popup.getByTestId('setup-button').click();
    await expect
      .poll(async () => (await ext.tabs()).filter((tab) => tab.url.endsWith('/options.html')).map((tab) => tab.active))
      .toEqual([true]);
  });
});
