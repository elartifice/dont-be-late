/**
 * Diagnostics log: the console plus a ring buffer in chrome.storage.session,
 * so the options page can show what happened even after the worker was
 * restarted. Session storage is cleared when the browser closes, which is the
 * right lifetime for a log. Callers must never pass tokens, codes or secrets.
 */
import { MAX_LOG_ENTRIES } from '../shared/constants';
import type { LogEntry } from '../shared/types';

const STORAGE_KEY = 'log';
const MAX_DETAIL_LENGTH = 500;

/** Appends are chained so that two entries written together are both kept. */
let queue: Promise<void> = Promise.resolve();

async function readEntries(): Promise<LogEntry[]> {
  const stored = await chrome.storage.session.get(STORAGE_KEY);
  const entries: unknown = stored[STORAGE_KEY];
  return Array.isArray(entries) ? (entries as LogEntry[]) : [];
}

async function append(entry: LogEntry): Promise<void> {
  const entries = await readEntries();
  entries.push(entry);
  await chrome.storage.session.set({ [STORAGE_KEY]: entries.slice(-MAX_LOG_ENTRIES) });
}

function write(level: LogEntry['level'], message: string, detail?: string): void {
  const entry: LogEntry = { at: Date.now(), level, message };
  if (detail) entry.detail = detail.slice(0, MAX_DETAIL_LENGTH);
  console[level](`[Don't Be Late] ${message}`, entry.detail ?? '');
  // Logging is never worth failing for, and never worth waiting for.
  queue = queue.then(() => append(entry)).catch(() => undefined);
}

export function info(message: string, detail?: string): void {
  write('info', message, detail);
}

export function warn(message: string, detail?: string): void {
  write('warn', message, detail);
}

export function error(message: string, detail?: string): void {
  write('error', message, detail);
}

/** Recent entries, newest first. */
export async function readLog(): Promise<LogEntry[]> {
  await queue;
  return (await readEntries()).reverse();
}
