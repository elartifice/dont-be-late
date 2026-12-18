import { providerLabel } from '../core/links';
import { formatRange } from '../core/time';
import type { MeetingEvent } from '../shared/types';

const OPEN_PREFIX = 'open|';
const HEADSUP_PREFIX = 'headsup|';
const ICON_PATH = 'icons/icon128.png';
const MINUTE = 60_000;

/** Order of the heads-up buttons, as onButtonClicked reports them. */
export const HEADSUP_BUTTON_JOIN = 0;
export const HEADSUP_BUTTON_SKIP = 1;

export interface NotificationTarget {
  kind: 'open' | 'headsup';
  /** MeetingEvent.key of the meeting the notification is about. */
  key: string;
}

export function parseNotificationId(id: string): NotificationTarget | undefined {
  if (id.startsWith(OPEN_PREFIX)) return { kind: 'open', key: id.slice(OPEN_PREFIX.length) };
  if (id.startsWith(HEADSUP_PREFIX)) return { kind: 'headsup', key: id.slice(HEADSUP_PREFIX.length) };
  return undefined;
}

/** The typings only describe the callback form, so it is wrapped here once. */
function create(id: string, options: chrome.notifications.NotificationOptions<true>): Promise<void> {
  return new Promise((resolve, reject) => {
    chrome.notifications.create(id, options, () => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message ?? 'The notification could not be shown.'));
      else resolve();
    });
  });
}

export function clearNotification(id: string): Promise<void> {
  return new Promise((resolve) => {
    chrome.notifications.clear(id, () => {
      // Reading lastError marks it as handled; a notification that is already gone is fine.
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

export function clearHeadsUp(key: string): Promise<void> {
  return clearNotification(`${HEADSUP_PREFIX}${key}`);
}

function summary(event: MeetingEvent): string {
  return `${formatRange(event.startMs, event.endMs)} · ${providerLabel(event.provider)}`;
}

// ---------------------------------------------------------------------------
// "Joining" notification
// ---------------------------------------------------------------------------

/**
 * Which tab a "Joining" notification belongs to. Kept in session storage, one
 * key per meeting, because the click can arrive after the worker was restarted.
 */
function tabStorageKey(key: string): string {
  return `openedTab|${key}`;
}

export async function openedTabId(key: string): Promise<number | undefined> {
  const storageKey = tabStorageKey(key);
  const stored = await chrome.storage.session.get(storageKey);
  const tabId: unknown = stored[storageKey];
  return typeof tabId === 'number' ? tabId : undefined;
}

export function forgetOpenedTab(key: string): Promise<void> {
  return chrome.storage.session.remove(tabStorageKey(key));
}

export async function notifyOpened(event: MeetingEvent, docCount: number, tabId: number | undefined): Promise<void> {
  if (tabId !== undefined) await chrome.storage.session.set({ [tabStorageKey(event.key)]: tabId });
  const docs = docCount === 0 ? '' : ` · ${docCount} ${docCount === 1 ? 'document' : 'documents'}`;
  await create(`${OPEN_PREFIX}${event.key}`, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL(ICON_PATH),
    title: `Joining: ${event.title}`,
    message: `${summary(event)}${docs}`,
  });
}

// ---------------------------------------------------------------------------
// Heads-up notification
// ---------------------------------------------------------------------------

export function notifyHeadsUp(event: MeetingEvent, now: number): Promise<void> {
  const minutes = Math.max(1, Math.round((event.startMs - now) / MINUTE));
  return create(`${HEADSUP_PREFIX}${event.key}`, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL(ICON_PATH),
    title: `${event.title} in ${minutes} min`,
    message: summary(event),
    buttons: [{ title: 'Join now' }, { title: 'Skip this one' }],
  });
}
