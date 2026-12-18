import { mergeBuckets } from '../core/merge';
import { isPaused, nextToOpen, toViewEvents } from '../core/policy';
import { badgeCountdown, formatClock, formatCountdown, pauseLabel } from '../core/time';
import { BADGE_COUNTDOWN_WINDOW_MS } from '../shared/constants';
import { load } from '../shared/storage';
import type { StoredState } from '../shared/storage';

const NAME = "Don't Be Late";
const RED = '#D93025';
const AMBER = '#E37400';
const INDIGO = '#4F46E5';
const GREY = '#5F6368';
const MINUTE = 60_000;

interface BadgeLook {
  text: string;
  /** Not needed when the badge is empty. */
  color?: string;
  title: string;
}

type BadgeState = Pick<StoredState, 'accounts' | 'buckets' | 'settings' | 'overrides' | 'handled' | 'pauseUntil'>;

function countdownColor(msToStart: number): string {
  if (msToStart <= MINUTE) return RED;
  if (msToStart <= 5 * MINUTE) return AMBER;
  return INDIGO;
}

/** Most urgent thing first: a broken account, then the pause, then the next meeting. */
function badgeLook(state: BadgeState, now: number): BadgeLook {
  const broken = state.accounts.filter((account) => account.status === 'needs_reconnect');
  if (broken.length > 0) {
    const who = broken.length === 1 ? `${broken[0]?.email ?? 'An account'} needs` : `${broken.length} accounts need`;
    return { text: '!', color: RED, title: `${NAME}: ${who} reconnecting. Open the options to fix it.` };
  }
  if (isPaused(state.pauseUntil, now)) {
    return {
      text: 'II',
      color: GREY,
      title: `${NAME}: ${pauseLabel(state.pauseUntil, now)}. Meetings will not open by themselves.`,
    };
  }
  const events = toViewEvents({
    events: mergeBuckets(Object.values(state.buckets), state.accounts),
    settings: state.settings,
    overrides: state.overrides,
    handled: state.handled,
    pauseUntil: state.pauseUntil,
    now,
  });
  const next = nextToOpen(events);
  if (!next) {
    const hint =
      state.accounts.length === 0 ? 'connect a Google account to get started' : 'nothing to open in the next 24 hours';
    return { text: '', title: `${NAME}: ${hint}` };
  }
  const title = `${NAME}: ${next.title} ${formatCountdown(next.startMs, now)} (${formatClock(next.startMs)})`;
  const msToStart = next.startMs - now;
  if (msToStart > BADGE_COUNTDOWN_WINDOW_MS) return { text: '', title };
  return { text: badgeCountdown(next.startMs, now), color: countdownColor(msToStart), title };
}

export async function refreshBadge(): Promise<void> {
  const state = await load('accounts', 'buckets', 'settings', 'overrides', 'handled', 'pauseUntil');
  const look = badgeLook(state, Date.now());
  await Promise.all([
    chrome.action.setBadgeText({ text: look.text }),
    chrome.action.setTitle({ title: look.title }),
    ...(look.color
      ? [
          chrome.action.setBadgeBackgroundColor({ color: look.color }),
          chrome.action.setBadgeTextColor({ color: '#FFFFFF' }),
        ]
      : []),
  ]);
}
