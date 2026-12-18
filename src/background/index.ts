/**
 * Service worker entry point: listener registration and routing, nothing else.
 *
 * Chrome starts this script whenever an event arrives and kills it after about
 * 30 seconds of quiet. Every listener is therefore registered synchronously
 * below, before anything asynchronous happens, or the event that woke the
 * worker would be lost.
 */
import { CONFIG } from '../shared/config';
import { ALARM_HEADSUP_PREFIX, ALARM_OPEN_PREFIX, ALARM_TICK } from '../shared/constants';
import type { LogEntry, Request, Response as Reply, ViewState } from '../shared/types';
import { setCalendarEnabled, setOverride, setPause, testMeeting, updateSettings } from './actions';
import { addAccount, reconnectAccount, removeAccount } from './auth';
import { describe } from './errors';
import { onBrowserStart, onInstalled, onWorkerStart, runDue, tick } from './lifecycle';
import * as log from './log';
import {
  HEADSUP_BUTTON_JOIN,
  HEADSUP_BUTTON_SKIP,
  clearNotification,
  forgetOpenedTab,
  parseNotificationId,
} from './notifications';
import { focusOpenedMeeting } from './opener';
import { parseRequest } from './requests';
import { openNow, runScheduler, setTimerRunner } from './scheduler';
import { syncAll, syncFresh } from './sync';
import { buildView } from './view';

/** Starts background work from an event listener; a failure is logged, never left unhandled. */
function run(what: string, work: () => Promise<void>): void {
  work().catch((err: unknown) => log.error(`${what} failed`, describe(err)));
}

// ---------------------------------------------------------------------------
// Messages from the popup and the options page
// ---------------------------------------------------------------------------

async function route(request: Request): Promise<ViewState | LogEntry[]> {
  switch (request.type) {
    case 'getLog':
      return log.readLog();
    case 'getState':
      break;
    case 'addAccount':
      await addAccount();
      await syncFresh();
      break;
    case 'reconnectAccount':
      await reconnectAccount(request.accountId);
      await syncFresh();
      break;
    case 'removeAccount':
      await removeAccount(request.accountId);
      await runScheduler();
      break;
    case 'setCalendarEnabled':
      await setCalendarEnabled(request.accountId, request.calendarId, request.enabled);
      break;
    case 'updateSettings':
      await updateSettings(request.patch);
      break;
    case 'syncNow':
      await syncAll();
      break;
    case 'setPause':
      await setPause(request.until);
      break;
    case 'setOverride':
      await setOverride(request.eventKey, request.override);
      break;
    case 'openNow':
      await openNow(request.eventKey);
      break;
    case 'testMeeting':
      await testMeeting();
      break;
  }
  return buildView();
}

/** Always resolves with the envelope: a UI page never sees a thrown error. */
async function answer(message: unknown): Promise<Reply> {
  try {
    return { ok: true, data: await route(parseRequest(message)) };
  } catch (err) {
    log.warn('A request could not be completed', describe(err));
    return { ok: false, error: describe(err) };
  }
}

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse: (reply: Reply) => void) => {
  if (sender.id !== chrome.runtime.id) return false;
  void answer(message).then(sendResponse);
  // Tells Chrome the answer comes later and the channel must stay open.
  return true;
});

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_TICK) {
    run('The minute tick', tick);
  } else if (alarm.name.startsWith(ALARM_OPEN_PREFIX) || alarm.name.startsWith(ALARM_HEADSUP_PREFIX)) {
    run('A meeting alarm', runDue);
  }
});

chrome.idle.onStateChanged.addListener((state) => {
  // Meetings held back while the screen was locked open as soon as the user is back.
  if (state === 'active') run('The check after unlocking', runDue);
});

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

async function onNotificationClicked(id: string): Promise<void> {
  const target = parseNotificationId(id);
  if (target?.kind !== 'open') return;
  await focusOpenedMeeting(target.key);
  await clearNotification(id);
}

async function onNotificationButton(id: string, button: number): Promise<void> {
  const target = parseNotificationId(id);
  if (target?.kind !== 'headsup') return;
  await clearNotification(id);
  if (button === HEADSUP_BUTTON_JOIN) await openNow(target.key);
  else if (button === HEADSUP_BUTTON_SKIP) await setOverride(target.key, 'skip');
}

chrome.notifications.onClicked.addListener((id) => {
  run('A notification click', () => onNotificationClicked(id));
});

chrome.notifications.onButtonClicked.addListener((id, button) => {
  run('A notification button', () => onNotificationButton(id, button));
});

chrome.notifications.onClosed.addListener((id) => {
  const target = parseNotificationId(id);
  if (target?.kind === 'open') run('Notification clean-up', () => forgetOpenedTab(target.key));
});

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener((details) => {
  run('Set-up after install', () => onInstalled(details.reason));
});

chrome.runtime.onStartup.addListener(() => {
  run('Set-up at browser start', onBrowserStart);
});

if (CONFIG.testMode) {
  // Lets the end-to-end tests drive the worker without waiting for real alarms.
  Object.assign(globalThis, { __dbl: { syncAll, runScheduler, runDue, tick } });
}

// The in-memory timer for a meeting less than a minute away gets the same check as its alarm.
setTimerRunner(runDue);

run('Worker start-up', onWorkerStart);
