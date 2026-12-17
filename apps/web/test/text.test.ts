import { describe, expect, it } from 'vitest';
import { LIVE_GONE, LIVE_OK, LIVE_UNKNOWN, LIVE_UNREACHABLE } from '@open-stacks/format';
import { ago, checkedWords } from '../src/text.ts';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const hoursAgo = (hours: number): string => new Date(NOW - hours * 3_600_000).toISOString();

describe('ago', () => {
  it('counts in minutes, then hours, then days', () => {
    expect(ago(hoursAgo(0), NOW)).toBe('just now');
    expect(ago(hoursAgo(0.5), NOW)).toBe('30 minutes ago');
    expect(ago(hoursAgo(5), NOW)).toBe('5 hours ago');
    expect(ago(hoursAgo(72), NOW)).toBe('3 days ago');
  });
});

describe('when a stored result dates from', () => {
  const asOf = hoursAgo(5);

  it('gives the time of the check for a file the check reached', () => {
    expect(checkedWords({ status: LIVE_OK, lastSeenDays: 0, asOf }, NOW)).toBe('Checked 5 hours ago.');
    expect(checkedWords({ status: LIVE_UNREACHABLE, lastSeenDays: 0, asOf }, NOW)).toBe('Checked 5 hours ago.');
    expect(checkedWords({ status: LIVE_GONE, lastSeenDays: null, asOf }, NOW)).toBe('Checked 5 hours ago.');
  });

  it('does not pass off an older result as a fresh one', () => {
    // The latest check skipped this file, so its result is three days older than the check.
    expect(checkedWords({ status: LIVE_OK, lastSeenDays: 3, asOf }, NOW)).toBe('Checked 3 days ago.');
  });

  it('says when a file that is gone was last seen', () => {
    expect(checkedWords({ status: LIVE_GONE, lastSeenDays: 6, asOf }, NOW)).toBe('Last seen 6 days ago.');
  });

  it('says nothing when there is no result', () => {
    expect(checkedWords({ status: LIVE_UNKNOWN, lastSeenDays: null, asOf }, NOW)).toBe('');
    expect(checkedWords({ status: LIVE_OK, lastSeenDays: 0, asOf: null }, NOW)).toBe('');
  });
});
