/**
 * One mutex for every read-modify-write of chrome.storage.local.
 *
 * Storage calls are asynchronous, so two handlers that each "read, change,
 * write" can interleave and the later write silently undoes the earlier one.
 * Everything that changes stored state reads it again inside withLock, and
 * nothing slow (network, sign-in windows) ever runs while the lock is held.
 *
 * The lock lives in memory. That is enough because the service worker is the
 * only writer and Chrome runs a single instance of it; a worker that is killed
 * takes its queue with it, and each storage write is atomic on its own.
 *
 * Not re-entrant: calling withLock from inside fn would wait on itself.
 */
let tail: Promise<unknown> = Promise.resolve();

export function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = tail.then(fn);
  // The queue must keep moving after a failure; the caller still sees it through `run`.
  tail = run.catch(() => undefined);
  return run;
}
