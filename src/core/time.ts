const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export function formatClock(ms: number, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(ms);
}

export function formatRange(startMs: number, endMs: number, locale?: string): string {
  return `${formatClock(startMs, locale)} – ${formatClock(endMs, locale)}`;
}

function duration(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/**
 * "in 12 min", "in 2 h 5 min", "now", "started 3 min ago".
 * Time remaining rounds up and time elapsed rounds down, the same way the
 * toolbar badge counts, so the two never disagree.
 */
export function formatCountdown(startMs: number, now: number): string {
  const delta = startMs - now;
  if (delta > 0) return delta < MINUTE ? 'in under a minute' : `in ${duration(Math.ceil(delta / MINUTE))}`;
  if (delta > -MINUTE) return 'now';
  return `started ${duration(Math.floor(-delta / MINUTE))} ago`;
}

/** Text for the toolbar badge, at most four characters. */
export function badgeCountdown(startMs: number, now: number): string {
  const delta = startMs - now;
  if (delta <= 0) return 'now';
  if (delta < HOUR) return `${Math.ceil(delta / MINUTE)}m`;
  return `${Math.floor(delta / HOUR)}h`;
}

function startOfDay(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** "Today", "Tomorrow", otherwise the weekday and date. */
export function dayLabel(ms: number, now: number, locale?: string): string {
  const days = Math.round((startOfDay(ms) - startOfDay(now)) / (24 * HOUR));
  if (days === 0) return 'Today';
  if (days === 1) return 'Tomorrow';
  return new Intl.DateTimeFormat(locale, { weekday: 'long', month: 'short', day: 'numeric' }).format(ms);
}

/** "2 min ago", "just now", "never". */
export function formatAgo(ms: number, now: number): string {
  if (!ms) return 'never';
  const delta = now - ms;
  if (delta < MINUTE) return 'just now';
  return `${duration(Math.floor(delta / MINUTE))} ago`;
}

/** Describes a pause: "", "Paused", "Paused until 3:00 PM". */
export function pauseLabel(pauseUntil: number, now: number, locale?: string): string {
  if (pauseUntil === -1) return 'Paused';
  if (pauseUntil > now) {
    const sameDay = startOfDay(pauseUntil) === startOfDay(now);
    const when = sameDay ? formatClock(pauseUntil, locale) : `${dayLabel(pauseUntil, now, locale)} ${formatClock(pauseUntil, locale)}`;
    return `Paused until ${when}`;
  }
  return '';
}
