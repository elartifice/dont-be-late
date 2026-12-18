import { providerLabel } from '../core/links';
import { isPaused, nextToOpen } from '../core/policy';
import { dayLabel, formatAgo, formatClock, formatCountdown, formatRange, pauseLabel } from '../core/time';
import { send } from '../shared/client';
import { LOOKAHEAD_MS, TEST_ACCOUNT_ID } from '../shared/constants';
import type { Account, DocLink, Override, Request, ViewEvent, ViewState } from '../shared/types';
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
  openInNewTab,
  restoreFocus,
  setBusy,
  type IconName,
} from './ui';

/** Countdowns and "synced 3 min ago" go stale, so a fresh snapshot is fetched this often. */
const REFRESH_MS = 30_000;
/** How many rows at the top of the list show a countdown. */
const COUNTDOWN_ROWS = 3;
const HOUR_MS = 60 * 60_000;

type ActionRequest = Extract<Request, { type: 'syncNow' | 'setPause' | 'setOverride' | 'openNow' }>;

const root = byId('root');
const statusLine = byId('status-line');
const pauseAnchor = byId('pause-anchor');
const pauseButton = byId<HTMLButtonElement>('pause-button');
const pauseMenu = byId('pause-menu');
const syncButton = byId<HTMLButtonElement>('sync-button');
const optionsButton = byId<HTMLButtonElement>('options-button');
const notices = byId('notices');
const content = byId('content');

/** Actions the worker has not answered yet. Re-renders keep their buttons busy. */
const pending = new Set<string>();
const showError = createToaster(byId('toast-region'));
const feed = new StateFeed(render, onRefreshError);

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function run(id: string, request: ActionRequest): Promise<void> {
  if (pending.has(id)) return;
  pending.add(id);
  render();
  try {
    const next = await send<ActionRequest['type']>(request);
    pending.delete(id);
    feed.accept(next);
  } catch (err) {
    pending.delete(id);
    showError(errorMessage(err));
    render();
  }
}

function openOptions(): void {
  chrome.runtime.openOptionsPage().catch((err: unknown) => showError(errorMessage(err)));
}

function openDoc(doc: DocLink): void {
  openInNewTab(doc.url).catch((err: unknown) => showError(errorMessage(err)));
}

function onRefreshError(message: string): void {
  if (feed.state) {
    showError(message);
    return;
  }
  // Nothing has ever loaded, so there is no list to keep showing behind a toast.
  root.removeAttribute('aria-busy');
  statusLine.textContent = 'Not responding';
  const retry = h('button', { class: 'btn', text: 'Try again', attrs: { type: 'button' } });
  retry.addEventListener('click', () => {
    setBusy(retry, true);
    void feed.refresh();
  });
  content.replaceChildren(
    stateBlock({
      icon: 'alert',
      title: 'The extension is not answering',
      text: message,
      testid: 'load-error',
      problem: true,
      action: retry,
    }),
  );
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function render(): void {
  const view = feed.state;
  if (!view) return;
  const focus = focusedId();
  const hasAccounts = view.accounts.length > 0;

  root.dataset.state = !view.configured ? 'unconfigured' : hasAccounts ? 'ready' : 'no-accounts';
  root.removeAttribute('aria-busy');
  statusLine.textContent = statusText(view);
  renderToolbar(view);
  notices.replaceChildren(...buildNotices(view));
  content.replaceChildren(...buildContent(view));

  restoreFocus(root, focus);
}

function statusText(view: ViewState): string {
  if (!view.configured) return 'Setup needed';
  const count = view.accounts.length;
  if (count === 0) return 'No account connected';
  if (view.sync.inProgress || pending.has('sync')) return 'Syncing…';
  if (pending.has('pause')) return 'Updating…';
  const accounts = count === 1 ? '1 account' : `${count} accounts`;
  const synced = view.sync.lastSyncAt ? `synced ${formatAgo(view.sync.lastSyncAt, view.now)}` : 'not synced yet';
  return `${accounts} · ${synced}`;
}

function renderToolbar(view: ViewState): void {
  pauseButton.classList.toggle('is-active', isPaused(view.pauseUntil, view.now));
  // A sync started elsewhere spins the icon too, but only our own request blocks the button.
  syncButton.classList.toggle('is-spinning', view.sync.inProgress || pending.has('sync'));
  setBusy(syncButton, pending.has('sync'));
  setBusy(pauseButton, pending.has('pause'));
}

// --- Notices ---------------------------------------------------------------

interface NoticeOptions {
  tone: 'neutral' | 'warn' | 'danger';
  icon: IconName;
  testid: string;
  title: HTMLElement;
  text: string;
  action: HTMLElement;
  /** Puts the text under the title and button, for messages too long to sit beside a button. */
  stacked?: boolean;
}

function notice(options: NoticeOptions): HTMLElement {
  return h(
    'div',
    {
      class: `notice notice--${options.tone}${options.stacked ? ' notice--stacked' : ''}`,
      testid: options.testid,
    },
    h('span', { class: 'notice__icon' }, icon(options.icon, 16)),
    h('div', { class: 'notice__body' }, options.title, h('p', { class: 'notice__text', text: options.text })),
    options.action,
  );
}

function buildNotices(view: ViewState): HTMLElement[] {
  const out: HTMLElement[] = [];
  const broken = view.accounts.filter((account) => account.status === 'needs_reconnect');
  const [firstBroken] = broken;
  if (firstBroken) out.push(reconnectBanner(firstBroken, broken.length));
  const paused = pauseLabel(view.pauseUntil, view.now);
  if (paused) out.push(pauseStrip(paused, view.pauseUntil === -1));
  const problem = syncProblem(view);
  if (problem) out.push(syncBanner(problem));
  return out;
}

function reconnectBanner(first: Account, count: number): HTMLElement {
  const who = count === 1 ? first.email : `${count} accounts`;
  return notice({
    tone: 'danger',
    icon: 'alert',
    testid: 'banner-reconnect',
    title: h('p', { class: 'notice__title', text: 'Reconnect needed' }),
    text: `${who} can no longer be read. Meetings already known still open; new or changed ones will not until you sign in again.`,
    stacked: true,
    action: actionButton({
      focusId: 'reconnect',
      label: 'Reconnect',
      class: 'btn btn--sm',
      testid: 'banner-reconnect-button',
      onClick: openOptions,
    }),
  });
}

function pauseStrip(label: string, untilResumed: boolean): HTMLElement {
  return notice({
    tone: 'neutral',
    icon: 'pause',
    testid: 'pause-strip',
    title: h('p', { class: 'notice__title', testid: 'pause-label', text: label }),
    text: untilResumed ? 'Nothing opens by itself until you resume.' : 'Nothing opens by itself until then.',
    action: actionButton({
      focusId: 'resume',
      label: 'Resume',
      class: 'btn btn--sm',
      testid: 'resume-button',
      busy: pending.has('pause'),
      onClick: () => void run('pause', { type: 'setPause', until: 0 }),
    }),
  });
}

/** Why the list below may be out of date, or null when the last sync went fine. */
function syncProblem(view: ViewState): string | null {
  const failed = view.accounts.filter((account) => account.status === 'error');
  const [first] = failed;
  if (first) {
    const who = failed.length === 1 ? first.email : `${failed.length} accounts`;
    const why = first.lastError ?? view.sync.lastError;
    return why ? `Could not refresh ${who}: ${why}` : `Could not refresh ${who}.`;
  }
  // Accounts waiting to be reconnected already have their own banner.
  const reconnecting = view.accounts.some((account) => account.status === 'needs_reconnect');
  return view.sync.lastError && !reconnecting ? view.sync.lastError : null;
}

function syncBanner(problem: string): HTMLElement {
  return notice({
    tone: 'warn',
    icon: 'alert',
    testid: 'banner-sync-error',
    title: h('p', { class: 'notice__title', text: 'Meetings may be out of date' }),
    text: problem,
    stacked: true,
    action: actionButton({
      focusId: 'sync-retry',
      label: 'Retry',
      class: 'btn btn--sm',
      testid: 'banner-sync-retry',
      busy: pending.has('sync'),
      onClick: () => void run('sync', { type: 'syncNow' }),
    }),
  });
}

// --- Main content ----------------------------------------------------------

function buildContent(view: ViewState): HTMLElement[] {
  const rows = view.events.filter((event) => event.meetingUrl);
  const withoutLink = view.events.length - rows.length;
  const hasAccounts = view.accounts.length > 0;
  const out: HTMLElement[] = [];

  if (!view.configured) out.push(setupState());
  else if (!hasAccounts) out.push(connectState());

  // A test meeting can be listed before any account exists.
  if (rows.length > 0) out.push(eventList(rows, view.now));
  else if (view.configured && hasAccounts) out.push(emptyState(view));

  if (withoutLink > 0) {
    const text = withoutLink === 1 ? '1 other event has no video link' : `${withoutLink} other events have no video link`;
    out.push(h('p', { class: 'footnote', testid: 'no-link-count', text }));
  }
  return out;
}

interface StateOptions {
  icon: IconName;
  title: string;
  text: string;
  testid: string;
  problem?: boolean;
  action?: HTMLElement;
}

function stateBlock(options: StateOptions): HTMLElement {
  return h(
    'section',
    { class: options.problem ? 'state state--problem' : 'state', testid: options.testid },
    h('div', { class: 'state__icon' }, icon(options.icon, 22)),
    h('h2', { class: 'state__title', text: options.title }),
    h('p', { class: 'state__text', text: options.text }),
    options.action,
  );
}

function setupState(): HTMLElement {
  return stateBlock({
    icon: 'tool',
    title: 'One-time setup needed',
    text: 'Don’t Be Late needs a Google OAuth client before it can read your calendars. The settings page lists the steps.',
    testid: 'setup-state',
    action: actionButton({
      focusId: 'setup',
      label: 'Open setup',
      class: 'btn btn--primary',
      testid: 'setup-button',
      onClick: openOptions,
    }),
  });
}

function connectState(): HTMLElement {
  return stateBlock({
    icon: 'calendar',
    title: 'Connect a Google account',
    text: 'Add the accounts whose calendars you want watched. Their meetings will then open by themselves, right on time.',
    testid: 'connect-state',
    action: actionButton({
      focusId: 'connect',
      label: 'Connect an account',
      class: 'btn btn--primary',
      testid: 'connect-button',
      onClick: openOptions,
    }),
  });
}

function emptyState(view: ViewState): HTMLElement {
  // With no readable account, an empty list is a gap in knowledge, not a free day.
  if (view.accounts.every((account) => account.status !== 'ok')) {
    return stateBlock({
      icon: 'alert',
      title: 'No meetings to show',
      text: 'Your calendars could not be read, so there may be meetings missing here.',
      testid: 'empty-state',
      problem: true,
    });
  }
  return stateBlock({
    icon: 'check',
    title: 'Nothing to join',
    text: `No video meetings in the next ${Math.round(LOOKAHEAD_MS / HOUR_MS)} hours.`,
    testid: 'empty-state',
  });
}

// --- Event list ------------------------------------------------------------

function eventList(rows: ViewEvent[], now: number): HTMLElement {
  const list = h('div', { class: 'event-list', testid: 'event-list' });
  // The meeting that opens next gets the spotlight; if nothing will open
  // (paused, all skipped), the first one still waiting does.
  const featured = nextToOpen(rows) ?? rows.find((row) => !row.handled);
  let currentDay = '';
  let dayRows: HTMLElement | null = null;

  rows.forEach((row, index) => {
    const day = dayLabel(row.startMs, now);
    if (!dayRows || day !== currentDay) {
      currentDay = day;
      dayRows = h('ul', { class: 'day__events' });
      list.append(
        h('section', { class: 'day' }, h('h2', { class: 'day__header', testid: 'day-header', text: day }), dayRows),
      );
    }
    const isFeatured = row === featured;
    dayRows.append(eventRow(row, now, isFeatured, isFeatured || index < COUNTDOWN_ROWS));
  });
  return list;
}

function eventRow(event: ViewEvent, now: number, featured: boolean, withCountdown: boolean): HTMLLIElement {
  const handled = event.handled?.action;
  const quiet = !featured && (!event.decision.willOpen || handled === 'skipped' || handled === 'missed');
  const row = h('li', {
    class: ['event', featured && 'event--next', quiet && 'event--muted'].filter(Boolean).join(' '),
    testid: 'event',
    data: {
      key: event.key,
      willOpen: String(event.decision.willOpen),
      reason: event.decision.reason,
      handled: handled ?? '',
    },
  });

  const title = h('h3', { class: 'event__title', testid: 'event-title', text: event.title, title: event.title });
  const countdown = withCountdown
    ? h('span', { class: 'event__countdown', testid: 'event-countdown', text: formatCountdown(event.startMs, now) })
    : null;
  const when = h(
    'p',
    { class: 'event__when' },
    h('span', { testid: 'event-time', text: formatRange(event.startMs, event.endMs) }),
    ' · ',
    h('span', { testid: 'event-provider', text: providerLabel(event.provider) }),
  );
  const actions = h('div', { class: 'event__actions' }, toggleButton(event), joinButton(event, featured));

  if (featured) {
    const eyebrow = event.startMs <= now ? 'Happening now' : 'Up next';
    row.append(
      h('div', { class: 'event__row' }, h('span', { class: 'event__eyebrow', text: eyebrow }), countdown),
      title,
      h('div', { class: 'event__row' }, when, statusTag(event)),
      accountLine(event),
    );
    const docs = docList(event);
    if (docs) row.append(docs);
    row.append(h('div', { class: 'event__foot' }, autoLine(event, now), actions));
  } else {
    row.append(
      h('div', { class: 'event__row' }, title, countdown),
      h('div', { class: 'event__row' }, when, statusTag(event)),
      h('div', { class: 'event__row' }, accountLine(event), actions),
    );
    const docs = docList(event);
    if (docs) row.append(docs);
  }
  return row;
}

function accountLine(event: ViewEvent): HTMLElement {
  // A primary calendar is usually named after its account; say it once.
  const parts = [event.accountEmail, event.calendarName].filter(
    (part, index, all) => part !== '' && all.indexOf(part) === index,
  );
  const text = parts.join(' · ') || (event.accountId === TEST_ACCOUNT_ID ? 'Test' : 'Unknown calendar');
  return h(
    'p',
    { class: 'event__account', testid: 'event-account', title: text },
    colorDot(event.calendarColor),
    h('span', { class: 'event__account-text', text }),
  );
}

/** Says when the featured meeting opens. Rows that will not open carry a tag instead. */
function autoLine(event: ViewEvent, now: number): HTMLElement | null {
  if (!event.decision.willOpen || event.handled) return null;
  const text = event.openAtMs > now ? `Opens by itself at ${formatClock(event.openAtMs)}` : 'Opening now';
  return h('p', { class: 'event__auto' }, icon('clock', 13), text);
}

function statusTag(event: ViewEvent): HTMLElement | null {
  const tag = (text: string, tone: 'neutral' | 'ok' | 'warn' | 'danger' | 'accent'): HTMLElement =>
    h(
      'span',
      { class: `tag tag--${tone}`, testid: 'event-status' },
      tone === 'ok' && icon('check', 11),
      text,
    );

  switch (event.handled?.action) {
    case 'opened':
      return tag('Opened', 'ok');
    case 'skipped':
      return tag('Skipped', 'neutral');
    case 'missed':
      return tag('Missed', 'danger');
    default:
      break;
  }
  switch (event.decision.reason) {
    case 'skipped':
      return tag('Skipped', 'neutral');
    case 'paused':
      return tag('Paused', 'neutral');
    case 'unanswered':
      return tag('Not answered', 'warn');
    case 'tentative':
      return tag('Maybe', 'warn');
    case 'declined':
      return tag('Declined', 'neutral');
    case 'forced':
      return tag('Will open anyway', 'accent');
    default:
      return null;
  }
}

interface Toggle {
  label: string;
  override: Override | null;
}

function toggleFor(event: ViewEvent): Toggle | null {
  const handled = event.handled?.action;
  if (handled === 'opened' || handled === 'missed') return null;
  // Past its window a meeting no longer opens by itself, whatever is chosen. "Join" remains.
  if (Date.now() > event.lateLimitMs) return null;
  switch (event.decision.reason) {
    case 'forced':
      return { label: 'Don’t open', override: null };
    case 'skipped':
      return { label: 'Undo', override: null };
    case 'unanswered':
    case 'tentative':
    case 'declined':
      return { label: 'Open anyway', override: 'force' };
    case 'ok':
      // Passed over while paused: clearing the record arms it again.
      return handled === 'skipped' ? { label: 'Undo', override: null } : { label: 'Skip', override: 'skip' };
    default:
      // While paused neither choice changes anything; Resume is the way out.
      return null;
  }
}

function toggleButton(event: ViewEvent): HTMLButtonElement | null {
  const toggle = toggleFor(event);
  if (!toggle) return null;
  const id = `toggle:${event.key}`;
  return actionButton({
    focusId: id,
    label: toggle.label,
    class: 'btn btn--sm btn--ghost',
    testid: 'event-toggle',
    busy: pending.has(id),
    ariaLabel: `${toggle.label}: ${event.title}`,
    onClick: () => void run(id, { type: 'setOverride', eventKey: event.key, override: toggle.override }),
  });
}

function joinButton(event: ViewEvent, featured: boolean): HTMLButtonElement {
  const id = `join:${event.key}`;
  const label = featured ? 'Join now' : 'Join';
  return actionButton({
    focusId: id,
    label,
    class: featured ? 'btn btn--sm btn--primary' : 'btn btn--sm',
    testid: 'event-join',
    busy: pending.has(id),
    ariaLabel: `${label}: ${event.title}`,
    onClick: () => void run(id, { type: 'openNow', eventKey: event.key }),
  });
}

function docKind(doc: DocLink): 'doc' | 'sheet' | 'slides' | 'file' {
  const hint = `${doc.mimeType ?? ''} ${doc.url}`;
  if (/spreadsheet/i.test(hint)) return 'sheet';
  if (/presentation/i.test(hint)) return 'slides';
  if (/document/i.test(hint)) return 'doc';
  return 'file';
}

function docList(event: ViewEvent): HTMLElement | null {
  if (event.docs.length === 0) return null;
  const list = h('ul', { class: 'event__docs', attrs: { 'aria-label': 'Documents' } });
  event.docs.forEach((doc, index) => {
    const chip = h(
      'button',
      {
        class: `chip chip--${docKind(doc)}`,
        testid: 'event-doc',
        title: doc.title,
        attrs: { type: 'button' },
        data: { focusId: `doc:${event.key}:${index}` },
      },
      icon('doc', 13),
      h('span', { class: 'chip__label', text: doc.title }),
    );
    chip.addEventListener('click', () => openDoc(doc));
    list.append(h('li', {}, chip));
  });
  return list;
}

// ---------------------------------------------------------------------------
// Pause menu
// ---------------------------------------------------------------------------

function pauseUntil(choice: string | undefined): number {
  if (choice === 'hour') return Date.now() + HOUR_MS;
  if (choice === 'tomorrow') {
    const midnight = new Date();
    midnight.setHours(24, 0, 0, 0);
    return midnight.getTime();
  }
  return -1;
}

function initPauseMenu(): void {
  const items = Array.from(pauseMenu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));

  const close = (returnFocus: boolean): void => {
    if (pauseMenu.hidden) return;
    pauseMenu.hidden = true;
    pauseButton.setAttribute('aria-expanded', 'false');
    if (returnFocus) pauseButton.focus();
  };
  const open = (): void => {
    pauseMenu.hidden = false;
    pauseButton.setAttribute('aria-expanded', 'true');
    items[0]?.focus();
  };
  const focusItem = (index: number): void => {
    items[(index + items.length) % items.length]?.focus();
  };

  pauseButton.addEventListener('click', () => {
    if (isBusy(pauseButton)) return;
    if (pauseMenu.hidden) open();
    else close(true);
  });
  pauseMenu.addEventListener('keydown', (event) => {
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    switch (event.key) {
      case 'Escape':
        close(true);
        break;
      case 'ArrowDown':
        focusItem(current + 1);
        break;
      case 'ArrowUp':
        focusItem(current - 1);
        break;
      case 'Home':
        focusItem(0);
        break;
      case 'End':
        focusItem(items.length - 1);
        break;
      case 'Tab':
        // Let focus move on, but do not leave the menu open behind it.
        close(false);
        return;
      default:
        return;
    }
    event.preventDefault();
  });
  document.addEventListener('pointerdown', (event) => {
    if (!pauseAnchor.contains(event.target as Node)) close(false);
  });
  for (const item of items) {
    item.addEventListener('click', () => {
      close(true);
      void run('pause', { type: 'setPause', until: pauseUntil(item.dataset.pause) });
    });
  }
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

pauseButton.append(icon('pause', 18));
syncButton.append(icon('sync', 17));
optionsButton.append(icon('settings', 18));
initPauseMenu();
syncButton.addEventListener('click', () => void run('sync', { type: 'syncNow' }));
optionsButton.addEventListener('click', openOptions);

void feed.refresh();
window.setInterval(() => void feed.refresh(), REFRESH_MS);
