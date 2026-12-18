import { sameMeeting } from '../core/links';
import { mergeBuckets } from '../core/merge';
import { joinUrl, selectDocs } from '../core/policy';
import { load } from '../shared/storage';
import type { MeetingEvent, Settings } from '../shared/types';
import { describe } from './errors';
import * as log from './log';
import { notifyOpened, openedTabId } from './notifications';

export interface OpenResult {
  /** True when a tab already showed the meeting, so it was focused and nothing was opened. */
  alreadyOpen: boolean;
  docCount: number;
}

// ---------------------------------------------------------------------------
// Finding and focusing
// ---------------------------------------------------------------------------

async function findMeetingTab(meetingUrl: string): Promise<chrome.tabs.Tab | undefined> {
  try {
    const tabs = await chrome.tabs.query({});
    // A tab that is still loading only carries pendingUrl.
    return tabs.find((tab) =>
      [tab.url, tab.pendingUrl].some((url) => url !== undefined && sameMeeting(url, meetingUrl)),
    );
  } catch {
    // Not being able to look is no reason not to open.
    return undefined;
  }
}

/**
 * windows.update is used for both steps because, unlike windows.get, it finds
 * every kind of window: a meeting can already be open in an installed web app.
 */
async function focusWindow(windowId: number): Promise<void> {
  const win = await chrome.windows.update(windowId, { focused: true });
  // Focusing alone does not bring a minimized window back on every platform.
  if (win?.state === 'minimized') await chrome.windows.update(windowId, { state: 'normal', focused: true });
}

/** Returns false when the tab or its window is gone. */
async function focusTab(tab: chrome.tabs.Tab): Promise<boolean> {
  if (tab.id === undefined) return false;
  try {
    await chrome.tabs.update(tab.id, { active: true });
    await focusWindow(tab.windowId);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Opening
// ---------------------------------------------------------------------------

async function openInNewWindow(url: string, docs: string[]): Promise<chrome.tabs.Tab | undefined> {
  // The first URL becomes the active tab of the new window.
  const win = await chrome.windows.create({ url: [url, ...docs], focused: true });
  return win?.tabs?.[0];
}

/**
 * The window the user last worked in. Chrome rejects when no window is open at
 * all, which is an everyday state on macOS. Incognito windows are left out:
 * the user's Google sign-ins do not exist there.
 */
async function lastNormalWindow(): Promise<chrome.windows.Window | undefined> {
  const usable = (win: chrome.windows.Window | undefined): win is chrome.windows.Window =>
    win !== undefined && win.type === 'normal' && !win.incognito && win.id !== undefined;
  try {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    if (usable(win)) return win;
  } catch {
    // Fall through to looking at every window.
  }
  try {
    const all = await chrome.windows.getAll({ windowTypes: ['normal'] });
    return all.find((win) => usable(win) && win.focused) ?? all.find(usable);
  } catch {
    return undefined;
  }
}

async function addDocTabs(windowId: number, afterIndex: number, docs: string[]): Promise<void> {
  for (const [offset, url] of docs.entries()) {
    try {
      await chrome.tabs.create({ windowId, url, active: false, index: afterIndex + 1 + offset });
    } catch (err) {
      log.warn('Could not open a document tab', describe(err));
    }
  }
}

async function openInLastWindow(url: string, docs: string[]): Promise<chrome.tabs.Tab | undefined> {
  const win = await lastNormalWindow();
  if (win?.id === undefined) return openInNewWindow(url, docs);

  let meetingTab: chrome.tabs.Tab;
  try {
    meetingTab = await chrome.tabs.create({ windowId: win.id, url, active: true });
  } catch {
    // The window closed in the meantime, or does not take tabs.
    return openInNewWindow(url, docs);
  }
  // The meeting is open from here on. Nothing below may fail the whole open,
  // or the scheduler would retry and open the meeting a second time.
  await addDocTabs(win.id, meetingTab.index, docs);
  try {
    await focusWindow(win.id);
  } catch (err) {
    log.warn('Could not bring the browser window to the front', describe(err));
  }
  return meetingTab;
}

async function open(event: MeetingEvent, settings: Settings): Promise<OpenResult> {
  const url = joinUrl(event, settings);
  if (!url || !event.meetingUrl) throw new Error('This event has no video link.');

  const existing = await findMeetingTab(event.meetingUrl);
  if (existing && (await focusTab(existing))) return { alreadyOpen: true, docCount: 0 };

  const docs = selectDocs(event, settings).map((doc) => doc.url);
  const tab = settings.openTarget === 'window' ? await openInNewWindow(url, docs) : await openInLastWindow(url, docs);

  if (settings.notifyOnOpen) {
    try {
      await notifyOpened(event, docs.length, tab?.id);
    } catch (err) {
      log.warn('Could not show the "Joining" notification', describe(err));
    }
  }
  return { alreadyOpen: false, docCount: docs.length };
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * Opens the meeting link and its documents. Calls run one after another, so
 * that when two requests for the same meeting arrive together (the scheduler
 * and a click on "Join"), the second one finds the tab the first one created.
 * Throws only if the meeting itself could not be opened.
 */
export function openMeeting(event: MeetingEvent, settings: Settings): Promise<OpenResult> {
  const run = queue.then(() => open(event, settings));
  queue = run.catch(() => undefined);
  return run;
}

/** For a click on the "Joining" notification. */
export async function focusOpenedMeeting(key: string): Promise<void> {
  const tabId = await openedTabId(key);
  if (tabId !== undefined) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (tab && (await focusTab(tab))) return;
  }
  // The remembered tab is gone, or the browser was restarted: look for the meeting by URL.
  const { accounts, buckets } = await load('accounts', 'buckets');
  const meetingUrl = mergeBuckets(Object.values(buckets), accounts).find((event) => event.key === key)?.meetingUrl;
  const tab = meetingUrl ? await findMeetingTab(meetingUrl) : undefined;
  if (tab) await focusTab(tab);
}
