import { describe, expect, it } from 'vitest';
import { badgeCountdown, dayLabel, formatAgo, formatClock, formatCountdown, formatRange, pauseLabel } from '../../src/core/time';
import { at, HOUR, MIN } from './helpers';

const NOW = at(2030, 5, 14, 9, 0);

describe('formatCountdown', () => {
  it.each([
    [30_000, 'in under a minute'],
    [59_999, 'in under a minute'],
    [MIN, 'in 1 min'],
    [12 * MIN, 'in 12 min'],
    [59 * MIN, 'in 59 min'],
    [HOUR, 'in 1 h'],
    [2 * HOUR + 5 * MIN, 'in 2 h 5 min'],
  ])('start in %i ms -> %s', (delta, text) => {
    expect(formatCountdown(NOW + delta, NOW)).toBe(text);
  });
  it('says now within a minute either side of the start', () => {
    expect(formatCountdown(NOW, NOW)).toBe('now');
    expect(formatCountdown(NOW - 30_000, NOW)).toBe('now');
  });
  it('says started N ago afterwards', () => {
    expect(formatCountdown(NOW - 3 * MIN, NOW)).toBe('started 3 min ago');
    expect(formatCountdown(NOW - 90 * MIN, NOW)).toBe('started 1 h 30 min ago');
  });
});

describe('badgeCountdown', () => {
  it.each([
    [-5 * MIN, 'now'],
    [0, 'now'],
    [1, '1m'],
    [MIN, '1m'],
    [MIN + 1, '2m'],
    [5 * MIN, '5m'],
    [45 * MIN, '45m'],
    [HOUR, '1h'],
    [HOUR + 59 * MIN, '1h'],
    [3 * HOUR, '3h'],
  ])('start in %i ms -> %s', (delta, text) => {
    expect(badgeCountdown(NOW + delta, NOW)).toBe(text);
  });
  it('never exceeds four characters within a day', () => {
    for (let m = 0; m <= 24 * 60; m += 7) expect(badgeCountdown(NOW + m * MIN, NOW).length).toBeLessThanOrEqual(4);
  });
});

describe('dayLabel', () => {
  it('says Today for later the same day, including just before midnight', () => {
    expect(dayLabel(at(2030, 5, 14, 23, 59), NOW, 'en-US')).toBe('Today');
    expect(dayLabel(at(2030, 5, 14, 0, 0), NOW, 'en-US')).toBe('Today');
  });
  it('says Tomorrow for the next calendar day', () => {
    expect(dayLabel(at(2030, 5, 15, 0, 1), at(2030, 5, 14, 23, 59), 'en-US')).toBe('Tomorrow');
    expect(dayLabel(at(2030, 5, 15, 9), NOW, 'en-US')).toBe('Tomorrow');
  });
  it('uses weekday and date otherwise', () => {
    const label = dayLabel(at(2030, 5, 17, 9), NOW, 'en-US');
    expect(label).toContain('Friday');
    expect(label).toContain('17');
  });
});

describe('formatAgo', () => {
  it('handles never, just now and elapsed time', () => {
    expect(formatAgo(0, NOW)).toBe('never');
    expect(formatAgo(NOW - 30_000, NOW)).toBe('just now');
    expect(formatAgo(NOW - 2 * MIN, NOW)).toBe('2 min ago');
    expect(formatAgo(NOW - 3 * HOUR, NOW)).toBe('3 h ago');
  });
});

describe('formatClock / formatRange', () => {
  it('formats with a fixed locale', () => {
    expect(formatClock(at(2030, 5, 14, 15, 5), 'en-US').replace(/\s/g, ' ')).toBe('3:05 PM');
    expect(formatRange(at(2030, 5, 14, 9, 0), at(2030, 5, 14, 9, 30), 'en-US').replace(/\s/g, ' ')).toBe('9:00 AM – 9:30 AM');
  });
});

describe('pauseLabel', () => {
  it('is empty when not paused or the pause has ended', () => {
    expect(pauseLabel(0, NOW, 'en-US')).toBe('');
    expect(pauseLabel(NOW - 1, NOW, 'en-US')).toBe('');
    expect(pauseLabel(NOW, NOW, 'en-US')).toBe('');
  });
  it('says Paused for an indefinite pause', () => {
    expect(pauseLabel(-1, NOW, 'en-US')).toBe('Paused');
  });
  it('says the end time for a pause ending today', () => {
    expect(pauseLabel(at(2030, 5, 14, 15, 0), NOW, 'en-US').replace(/\s/g, ' ')).toBe('Paused until 3:00 PM');
  });
  it('includes the day for a pause ending another day', () => {
    expect(pauseLabel(at(2030, 5, 15, 8, 0), NOW, 'en-US').replace(/\s/g, ' ')).toBe('Paused until Tomorrow 8:00 AM');
  });
});

describe('popup countdown and toolbar badge agree', () => {
  it.each([61, 80, 119, 120, 121, 599, 3540].map((seconds) => [seconds]))('at %i seconds before the start', (seconds) => {
    const start = NOW + seconds * 1000;
    const minutes = Math.ceil(seconds / 60);
    expect(formatCountdown(start, NOW)).toBe(`in ${minutes} min`);
    expect(badgeCountdown(start, NOW)).toBe(`${minutes}m`);
  });
  it('counts elapsed time in whole minutes already passed', () => {
    expect(formatCountdown(NOW - 119_000, NOW)).toBe('started 1 min ago');
    expect(formatAgo(NOW - 119_000, NOW)).toBe('1 min ago');
  });
});
