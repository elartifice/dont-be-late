/**
 * The toolbar badge: a countdown to the next meeting that will open, and the
 * two states that outrank it.
 */
import { expect, meeting, test } from './fixtures';
import { ANA, clock, connect, openPopup, setSetting, startOf } from './helpers';

const INDIGO = '#4F46E5';
const AMBER = '#E37400';
const RED = '#D93025';
const GREY = '#5F6368';

test('counts down to the next meeting that will open, warmer as it gets close', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  const options = await connect(ext, mock, ANA);
  // Opening at the start, so that a meeting under a minute away is still waiting.
  await setSetting(ext, options, 'leadMinutes', 0);
  expect(await ext.badge()).toMatchObject({ text: '', title: "Don't Be Late: nothing to open in the next 24 hours" });

  const far = mock.addEvent(ANA, meeting({ startsIn: 90 * 60, title: 'Far' }));
  await ext.dbl.syncAll();
  expect(await ext.badge()).toMatchObject({
    text: '',
    title: `Don't Be Late: Far in 1 h 30 min (${clock(startOf(far))})`,
  });

  // A declined meeting sooner than the next real one does not count.
  mock.addEvent(ANA, meeting({ startsIn: 10 * 60, title: 'Declined', rsvp: 'declined' }));
  const later = mock.addEvent(ANA, meeting({ startsIn: 40 * 60, title: 'Later' }));
  await ext.dbl.syncAll();
  expect(await ext.badge()).toEqual({
    text: '40m',
    color: INDIGO,
    title: `Don't Be Late: Later in 40 min (${clock(startOf(later))})`,
  });

  mock.addEvent(ANA, meeting({ startsIn: 4 * 60, title: 'Soon' }));
  await ext.dbl.syncAll();
  expect(await ext.badge()).toMatchObject({ text: '4m', color: AMBER });

  mock.addEvent(ANA, meeting({ startsIn: 45, title: 'Any moment' }));
  await ext.dbl.syncAll();
  expect(await ext.badge()).toMatchObject({ text: '1m', color: RED, title: expect.stringContaining('Any moment in under a minute') });
});

test('moves on to the following meeting once one has been opened', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  mock.addEvent(ANA, meeting({ startsIn: 20, title: 'Now' }));
  mock.addEvent(ANA, meeting({ startsIn: 25 * 60, title: 'Next' }));
  await connect(ext, mock, ANA);
  expect(await ext.badge()).toMatchObject({ text: '25m', color: INDIGO, title: expect.stringContaining('Next in 25 min') });
});

test('a pause outranks the countdown, and an account to reconnect outranks the pause', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  mock.addEvent(ANA, meeting({ startsIn: 30 * 60, title: 'Later' }));
  await connect(ext, mock, ANA);
  expect((await ext.badge()).text).toBe('30m');

  const popup = await openPopup(ext);
  await popup.getByTestId('pause-button').click();
  await popup.getByTestId('pause-forever').click();
  await expect(popup.getByTestId('pause-label')).toHaveText('Paused');
  expect(await ext.badge()).toEqual({
    text: 'II',
    color: GREY,
    title: "Don't Be Late: Paused. Meetings will not open by themselves.",
  });

  mock.revokeAccount(ANA);
  await ext.dbl.syncAll();
  expect(await ext.badge()).toMatchObject({ text: '!', color: RED });

  // Signing in again leaves the pause as the user set it.
  mock.queueLogin(ANA);
  const options = await ext.openOptions();
  await options.getByTestId('account-reconnect').click();
  await expect(options.getByTestId('account')).toHaveAttribute('data-status', 'ok');
  expect(await ext.badge()).toMatchObject({ text: 'II', color: GREY });

  await popup.getByTestId('resume-button').click();
  await expect(popup.getByTestId('pause-strip')).toHaveCount(0);
  expect(await ext.badge()).toMatchObject({ text: '30m', color: INDIGO });
});

test('two accounts to reconnect are counted in the tooltip', async ({ ext, mock }) => {
  mock.addAccount(ANA);
  mock.addAccount('ben@example.com');
  await connect(ext, mock, ANA);
  await connect(ext, mock, 'ben@example.com');
  mock.revokeAccount(ANA);
  mock.revokeAccount('ben@example.com');
  await ext.dbl.syncAll();

  expect(await ext.badge()).toEqual({
    text: '!',
    color: RED,
    title: "Don't Be Late: 2 accounts need reconnecting. Open the options to fix it.",
  });
  const popup = await openPopup(ext);
  await expect(popup.getByTestId('banner-reconnect')).toBeVisible();
  await expect(popup.getByTestId('empty-state')).toContainText('Your calendars could not be read');
});
