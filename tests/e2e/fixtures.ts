/**
 * Playwright fixtures for driving the real extension in Chromium against the
 * mock Google server.
 *
 * What the probe runs established, and why the launch looks the way it does:
 * - Extensions need the full Chromium build in its new headless mode
 *   (`channel: 'chromium'`). The default headless shell never starts the
 *   service worker.
 * - `context.route` does NOT reliably see the first request of a tab that the
 *   extension itself opens (most background tabs slipped through to the real
 *   site). A browser-level CDP `Fetch` session has no such gap, so that is
 *   what answers meeting and document URLs here. As a second line of defence
 *   the browser cannot resolve any host name, so nothing leaves the machine.
 * - `chrome.identity.launchWebAuthFlow` completes by itself when the consent
 *   URL redirects at once, which the mock does for a queued sign-in.
 * - While Playwright is attached the worker is not stopped for being idle;
 *   stopWorker() does it on demand, the way Chrome would after 30 quiet seconds.
 * - `--load-extension` installs the extension anew on every launch: after
 *   restart() the extension sees onInstalled('install') again and its alarms
 *   are gone, while chrome.storage.local is kept.
 * - There is no clock to turn in the worker, so tests that need a meeting to
 *   come due let a few real seconds pass ("starts in 63 s" with the default
 *   one-minute lead is due in three).
 */
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test as base, chromium } from '@playwright/test';
import type { BrowserContext, CDPSession, Page, Worker } from '@playwright/test';
import type { StoredState } from '../../src/shared/storage';
import type { Request as ExtensionRequest, Response as ExtensionResponse, ResponseMap } from '../../src/shared/types';
import { EXTENSION_ID, TEST_CLIENT_ID, startMockGoogle } from './mock-google';
import type { MockGoogle } from './mock-google';

export { expect } from '@playwright/test';
export * from './mock-google';

/** The unpacked test build. DBL_EXTENSION_DIR points the harness at another unpacked build. */
const EXTENSION_DIR = process.env.DBL_EXTENSION_DIR ?? fileURLToPath(new URL('../../dist-test', import.meta.url));

/**
 * Copies the test build and blanks its OAuth client id: the extension as it is
 * before the user has done the one-time Google setup. Only the worker carries
 * the id; the pages learn from the worker whether one is configured.
 */
async function buildWithoutClientId(into: string): Promise<void> {
  await cp(EXTENSION_DIR, into, { recursive: true });
  const worker = path.join(into, 'background.js');
  const source = await readFile(worker, 'utf8');
  const literal = JSON.stringify(TEST_CLIENT_ID);
  if (!source.includes(literal)) throw new Error(`${worker} does not contain the test client id; has the build changed?`);
  await writeFile(worker, source.replaceAll(literal, '""'));
}

const WORKER_START_TIMEOUT_MS = 10_000;
const INSTALL_TAB_TIMEOUT_MS = 5_000;
const POLL_MS = 50;

type IdleState = chrome.idle.IdleState;

export interface WorkerHook {
  syncAll(): Promise<void>;
  runScheduler(): Promise<void>;
  /** What a meeting's alarm, an unlock and a worker start do: fresh events first if needed, then the scheduler. */
  runDue(): Promise<void>;
  /** What the periodic tick alarm does. */
  tick(): Promise<void>;
}

export interface TabInfo {
  id: number;
  windowId: number;
  index: number;
  active: boolean;
  url: string;
  title: string;
}

export interface ShownNotification {
  id: string;
  title: string;
  message: string;
  buttons: string[];
  cleared: boolean;
  /** How often the extension has asked for this notification. A repeat replaces the one on screen. */
  times: number;
}

export interface Badge {
  text: string;
  /** Background colour as `#RRGGBB`. */
  color: string;
  title: string;
}

export interface AlarmInfo {
  name: string;
  scheduledTime: number;
  periodInMinutes?: number;
}

/** A request to a non-local host that was answered with the stub page instead. */
export interface ExternalRequest {
  url: string;
  /** CDP resource type: `Document` for a tab navigation, `Fetch`/`XHR` for script requests. */
  resourceType: string;
}

export type UrlMatcher = string | RegExp | ((url: URL) => boolean);

/** State the stubs keep inside the service worker. */
interface WorkerStubState {
  idleState: IdleState;
  notifications: ShownNotification[];
}

interface WorkerScope {
  __dbl?: Partial<Record<keyof WorkerHook, () => Promise<unknown>>>;
  __dblStubs?: WorkerStubState;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
}

function matches(matcher: UrlMatcher, raw: string): boolean {
  if (typeof matcher === 'string') return raw.includes(matcher);
  if (matcher instanceof RegExp) return matcher.test(raw);
  try {
    return matcher(new URL(raw));
  } catch {
    return false;
  }
}

function stubPage(url: string): string {
  const host = escapeHtml(new URL(url).hostname);
  return `<!doctype html><meta charset="utf-8"><title>Stub · ${host}</title><h1 data-testid="stub-page">${host}</h1><p>${escapeHtml(url)}</p>`;
}

/**
 * Runs inside the service worker. Replaces the two APIs whose real behaviour
 * depends on the desktop the tests happen to run on: the screen-lock state,
 * and notifications, which would otherwise pop up in macOS Notification Centre.
 */
function installWorkerStubs(idleState: IdleState): void {
  const scope = self as unknown as WorkerScope;
  if (scope.__dblStubs) {
    scope.__dblStubs.idleState = idleState;
    return;
  }
  const state: WorkerStubState = { idleState, notifications: [] };
  scope.__dblStubs = state;

  // Both calling conventions are served: a callback and the returned promise.
  Object.assign(chrome.idle, {
    queryState(_seconds: number, callback?: (current: IdleState) => void): Promise<IdleState> {
      callback?.(state.idleState);
      return Promise.resolve(state.idleState);
    },
  });
  Object.assign(chrome.notifications, {
    create(...args: unknown[]): Promise<string> {
      const callback = typeof args.at(-1) === 'function' ? (args.pop() as (id: string) => void) : undefined;
      const options = args.pop() as chrome.notifications.NotificationOptions;
      const id = typeof args[0] === 'string' && args[0] !== '' ? args[0] : crypto.randomUUID();
      const before = state.notifications.find((shown) => shown.id === id);
      state.notifications = state.notifications.filter((shown) => shown !== before);
      state.notifications.push({
        id,
        title: options.title ?? '',
        message: options.message ?? '',
        buttons: (options.buttons ?? []).map((button) => button.title),
        cleared: false,
        times: (before?.times ?? 0) + 1,
      });
      callback?.(id);
      return Promise.resolve(id);
    },
    clear(id: string, callback?: (wasCleared: boolean) => void): Promise<boolean> {
      const shown = state.notifications.find((entry) => entry.id === id && !entry.cleared);
      if (shown) shown.cleared = true;
      callback?.(shown !== undefined);
      return Promise.resolve(shown !== undefined);
    },
  });
}

export class ExtensionHarness {
  readonly id = EXTENSION_ID;
  readonly baseUrl = `chrome-extension://${EXTENSION_ID}`;

  /** Drives the hook the test build exposes on the worker as `self.__dbl`. */
  readonly dbl: WorkerHook = {
    syncAll: () => this.callHook('syncAll'),
    runScheduler: () => this.callHook('runScheduler'),
    runDue: () => this.callHook('runDue'),
    tick: () => this.callHook('tick'),
  };

  /** Console output and uncaught errors of the worker and of every page, for failure reports. */
  readonly log: string[] = [];

  private readonly profileDir: string;
  private readonly headless: boolean;
  private readonly extensionDir: string;
  private current: BrowserContext | undefined;
  private installTab: Page | undefined;
  private idleState: IdleState = 'active';
  private readonly external: ExternalRequest[] = [];

  constructor(profileDir: string, headless: boolean, extensionDir = EXTENSION_DIR) {
    this.profileDir = profileDir;
    this.headless = headless;
    this.extensionDir = extensionDir;
  }

  get context(): BrowserContext {
    if (!this.current) throw new Error('The browser is not running');
    return this.current;
  }

  /** The options tab the extension opened by itself after this launch, if it did. */
  get installPage(): Page | undefined {
    return this.installTab;
  }

  // ----- Lifecycle ---------------------------------------------------------

  async launch(): Promise<void> {
    if (!existsSync(path.join(this.extensionDir, 'manifest.json'))) {
      throw new Error(`No extension build in ${this.extensionDir}. Run "npm run build:test" (npm run test:e2e does it for you).`);
    }
    const context = await chromium.launchPersistentContext(this.profileDir, {
      channel: 'chromium',
      headless: this.headless,
      // Fixes clock and date formatting in pages and worker alike; the time zone stays the machine's.
      locale: 'en-US',
      args: [
        `--disable-extensions-except=${this.extensionDir}`,
        `--load-extension=${this.extensionDir}`,
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
      ],
    });
    this.current = context;
    try {
      await this.answerExternalHostsLocally(context);
      // Covers the pages and the service worker alike.
      context.on('console', (message) => this.log.push(`[${message.type()}] ${message.text()}`));
      context.on('weberror', (error) => this.log.push(`[uncaught] ${error.error().message}`));
      await this.worker();
      this.installTab = await this.findInstallTab();
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  /** Quits the browser and starts it again on the same profile. */
  async restart(): Promise<void> {
    await this.close();
    await this.launch();
  }

  async close(): Promise<void> {
    const context = this.current;
    this.current = undefined;
    this.installTab = undefined;
    await context?.close();
  }

  // ----- Service worker ----------------------------------------------------

  /**
   * The live service worker, with the idle and notification stubs in place.
   * The stubs are checked on every call: after stopWorker() Playwright hands
   * out the same Worker object for what is a new, unstubbed JavaScript world.
   */
  async worker(): Promise<Worker> {
    const mine = (candidate: Worker): boolean => this.isMine(candidate);
    let worker = this.context.serviceWorkers().find(mine);
    if (!worker) {
      try {
        worker = await this.context.waitForEvent('serviceworker', { predicate: mine, timeout: WORKER_START_TIMEOUT_MS });
      } catch {
        const others = this.context.serviceWorkers().map((other) => other.url());
        throw new Error(
          `The extension's service worker did not start. Expected id ${this.id} from ${this.extensionDir}` +
            (others.length > 0 ? `; found ${others.join(', ')}` : '; no extension worker is running'),
        );
      }
    }
    await worker.evaluate(installWorkerStubs, this.idleState);
    return worker;
  }

  /**
   * Stops the worker the way Chrome does after 30 idle seconds: everything it
   * held in memory is gone, and the next event (an alarm, a message) starts a
   * new one. That new worker runs before the stubs can be put back, so a test
   * that expects it to open a meeting should first switch off the "Joining"
   * notification and the lock-screen hold.
   */
  async stopWorker(): Promise<void> {
    const page = this.extensionPages()[0] ?? (await this.openOptions());
    const session = await this.context.newCDPSession(page);
    try {
      await session.send('ServiceWorker.enable');
      const stopped = new Promise<void>((resolve) => {
        session.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
          if (versions.some((version) => version.runningStatus === 'stopped')) resolve();
        });
      });
      await session.send('ServiceWorker.stopAllWorkers');
      await stopped;
    } finally {
      await session.detach();
    }
  }

  private isMine(worker: Worker): boolean {
    return worker.url().startsWith(`${this.baseUrl}/`);
  }

  private async callHook(name: keyof WorkerHook): Promise<void> {
    const worker = await this.worker();
    await worker.evaluate(async (method) => {
      const run = (self as unknown as WorkerScope).__dbl?.[method];
      if (!run) throw new Error(`self.__dbl.${method} is missing: is this the test build?`);
      await run();
    }, name);
  }

  // ----- Pages and tabs ----------------------------------------------------

  /** Opens the popup as an ordinary tab. */
  async openPopup(): Promise<Page> {
    return this.openExtensionPage('popup.html');
  }

  /** The options page: the tab that is already open if there is one, else a new tab. */
  async openOptions(): Promise<Page> {
    const open = this.extensionPages().find((page) => page.url().startsWith(`${this.baseUrl}/options.html`));
    if (!open) return this.openExtensionPage('options.html');
    await open.bringToFront();
    return open;
  }

  /**
   * Resolves with the first tab whose URL matches, once its document is there.
   * Covers tabs the extension opens with chrome.tabs.create or chrome.windows.create.
   */
  async waitForTab(matcher: UrlMatcher, options: { timeout?: number } = {}): Promise<Page> {
    const timeout = options.timeout ?? 15_000;
    const deadline = Date.now() + timeout;
    for (;;) {
      const page = this.context.pages().find((candidate) => matches(matcher, candidate.url()));
      if (page) {
        await page.waitForLoadState('domcontentloaded');
        return page;
      }
      if (Date.now() >= deadline) {
        const open = this.context.pages().map((candidate) => candidate.url());
        throw new Error(`No tab matching ${String(matcher)} within ${timeout} ms. Open tabs:\n  ${open.join('\n  ')}`);
      }
      await sleep(POLL_MS);
    }
  }

  /** Every tab as the extension sees it, ordered by window and position. */
  async tabs(): Promise<TabInfo[]> {
    const worker = await this.worker();
    const tabs = await worker.evaluate(async () =>
      (await chrome.tabs.query({})).map((tab) => ({
        id: tab.id ?? -1,
        windowId: tab.windowId,
        index: tab.index,
        active: tab.active,
        // An error page still reports the address that was asked for.
        url: tab.url || tab.pendingUrl || '',
        title: tab.title ?? '',
      })),
    );
    return tabs.sort((a, b) => a.windowId - b.windowId || a.index - b.index);
  }

  /** Requests to anything but the mock server; each was answered with the stub page. */
  externalRequests(): ExternalRequest[] {
    return [...this.external];
  }

  // ----- Talking to the extension -----------------------------------------

  /** Sends a message the way the popup and options pages do, and unwraps the envelope. */
  async send<T extends ExtensionRequest['type']>(
    request: Extract<ExtensionRequest, { type: T }>,
  ): Promise<ResponseMap[T]> {
    const page = this.extensionPages()[0] ?? (await this.openOptions());
    const response = await page.evaluate(
      (message) => chrome.runtime.sendMessage<ExtensionRequest, ExtensionResponse | undefined>(message),
      request as ExtensionRequest,
    );
    if (!response) throw new Error(`The worker did not answer ${request.type}`);
    if (!response.ok) throw new Error(response.error);
    return response.data as ResponseMap[T];
  }

  /** Raw chrome.storage.local, for checks on what is persisted. */
  async storage(): Promise<Partial<StoredState>> {
    const worker = await this.worker();
    return worker.evaluate(() => chrome.storage.local.get(null) as Promise<Partial<StoredState>>);
  }

  async badge(): Promise<Badge> {
    const worker = await this.worker();
    return worker.evaluate(async () => {
      const [red = 0, green = 0, blue = 0] = await chrome.action.getBadgeBackgroundColor({});
      const hex = [red, green, blue].map((channel) => channel.toString(16).padStart(2, '0')).join('');
      return {
        text: await chrome.action.getBadgeText({}),
        color: `#${hex.toUpperCase()}`,
        title: await chrome.action.getTitle({}),
      };
    });
  }

  async alarms(): Promise<AlarmInfo[]> {
    const worker = await this.worker();
    return worker.evaluate(async () =>
      (await chrome.alarms.getAll()).map(({ name, scheduledTime, periodInMinutes }) => ({ name, scheduledTime, periodInMinutes })),
    );
  }

  // ----- Desktop stand-ins -------------------------------------------------

  /** Notifications the extension asked for since the worker started, oldest first. */
  async notifications(): Promise<ShownNotification[]> {
    const worker = await this.worker();
    return worker.evaluate(() => (self as unknown as WorkerScope).__dblStubs?.notifications ?? []);
  }

  /** Clicks a notification's body, or one of its buttons when an index is given. */
  async clickNotification(id: string, buttonIndex?: number): Promise<void> {
    const worker = await this.worker();
    await worker.evaluate(
      ([notificationId, button]) => {
        // Extension events can be fired from inside the extension; the typings just do not list it.
        const fire = (event: unknown, ...args: unknown[]): void =>
          (event as { dispatch(...eventArgs: unknown[]): void }).dispatch(...args);
        if (button === null) fire(chrome.notifications.onClicked, notificationId);
        else fire(chrome.notifications.onButtonClicked, notificationId, button);
      },
      [id, buttonIndex ?? null] as const,
    );
  }

  /** Sets what chrome.idle reports and tells the extension about the change, like a lock or unlock. */
  async setIdleState(state: IdleState): Promise<void> {
    this.idleState = state;
    const worker = await this.worker();
    await worker.evaluate((next) => {
      const stubs = (self as unknown as WorkerScope).__dblStubs;
      if (stubs) stubs.idleState = next;
      (chrome.idle.onStateChanged as unknown as { dispatch(state: string): void }).dispatch(next);
    }, state);
  }

  // ----- Internals ---------------------------------------------------------

  private extensionPages(): Page[] {
    return this.context.pages().filter((page) => page.url().startsWith(`${this.baseUrl}/`));
  }

  private async openExtensionPage(file: string): Promise<Page> {
    const page = await this.context.newPage();
    await page.goto(`${this.baseUrl}/${file}`);
    return page;
  }

  /** On install the extension opens its options page by itself; wait so later tab checks start from a settled state. */
  private async findInstallTab(): Promise<Page | undefined> {
    const deadline = Date.now() + INSTALL_TAB_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const page = this.extensionPages().find((candidate) => candidate.url().startsWith(`${this.baseUrl}/options.html`));
      if (page) {
        await page.waitForLoadState('domcontentloaded');
        return page;
      }
      await sleep(POLL_MS);
    }
    return undefined;
  }

  /**
   * Answers every https request with a tiny local page. This is done on the
   * browser target because page-level interception attaches too late for tabs
   * the extension creates. The mock server is plain http and is not touched.
   */
  private async answerExternalHostsLocally(context: BrowserContext): Promise<void> {
    const browser = context.browser();
    if (!browser) throw new Error('This Playwright version gives a persistent context no browser handle');
    const session = await browser.newBrowserCDPSession();
    session.on('Fetch.requestPaused', (event) => {
      const { url } = event.request;
      this.external.push({ url, resourceType: event.resourceType });
      this.fulfil(session, event.requestId, event.resourceType === 'Document' ? stubPage(url) : undefined);
    });
    await session.send('Fetch.enable', { patterns: [{ urlPattern: 'https://*' }] });
  }

  private fulfil(session: CDPSession, requestId: string, html: string | undefined): void {
    const reply =
      html === undefined
        ? { requestId, responseCode: 204 }
        : {
            requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
            body: Buffer.from(html).toString('base64'),
          };
    // The tab can be closed while its request is paused; there is nobody left to answer then.
    session.send('Fetch.fulfillRequest', reply).catch(() => undefined);
  }
}

interface WorkerFixtures {
  mockServer: MockGoogle;
}

interface TestFixtures {
  /**
   * `test.use({ oauthClient: 'missing' })` runs the extension the way it is
   * before the user has put a Google OAuth client into .env.
   */
  oauthClient: 'configured' | 'missing';
  /** The mock Google server, reset before every test. */
  mock: MockGoogle;
  /** Chromium on a fresh profile with the extension loaded. */
  ext: ExtensionHarness;
  context: BrowserContext;
  extensionId: string;
  serviceWorker: Worker;
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  mockServer: [
    // Playwright insists on a destructuring pattern, even for a fixture that needs nothing.
    async ({}, use) => {
      const server = await startMockGoogle();
      try {
        await use(server);
      } finally {
        await server.stop();
      }
    },
    { scope: 'worker' },
  ],

  oauthClient: ['configured', { option: true }],

  mock: async ({ mockServer }, use) => {
    mockServer.reset();
    await use(mockServer);
  },

  // Depends on `mock` so that Google is up and empty before the extension's first sync.
  ext: async ({ mock: _mock, headless, oauthClient }, use, testInfo) => {
    const profileDir = await mkdtemp(path.join(os.tmpdir(), 'dbl-e2e-'));
    const variantDir = oauthClient === 'missing' ? await mkdtemp(path.join(os.tmpdir(), 'dbl-e2e-build-')) : undefined;
    const harness = new ExtensionHarness(profileDir, headless, variantDir);
    try {
      if (variantDir) await buildWithoutClientId(variantDir);
      await harness.launch();
      await use(harness);
      if (testInfo.status !== testInfo.expectedStatus && harness.log.length > 0) {
        await testInfo.attach('extension-log', { body: harness.log.join('\n'), contentType: 'text/plain' });
      }
    } finally {
      await harness.close();
      await rm(profileDir, { recursive: true, force: true });
      if (variantDir) await rm(variantDir, { recursive: true, force: true });
    }
  },

  context: async ({ ext }, use) => {
    await use(ext.context);
  },

  extensionId: async ({ ext }, use) => {
    await use(ext.id);
  },

  serviceWorker: async ({ ext }, use) => {
    await use(await ext.worker());
  },
});
