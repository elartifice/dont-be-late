/**
 * Steps and locators the specs share. The steps go through the real popup and
 * options pages, the way a user would; the one that does not (ageLastSync)
 * says so.
 */
import type { Locator, Page } from '@playwright/test';
import type { GCalEvent, Settings } from '../../src/shared/types';
import { expect } from './fixtures';
import type { ExtensionHarness, MockGoogle, TabInfo } from './fixtures';

export const ANA = 'ana@example.com';
export const BEN = 'ben@example.com';

export function accountCard(options: Page, email: string): Locator {
  return options.locator(`[data-testid="account"][data-email="${email}"]`);
}

export function calendarRow(options: Page, email: string, calendarId: string): Locator {
  return accountCard(options, email).locator(`[data-testid="calendar"][data-calendar-id="${calendarId}"]`);
}

export function eventRow(popup: Page, key: string): Locator {
  return popup.locator(`[data-testid="event"][data-key="${key}"]`);
}

/**
 * Adds an account through the options page and waits until the worker has
 * answered, which it does after the first sync and the scheduler run behind it.
 */
export async function connect(ext: ExtensionHarness, mock: MockGoogle, email: string): Promise<Page> {
  mock.queueLogin(email);
  const options = await ext.openOptions();
  const add = options.getByTestId('add-account');
  await add.click();
  await expect(accountCard(options, email)).toHaveAttribute('data-status', 'ok');
  await expect(add).not.toHaveAttribute('aria-busy', 'true');
  return options;
}

/** Opens the popup and waits for its first render. */
export async function openPopup(ext: ExtensionHarness): Promise<Page> {
  const popup = await ext.openPopup();
  await expect(popup.getByTestId('popup-root')).not.toHaveAttribute('data-state', 'loading');
  return popup;
}

/**
 * Changes one setting with its control on the options page. Returns once the
 * worker has stored it and has finished the scheduler run that follows.
 */
export async function setSetting<K extends keyof Settings>(
  ext: ExtensionHarness,
  options: Page,
  key: K,
  value: Settings[K],
): Promise<void> {
  const control = options.locator(`#setting-${key}`);
  if (typeof value === 'boolean') await control.setChecked(value);
  else await control.selectOption(String(value));
  await expect.poll(async () => (await ext.storage()).settings?.[key]).toBe(value);
  await ext.dbl.runScheduler();
}

/** Tabs showing web pages (the stubbed meeting and document hosts), in tab-strip order. */
export async function webTabs(ext: ExtensionHarness): Promise<TabInfo[]> {
  return (await ext.tabs()).filter((tab) => tab.url.startsWith('https://'));
}

/** How often a tab navigated to this exact address: the proof that something opened once, not twice. */
export function navigationsTo(ext: ExtensionHarness, url: string): number {
  return ext.externalRequests().filter((request) => request.resourceType === 'Document' && request.url === url).length;
}

/** The address a Google link gets when it is opened as a given account. */
export function asAccount(url: string, email: string): string {
  const out = new URL(url);
  out.searchParams.set('authuser', email);
  return out.toString();
}

/** The video link of an event built with meeting(). */
export function linkOf(event: GCalEvent): string {
  const link = event.conferenceData?.entryPoints?.find((entry) => entry.entryPointType === 'video')?.uri;
  if (!link) throw new Error(`Event "${event.summary ?? event.id ?? ''}" has no video link`);
  return link;
}

export function startOf(event: GCalEvent): number {
  return Date.parse(event.start?.dateTime ?? '');
}

/** The addresses of the web tabs, in tab-strip order. */
export async function webUrls(ext: ExtensionHarness): Promise<string[]> {
  return (await webTabs(ext)).map((tab) => tab.url);
}

/** A real pause, for the few tests that have to let the clock reach a meeting. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Makes the stored time of the last sync look older, as if that much time had
 * passed. Written straight into the extension's storage: there is no clock to
 * turn, and no test can wait six minutes.
 */
export async function ageLastSync(ext: ExtensionHarness, minutes: number): Promise<void> {
  const worker = await ext.worker();
  await worker.evaluate(async (ms) => {
    const { sync } = await chrome.storage.local.get('sync');
    await chrome.storage.local.set({ sync: { ...sync, lastSyncAt: Date.now() - ms } });
  }, minutes * 60_000);
}

/**
 * Makes the cached events, and the last sync with them, look that much older:
 * what a computer finds after a night asleep.
 */
export async function ageEvents(ext: ExtensionHarness, minutes: number): Promise<void> {
  const worker = await ext.worker();
  await worker.evaluate(async (ms) => {
    const { buckets = {}, sync } = await chrome.storage.local.get(['buckets', 'sync']);
    for (const bucket of Object.values(buckets as Record<string, { fetchedAt: number }>)) bucket.fetchedAt -= ms;
    await chrome.storage.local.set({ buckets, sync: { ...sync, lastSyncAt: Date.now() - ms } });
  }, minutes * 60_000);
}

/** A time of day the way the extension prints it for en-US, e.g. "7:05 PM". */
export function clock(ms: number): string {
  const date = new Date(ms);
  const hours = date.getHours();
  return `${hours % 12 || 12}:${String(date.getMinutes()).padStart(2, '0')} ${hours < 12 ? 'AM' : 'PM'}`;
}
