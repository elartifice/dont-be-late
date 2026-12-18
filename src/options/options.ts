import { formatAgo, formatClock, pauseLabel } from '../core/time';
import {
  StateFeed,
  actionButton,
  byId,
  colorDot,
  createToaster,
  errorMessage,
  focusedId,
  h,
  icon,
  isBusy,
  restoreFocus,
  setBusy,
} from '../popup/ui';
import { send } from '../shared/client';
import { HEADS_UP_CHOICES, LATE_JOIN_CHOICES, LEAD_MINUTE_CHOICES } from '../shared/constants';
import type { Account, CalendarInfo, LogEntry, Request, Settings, ViewState } from '../shared/types';

/** Keeps "synced 2 min ago" truthful while the tab stays open. */
const REFRESH_MS = 60_000;
const SAVED_MS = 2500;
const COPIED_MS = 2000;
/** The test meeting opens after about 15 s; the note stays a little longer. */
const TEST_NOTE_MS = 30_000;

type AccountRequest = Extract<
  Request,
  { type: 'addAccount' | 'reconnectAccount' | 'removeAccount' | 'syncNow' }
>;

type ToggleKey = { [K in keyof Settings]: Settings[K] extends boolean ? K : never }[keyof Settings];
type MinutesKey = 'leadMinutes' | 'lateJoinMinutes' | 'headsUpMinutes';

const TOGGLE_KEYS: ToggleKey[] = [
  'openAttachments',
  'openDescriptionDocs',
  'useAuthUser',
  'includeTentative',
  'includeUnanswered',
  'holdWhileLocked',
  'notifyOnOpen',
];

const minutes = (count: number): string => (count === 1 ? '1 minute' : `${count} minutes`);

const MINUTE_SELECTS: Array<{ key: MinutesKey; choices: readonly number[]; label: (count: number) => string }> = [
  {
    key: 'leadMinutes',
    choices: LEAD_MINUTE_CHOICES,
    label: (count) => (count === 0 ? 'Exactly at the start time' : `${minutes(count)} before it starts`),
  },
  {
    key: 'lateJoinMinutes',
    choices: LATE_JOIN_CHOICES,
    label: (count) => (count === 0 ? 'Never' : `Up to ${minutes(count)} late`),
  },
  {
    key: 'headsUpMinutes',
    choices: HEADS_UP_CHOICES,
    label: (count) => (count === 0 ? 'Off' : `${minutes(count)} before`),
  },
];

const root = byId('root');
const loadErrorSlot = byId('load-error-slot');
const setupSlot = byId('setup-slot');
const setupTemplate = byId<HTMLTemplateElement>('setup-template');
const accountsBox = byId('accounts');
const accountErrorSlot = byId('account-error-slot');
const addButton = byId<HTMLButtonElement>('add-account');
const addLabel = byId('add-account-label');
const syncButton = byId<HTMLButtonElement>('sync-now');
const settingsFields = byId<HTMLFieldSetElement>('settings-fields');
const savedIndicator = byId('saved-indicator');
const testButton = byId<HTMLButtonElement>('test-meeting');
const testNoteSlot = byId('test-note-slot');
const copyButton = byId<HTMLButtonElement>('copy-diagnostics');
const copyLabel = byId('copy-diagnostics-label');
const logRefresh = byId<HTMLButtonElement>('log-refresh');
const logList = byId('log-list');

/** Account actions the worker has not answered yet. */
const pending = new Set<string>();
/** Accounts whose Remove button is showing its confirmation step. */
const confirming = new Set<string>();
/** Calendar ticks not yet confirmed by the worker, shown as the user left them. */
const calendarChoices = new Map<string, { enabled: boolean; ticket: number }>();
/** Settings being saved; their controls are left alone until the answer is in. */
const savingSettings = new Map<keyof Settings, number>();

let accountError = '';
let shownAccountError = '';
let shownState: ViewState | null = null;
let logEntries: LogEntry[] = [];
let calendarTickets = 0;
let savedTimer: number | undefined;
let testNoteTimer: number | undefined;

const toast = createToaster(byId('toast-region'));
const feed = new StateFeed(render, onRefreshError);

function settingControl<T extends HTMLElement>(key: keyof Settings): T {
  return byId<T>(`setting-${key}`);
}

function appVersion(): string {
  return chrome.runtime.getManifest().version;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function render(): void {
  const view = feed.state;
  if (!view) return;
  const focus = focusedId();

  root.dataset.state = view.configured ? 'ready' : 'unconfigured';
  root.removeAttribute('aria-busy');
  if (view !== shownState) {
    // A new snapshot means the worker answered again.
    shownState = view;
    loadErrorSlot.replaceChildren();
  }

  renderSetup(view);
  renderAccountsHeader(view);
  renderAccountError();
  renderAccounts(view);
  renderSettings(view.settings);
  renderDiagnostics(view);

  restoreFocus(accountsBox, focus);
}

function onRefreshError(message: string): void {
  root.removeAttribute('aria-busy');
  const retry = h('button', { class: 'btn btn--sm', text: 'Try again', attrs: { type: 'button' } });
  retry.addEventListener('click', () => {
    setBusy(retry, true);
    void feed.refresh();
  });
  loadErrorSlot.replaceChildren(
    h(
      'div',
      { class: 'notice notice--danger', testid: 'load-error' },
      h('span', { class: 'notice__icon' }, icon('alert', 16)),
      h(
        'div',
        { class: 'notice__body' },
        h('p', { class: 'notice__title', text: 'The extension is not answering' }),
        h('p', { class: 'notice__text', text: message }),
      ),
      retry,
    ),
  );
}

// --- Setup -----------------------------------------------------------------

function renderSetup(view: ViewState): void {
  if (view.configured) {
    setupSlot.replaceChildren();
    return;
  }
  if (!setupSlot.firstElementChild) {
    setupSlot.append(setupTemplate.content.cloneNode(true));
    const copy = setupSlot.querySelector<HTMLButtonElement>('[data-testid="copy-redirect-uri"]');
    copy?.addEventListener('click', () => void copyText(redirectUriField()?.textContent ?? '', copy, 'Copy'));
  }
  const field = redirectUriField();
  if (field) field.textContent = view.redirectUri;
}

function redirectUriField(): HTMLElement | null {
  return setupSlot.querySelector<HTMLElement>('[data-testid="redirect-uri"]');
}

// --- Accounts --------------------------------------------------------------

function renderAccountsHeader(view: ViewState): void {
  const adding = pending.has('add');
  addButton.disabled = !view.configured;
  addButton.title = view.configured ? '' : 'Finish the setup above first';
  addLabel.textContent = adding ? 'Signing in…' : 'Add account';
  setBusy(addButton, adding);
  setBusy(syncButton, pending.has('sync'));
}

function renderAccountError(): void {
  // The slot is a live region: rebuilding it would announce the same error again.
  if (accountError === shownAccountError) return;
  shownAccountError = accountError;
  if (!accountError) {
    accountErrorSlot.replaceChildren();
    return;
  }
  const dismiss = h('button', { class: 'icon-btn', attrs: { type: 'button', 'aria-label': 'Dismiss' } }, icon('close', 14));
  dismiss.addEventListener('click', () => {
    accountError = '';
    renderAccountError();
  });
  accountErrorSlot.replaceChildren(
    h(
      'div',
      { class: 'inline-error' },
      icon('alert', 16),
      h('p', { class: 'inline-error__text', testid: 'account-error', text: accountError }),
      dismiss,
    ),
  );
}

function renderAccounts(view: ViewState): void {
  if (view.accounts.length === 0) {
    const hint = view.configured
      ? 'Add each Google account whose calendars should be watched. There is no limit.'
      : 'Finish the setup above, then add your Google accounts here.';
    accountsBox.replaceChildren(
      h(
        'div',
        { class: 'accounts-empty', testid: 'accounts-empty' },
        h('p', { class: 'accounts-empty__title', text: 'No accounts yet' }),
        h('p', { text: hint }),
      ),
    );
    return;
  }
  accountsBox.replaceChildren(...view.accounts.map((account) => accountCard(account, view.now)));
}

function accountStatusText(account: Account, now: number): string {
  if (account.status === 'needs_reconnect') return 'Needs reconnecting';
  if (account.status === 'error') return account.lastError ?? 'The last sync failed';
  return account.lastSyncAt ? `Connected · synced ${formatAgo(account.lastSyncAt, now)}` : 'Connected · not synced yet';
}

function accountCard(account: Account, now: number): HTMLElement {
  const identity = h(
    'div',
    { class: 'account__id' },
    h('h3', { class: 'account__email', testid: 'account-email', text: account.email }),
    h('p', { class: 'account__status', testid: 'account-status' }, colorDot(undefined), accountStatusText(account, now)),
    account.status === 'needs_reconnect' &&
      account.lastError &&
      h('p', { class: 'account__detail', testid: 'account-detail', text: account.lastError }),
  );
  return h(
    'article',
    {
      class: 'card account',
      testid: 'account',
      data: { accountId: account.id, email: account.email, status: account.status },
    },
    h(
      'div',
      { class: 'account__head' },
      h('span', { class: 'avatar', text: account.email.charAt(0) || '?', attrs: { 'aria-hidden': 'true' } }),
      identity,
      accountActions(account),
    ),
    calendarList(account),
  );
}

function accountActions(account: Account): HTMLElement {
  const removeId = `remove:${account.id}`;
  const cancelId = `remove-cancel:${account.id}`;
  const reconnectId = `reconnect:${account.id}`;
  const box = h('div', { class: 'account__actions' });

  if (confirming.has(account.id)) {
    const removing = pending.has(removeId);
    box.append(
      h('span', { class: 'account__confirm', text: 'Remove this account?' }),
      actionButton({
        focusId: cancelId,
        label: 'Cancel',
        class: 'btn btn--sm',
        testid: 'account-remove-cancel',
        onClick: () => {
          confirming.delete(account.id);
          render();
          restoreFocus(accountsBox, removeId);
        },
      }),
      actionButton({
        focusId: `remove-confirm:${account.id}`,
        label: removing ? 'Removing…' : 'Remove',
        class: 'btn btn--sm btn--danger',
        testid: 'account-remove-confirm',
        busy: removing,
        onClick: () => void removeAccount(account.id),
      }),
    );
    return box;
  }

  if (account.status === 'needs_reconnect') {
    const reconnecting = pending.has(reconnectId);
    box.append(
      actionButton({
        focusId: reconnectId,
        label: reconnecting ? 'Signing in…' : 'Reconnect',
        class: 'btn btn--sm btn--primary',
        testid: 'account-reconnect',
        busy: reconnecting,
        onClick: () => void accountAction(reconnectId, { type: 'reconnectAccount', accountId: account.id }),
      }),
    );
  }
  box.append(
    actionButton({
      focusId: removeId,
      label: 'Remove',
      class: 'btn btn--sm btn--ghost',
      testid: 'account-remove',
      ariaLabel: `Remove ${account.email}`,
      onClick: () => {
        confirming.add(account.id);
        render();
        restoreFocus(accountsBox, cancelId);
      },
    }),
  );
  return box;
}

function calendarList(account: Account): HTMLElement {
  if (account.calendars.length === 0) {
    const text =
      account.status === 'needs_reconnect'
        ? 'Reconnect to load the calendars of this account.'
        : 'Calendars appear here after the first sync.';
    return h('p', { class: 'calendars__empty', text });
  }
  return h(
    'ul',
    { class: 'calendars', attrs: { 'aria-label': `Calendars of ${account.email}` } },
    ...account.calendars.map((calendar) => calendarRow(account.id, calendar)),
  );
}

function calendarKey(accountId: string, calendarId: string): string {
  return `calendar:${accountId}:${calendarId}`;
}

function calendarHint(calendar: CalendarInfo): string {
  if (calendar.accessRole === 'freeBusyReader') return 'free/busy only';
  if (calendar.accessRole !== 'owner' && !calendar.primary) return 'shared with you';
  return '';
}

function calendarRow(accountId: string, calendar: CalendarInfo): HTMLElement {
  const key = calendarKey(accountId, calendar.id);
  // Free/busy access carries no titles or links, so there is nothing to open.
  const locked = calendar.accessRole === 'freeBusyReader';
  const choice = calendarChoices.get(key);

  const box = h('input', { testid: 'calendar-toggle', attrs: { type: 'checkbox' }, data: { focusId: key } });
  box.checked = !locked && (choice?.enabled ?? calendar.enabled);
  box.disabled = locked;
  box.addEventListener('change', () => void toggleCalendar(accountId, calendar.id, box.checked));

  const hint = calendarHint(calendar);
  const row = h(
    'li',
    {
      class: locked ? 'calendar calendar--locked' : 'calendar',
      testid: 'calendar',
      title: locked ? 'Only busy times are shared for this calendar, so it has no meeting links to open.' : '',
      data: { calendarId: calendar.id },
    },
    h(
      'label',
      { class: 'calendar__label' },
      box,
      colorDot(calendar.color),
      h('span', { class: 'calendar__name', text: calendar.name, title: calendar.name }),
    ),
    choice && h('span', { class: 'spinner', attrs: { role: 'img', 'aria-label': 'Saving' } }),
    hint && h('span', { class: 'calendar__hint', text: hint }),
  );
  if (choice) row.setAttribute('aria-busy', 'true');
  return row;
}

// --- Settings --------------------------------------------------------------

function renderSettings(settings: Settings): void {
  settingsFields.disabled = false;
  for (const { key } of MINUTE_SELECTS) {
    if (!savingSettings.has(key)) settingControl<HTMLSelectElement>(key).value = String(settings[key]);
  }
  if (!savingSettings.has('openTarget')) settingControl<HTMLSelectElement>('openTarget').value = settings.openTarget;
  for (const key of TOGGLE_KEYS) {
    if (!savingSettings.has(key)) settingControl<HTMLInputElement>(key).checked = settings[key];
  }
}

/** The pill at the bottom of the page: "Saving…" while the worker works, then "Saved" for a moment. */
function showSaveProgress(outcome: 'saving' | 'saved' | 'failed'): void {
  window.clearTimeout(savedTimer);
  if (outcome === 'saving' || savingSettings.size > 0) {
    savedIndicator.replaceChildren(h('span', { class: 'spinner' }), 'Saving…');
    savedIndicator.classList.add('is-visible');
    return;
  }
  if (outcome === 'failed') {
    savedIndicator.classList.remove('is-visible');
    return;
  }
  savedIndicator.replaceChildren(icon('check', 14), 'Saved');
  savedIndicator.classList.add('is-visible');
  savedTimer = window.setTimeout(() => savedIndicator.classList.remove('is-visible'), SAVED_MS);
}

// --- Diagnostics -----------------------------------------------------------

function lastSyncText(view: ViewState): string {
  const { lastSyncAt, inProgress, lastError } = view.sync;
  const when = lastSyncAt ? `${formatAgo(lastSyncAt, view.now)} (${formatClock(lastSyncAt)})` : 'never';
  return [when, inProgress && 'syncing now', lastError && `failed: ${lastError}`].filter(Boolean).join(' · ');
}

function renderDiagnostics(view: ViewState): void {
  byId('diag-version').textContent = appVersion();
  byId('diag-client').textContent = view.configured ? view.clientIdHint : 'Not set up';
  byId('diag-redirect-uri').textContent = view.redirectUri;
  byId('diag-last-sync').textContent = lastSyncText(view);
}

const logTime = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

function renderLog(): void {
  logList.replaceChildren(
    ...logEntries.map((entry) =>
      h(
        'li',
        { class: 'log__entry', testid: 'log-entry', data: { level: entry.level } },
        h('span', { class: 'log__time', text: logTime.format(entry.at) }),
        h('span', { class: 'log__level', text: entry.level }),
        h(
          'span',
          { class: 'log__text' },
          entry.message,
          entry.detail && h('span', { class: 'log__detail', text: ` ${entry.detail}` }),
        ),
      ),
    ),
  );
}

/** Plain text for a bug report. Tokens never reach this page, so none can leak here. */
function diagnosticsText(view: ViewState, log: LogEntry[]): string {
  const iso = (ms: number | undefined): string => (ms ? new Date(ms).toISOString() : 'never');
  const withLink = view.events.filter((event) => event.meetingUrl).length;
  const sync = [
    iso(view.sync.lastSyncAt),
    view.sync.inProgress && 'in progress',
    view.sync.lastError && `failed: ${view.sync.lastError}`,
  ].filter(Boolean);

  return [
    `Don't Be Late ${appVersion()} diagnostics`,
    `Generated: ${iso(view.now)}`,
    `Browser: ${navigator.userAgent}`,
    `OAuth client: ${view.configured ? view.clientIdHint : 'not set up'}`,
    `Redirect URI: ${view.redirectUri}`,
    `Pause: ${pauseLabel(view.pauseUntil, view.now) || 'off'}`,
    `Last sync: ${sync.join(', ')}`,
    `Upcoming events: ${view.events.length} (${withLink} with a video link)`,
    '',
    `Accounts (${view.accounts.length})`,
    ...view.accounts.map((account) => {
      const watched = account.calendars.filter((calendar) => calendar.enabled).length;
      const problem = account.lastError ? ` (${account.lastError})` : '';
      return `  ${account.email}: ${account.status}${problem}, last sync ${iso(account.lastSyncAt)}, ${watched} of ${account.calendars.length} calendars watched`;
    }),
    '',
    'Settings',
    ...Object.entries(view.settings).map(([key, value]) => `  ${key}: ${String(value)}`),
    '',
    `Log (${log.length}, newest first)`,
    ...log.map((entry) => `  ${iso(entry.at)} ${entry.level.padEnd(5)} ${entry.message}${entry.detail ? ` | ${entry.detail}` : ''}`),
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/** Runs an account-level request; failures land in the accounts section. */
async function accountAction(id: string, request: AccountRequest): Promise<boolean> {
  if (pending.has(id)) return false;
  pending.add(id);
  accountError = '';
  render();
  try {
    const next = await send<AccountRequest['type']>(request);
    pending.delete(id);
    feed.accept(next);
    return true;
  } catch (err) {
    pending.delete(id);
    accountError = errorMessage(err);
    render();
    return false;
  }
}

async function removeAccount(accountId: string): Promise<void> {
  // On failure the confirmation stays open, so the user can retry or cancel.
  if (await accountAction(`remove:${accountId}`, { type: 'removeAccount', accountId })) confirming.delete(accountId);
}

async function toggleCalendar(accountId: string, calendarId: string, enabled: boolean): Promise<void> {
  const key = calendarKey(accountId, calendarId);
  const ticket = ++calendarTickets;
  // Only the latest click on a calendar may clear its pending mark.
  const settle = (): void => {
    if (calendarChoices.get(key)?.ticket === ticket) calendarChoices.delete(key);
  };
  calendarChoices.set(key, { enabled, ticket });
  accountError = '';
  render();
  try {
    const next = await send({ type: 'setCalendarEnabled', accountId, calendarId, enabled });
    settle();
    feed.accept(next);
  } catch (err) {
    settle();
    accountError = errorMessage(err);
    render();
  }
}

async function saveSetting<K extends keyof Settings>(key: K, value: Settings[K]): Promise<void> {
  const release = (): void => {
    const left = (savingSettings.get(key) ?? 1) - 1;
    if (left > 0) savingSettings.set(key, left);
    else savingSettings.delete(key);
  };
  savingSettings.set(key, (savingSettings.get(key) ?? 0) + 1);
  showSaveProgress('saving');
  const patch: Partial<Settings> = {};
  patch[key] = value;
  try {
    const next = await send({ type: 'updateSettings', patch });
    release();
    feed.accept(next);
    // The worker ignores values it does not allow; say so instead of claiming success.
    const applied = next.settings[key] === value;
    showSaveProgress(applied ? 'saved' : 'failed');
    if (!applied) toast('That value was not accepted, so the setting is unchanged.');
  } catch (err) {
    release();
    showSaveProgress('failed');
    toast(errorMessage(err));
    render();
  }
}

async function sendTestMeeting(): Promise<void> {
  if (isBusy(testButton)) return;
  setBusy(testButton, true);
  try {
    feed.accept(await send({ type: 'testMeeting' }));
    testNoteSlot.replaceChildren(
      h(
        'p',
        { class: 'test-note', testid: 'test-meeting-note' },
        icon('check', 14),
        'A test meeting will open in about 15 seconds.',
      ),
    );
    window.clearTimeout(testNoteTimer);
    testNoteTimer = window.setTimeout(() => testNoteSlot.replaceChildren(), TEST_NOTE_MS);
  } catch (err) {
    toast(errorMessage(err));
  } finally {
    setBusy(testButton, false);
  }
}

async function loadLog(): Promise<void> {
  if (isBusy(logRefresh)) return;
  setBusy(logRefresh, true);
  try {
    logEntries = await send({ type: 'getLog' });
    renderLog();
  } catch (err) {
    toast(errorMessage(err));
  } finally {
    setBusy(logRefresh, false);
  }
}

/** Copies text and lets the button say so for a moment. */
async function copyText(text: string, label: HTMLElement, restingLabel: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    label.textContent = 'Copied';
    window.setTimeout(() => {
      label.textContent = restingLabel;
    }, COPIED_MS);
  } catch {
    toast('Could not copy to the clipboard.');
  }
}

function copyDiagnostics(): void {
  const view = feed.state;
  if (!view) {
    toast('Nothing to copy yet: the extension has not answered.');
    return;
  }
  void copyText(diagnosticsText(view, logEntries), copyLabel, 'Copy diagnostics');
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

function initSettings(): void {
  for (const spec of MINUTE_SELECTS) {
    const select = settingControl<HTMLSelectElement>(spec.key);
    for (const count of spec.choices) {
      select.append(h('option', { text: spec.label(count), attrs: { value: String(count) } }));
    }
    select.addEventListener('change', () => void saveSetting(spec.key, Number(select.value)));
  }
  const target = settingControl<HTMLSelectElement>('openTarget');
  target.addEventListener('change', () => void saveSetting('openTarget', target.value === 'window' ? 'window' : 'tab'));
  for (const key of TOGGLE_KEYS) {
    const box = settingControl<HTMLInputElement>(key);
    box.addEventListener('change', () => void saveSetting(key, box.checked));
  }
}

addButton.prepend(icon('plus', 15));
initSettings();
addButton.addEventListener('click', () => void accountAction('add', { type: 'addAccount' }));
syncButton.addEventListener('click', () => void accountAction('sync', { type: 'syncNow' }));
testButton.addEventListener('click', () => void sendTestMeeting());
logRefresh.addEventListener('click', () => void loadLog());
copyButton.addEventListener('click', copyDiagnostics);

void feed.refresh();
void loadLog();
window.setInterval(() => void feed.refresh(), REFRESH_MS);
