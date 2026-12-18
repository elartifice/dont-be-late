/**
 * DOM helpers shared by the popup and the options page.
 */
import { send } from '../shared/client';
import type { ViewState } from '../shared/types';

export type Child = Node | string | null | undefined | false;

export interface ElementOptions {
  class?: string;
  text?: string;
  testid?: string;
  title?: string;
  attrs?: Record<string, string>;
  /** camelCase names, written as data-* attributes. */
  data?: Record<string, string>;
}

/** Builds an element without ever parsing HTML, so calendar text stays text. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: ElementOptions = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (options.class) node.className = options.class;
  if (options.text !== undefined) node.textContent = options.text;
  if (options.testid) node.dataset.testid = options.testid;
  if (options.title) node.title = options.title;
  for (const [name, value] of Object.entries(options.attrs ?? {})) node.setAttribute(name, value);
  for (const [name, value] of Object.entries(options.data ?? {})) node.dataset[name] = value;
  for (const child of children) {
    if (child) node.append(child);
  }
  return node;
}

/** Looks up an element the page's HTML is expected to contain. */
export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

// Stroke icons on a 24 px grid. Several use path data from Feather Icons
// (https://github.com/feathericons/feather), MIT License, Copyright (c)
// 2013-2023 Cole Bemis; full notice in THIRD_PARTY_NOTICES.md.
const ICONS = {
  alert: [
    'M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z',
    'M12 9v4',
    'M12 17h.01',
  ],
  calendar: ['M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z', 'M16 2v4', 'M8 2v4', 'M3 10h18'],
  check: ['M20 6 9 17l-5-5'],
  clock: ['M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z', 'M12 6v6l4 2'],
  close: ['M18 6 6 18', 'M6 6l12 12'],
  doc: ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6', 'M16 13H8', 'M16 17H8'],
  pause: ['M8 5v14', 'M16 5v14'],
  plus: ['M12 5v14', 'M5 12h14'],
  settings: [
    'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
    'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z',
  ],
  sync: ['M23 4v6h-6', 'M1 20v-6h6', 'M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15'],
  tool: [
    'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z',
  ],
} as const satisfies Record<string, readonly string[]>;

export type IconName = keyof typeof ICONS;

const SVG_NS = 'http://www.w3.org/2000/svg';

export function icon(name: IconName, size = 16): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('icon');
  for (const d of ICONS[name]) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

/** The dot Google Calendar's colour for a calendar is shown with. */
export function colorDot(color: string | undefined): HTMLSpanElement {
  const dot = h('span', { class: 'dot', attrs: { 'aria-hidden': 'true' } });
  // The colour comes from the Calendar API; only a plain hex value is applied.
  if (color && /^#[0-9a-f]{3,8}$/i.test(color)) dot.style.backgroundColor = color;
  return dot;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function debounce(fn: () => void, waitMs: number): () => void {
  let timer: number | undefined;
  return () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(fn, waitMs);
  };
}

/**
 * Marks a button as working. aria-disabled is used instead of `disabled` so
 * the button keeps keyboard focus while the worker answers.
 */
export function setBusy(button: HTMLElement, busy: boolean): void {
  button.classList.toggle('is-busy', busy);
  if (busy) {
    button.setAttribute('aria-busy', 'true');
    button.setAttribute('aria-disabled', 'true');
  } else {
    button.removeAttribute('aria-busy');
    button.removeAttribute('aria-disabled');
  }
}

export function isBusy(button: HTMLElement): boolean {
  return button.getAttribute('aria-busy') === 'true';
}

export interface ButtonOptions {
  /** Stable across re-renders, so keyboard focus can return to the button. */
  focusId: string;
  label: string;
  class: string;
  testid: string;
  busy?: boolean;
  ariaLabel?: string;
  onClick: () => void;
}

/** A button for a list that is rebuilt on every render. */
export function actionButton(options: ButtonOptions): HTMLButtonElement {
  const button = h('button', {
    class: options.class,
    testid: options.testid,
    text: options.label,
    attrs: { type: 'button' },
    data: { focusId: options.focusId },
  });
  if (options.ariaLabel) button.setAttribute('aria-label', options.ariaLabel);
  setBusy(button, options.busy === true);
  button.addEventListener('click', options.onClick);
  return button;
}

/** Value of data-focus-id on the focused element, to find it again after a re-render. */
export function focusedId(): string | undefined {
  const active = document.activeElement;
  return active instanceof HTMLElement ? active.dataset.focusId : undefined;
}

export function restoreFocus(scope: ParentNode, id: string | undefined): void {
  if (!id || focusedId() === id) return;
  for (const candidate of scope.querySelectorAll<HTMLElement>('[data-focus-id]')) {
    if (candidate.dataset.focusId === id) {
      candidate.focus({ preventScroll: true });
      return;
    }
  }
}

/**
 * Opens a link from an event. Only web pages and this extension's own pages
 * are allowed, since the URL originates in calendar data.
 */
export async function openInNewTab(url: string): Promise<void> {
  const own = url.startsWith(chrome.runtime.getURL(''));
  if (!own && !/^https?:\/\//i.test(url)) throw new Error('This link cannot be opened.');
  await chrome.tabs.create({ url });
}

const TOAST_MS = 8000;

/** Returns a function that shows one dismissible error message in `region`. */
export function createToaster(region: HTMLElement): (message: string) => void {
  let timer: number | undefined;
  const clear = (): void => {
    window.clearTimeout(timer);
    region.replaceChildren();
  };
  return (message) => {
    clear();
    const dismiss = h('button', { class: 'icon-btn', attrs: { type: 'button', 'aria-label': 'Dismiss' } }, icon('close', 14));
    dismiss.addEventListener('click', clear);
    region.append(
      h(
        'div',
        { class: 'toast', testid: 'error-toast', attrs: { role: 'alert' } },
        icon('alert', 16),
        h('span', { class: 'toast__text', text: message }),
        dismiss,
      ),
    );
    timer = window.setTimeout(clear, TOAST_MS);
  };
}

const STORAGE_DEBOUNCE_MS = 150;

/**
 * Keeps the newest ViewState for a page. Snapshots come from three places
 * (the first load, answers to actions, and reloads after the worker changed
 * storage) and can arrive out of order, so each one is compared by the
 * worker's own timestamp before it replaces the current one.
 */
export class StateFeed {
  private latest: ViewState | null = null;

  constructor(
    private readonly onChange: () => void,
    private readonly onError: (message: string) => void,
  ) {
    const reload = debounce(() => void this.refresh(), STORAGE_DEBOUNCE_MS);
    chrome.storage.onChanged.addListener((_changes, area) => {
      // The worker's log lives in the session area; only local holds state.
      if (area === 'local') reload();
    });
  }

  get state(): ViewState | null {
    return this.latest;
  }

  /** Takes a snapshot returned by the worker and re-renders either way. */
  accept(state: ViewState): void {
    if (!this.latest || state.now >= this.latest.now) this.latest = state;
    this.onChange();
  }

  async refresh(): Promise<void> {
    try {
      this.accept(await send({ type: 'getState' }));
    } catch (err) {
      this.onError(errorMessage(err));
    }
  }
}
