import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { LIVE_GONE, LIVE_OK, LIVE_UNKNOWN, LIVE_UNREACHABLE } from '@open-stacks/format';
import type { LiveStatus } from '@open-stacks/format';
import { carry, decide, readable } from '../src/decide.ts';
import type { Finding, HostAnswer, RouterAnswer } from '../src/decide.ts';

const A = 'https://a.example';
const B = 'https://b.example';
const open = (origin: string): HostAnswer => ({ origin, status: 200, allowOrigin: '*' });
const closed = (origin: string): HostAnswer => ({ origin, status: 200 });
const missing = (origin: string): HostAnswer => ({ origin, status: 404, allowOrigin: '*' });
const nobody: RouterAnswer = { answered: 2, listed: 0 };
const someone: RouterAnswer = { answered: 1, listed: 3 };
const silent: RouterAnswer = { answered: 0, listed: 0 };
const seenLastWeek: Finding = { status: LIVE_OK, providers: [A], lastSeenDays: 7 };

describe('deciding a status', () => {
  it('is fetchable when a host has the file and lets any web page read it', () => {
    expect(decide([open(A)], null, null)).toEqual({ finding: { status: LIVE_OK, providers: [A], lastSeenDays: 0 }, settled: true });
  });

  it('lists every host a page can read from, sorted and once each', () => {
    const { finding } = decide([open(B), missing('https://c.example'), open(A), open(B), closed('https://d.example')], null, seenLastWeek);
    expect(finding).toEqual({ status: LIVE_OK, providers: [A, B], lastSeenDays: 0 });
  });

  it('is fetchable whatever else went wrong, as long as one host can be read', () => {
    const others: HostAnswer[] = [{ origin: B, status: 429 }, { origin: 'https://c.example', skipped: true }, { origin: 'https://d.example' }];
    expect(decide([...others, open(A)], silent, null).finding?.status).toBe(LIVE_OK);
  });

  it('only counts an allow-origin header that lets every site in', () => {
    expect(readable({ origin: A, status: 200, allowOrigin: ' * ' })).toBe(true);
    expect(readable({ origin: A, status: 206, allowOrigin: '*' })).toBe(true);
    expect(readable({ origin: A, status: 200, allowOrigin: 'https://some.site' })).toBe(false);
    expect(readable({ origin: A, status: 200, allowOrigin: 'null' })).toBe(false);
    expect(readable({ origin: A, status: 200 })).toBe(false);
    expect(readable({ origin: A, status: 404, allowOrigin: '*' })).toBe(false);
    expect(readable({ origin: A, allowOrigin: '*' })).toBe(false);
  });

  it('is out of reach when a host has the file but web pages may not read it', () => {
    expect(decide([closed(A)], nobody, seenLastWeek)).toEqual({ finding: { status: LIVE_UNREACHABLE, providers: [], lastSeenDays: 0 }, settled: true });
  });

  it('is out of reach when a router lists someone and no host can be read', () => {
    expect(decide([missing(A)], someone, null).finding).toEqual({ status: LIVE_UNREACHABLE, providers: [], lastSeenDays: 0 });
    expect(decide([], someone, null).finding?.status).toBe(LIVE_UNREACHABLE);
    // A host the router named that is down, broken or empty changes nothing.
    for (const answer of [{ origin: B }, { origin: B, status: 500 }, { origin: B, status: 404 }]) {
      expect(decide([missing(A), answer], someone, null).finding?.status).toBe(LIVE_UNREACHABLE);
    }
  });

  it('is gone when a router answered and nobody has the file', () => {
    expect(decide([missing(A)], nobody, null)).toEqual({ finding: { status: LIVE_GONE, providers: [] }, settled: true });
    expect(decide([], { answered: 1, listed: 0 }, null).finding?.status).toBe(LIVE_GONE);
    expect(decide([{ origin: A }, { origin: B, status: 504 }], nobody, null).finding?.status).toBe(LIVE_GONE);
  });

  it('keeps the day a gone file was last seen', () => {
    expect(decide([missing(A)], nobody, seenLastWeek).finding).toEqual({ status: LIVE_GONE, providers: [], lastSeenDays: 7 });
    const neverSeen: Finding = { status: LIVE_GONE, providers: [] };
    expect(decide([missing(A)], nobody, neverSeen).finding).toEqual({ status: LIVE_GONE, providers: [] });
  });

  it('keeps the earlier finding when no router could be reached', () => {
    expect(decide([missing(A)], silent, seenLastWeek)).toEqual({ finding: seenLastWeek, settled: false });
    expect(decide([missing(A)], null, seenLastWeek)).toEqual({ finding: seenLastWeek, settled: false });
    expect(decide([missing(A)], silent, null)).toEqual({ finding: null, settled: false });
    // Even a host that has the file is not enough: another host a page can read may exist.
    expect(decide([closed(A)], silent, seenLastWeek)).toEqual({ finding: seenLastWeek, settled: false });
  });

  it('decides nothing from a host that is turning requests away or was not asked', () => {
    for (const router of [nobody, someone]) {
      expect(decide([{ origin: A, status: 429 }], router, seenLastWeek)).toEqual({ finding: seenLastWeek, settled: false });
      expect(decide([{ origin: A, skipped: true }], router, null)).toEqual({ finding: null, settled: false });
      expect(decide([missing(B), { origin: A, status: 429 }], router, null).settled).toBe(false);
    }
  });

  it('holds its rules for any mix of answers', () => {
    const answer: fc.Arbitrary<HostAnswer> = fc
      .record({
        origin: fc.constantFrom(A, B, 'https://c.example'),
        status: fc.option(fc.constantFrom(200, 204, 301, 403, 404, 410, 429, 500, 503, 504), { nil: undefined }),
        allowOrigin: fc.option(fc.constantFrom('*', 'https://some.site', ''), { nil: undefined }),
        skipped: fc.boolean(),
      })
      .map(({ origin, status, allowOrigin, skipped }) => {
        if (skipped) return { origin, skipped: true };
        const out: HostAnswer = { origin };
        if (status !== undefined) out.status = status;
        if (status !== undefined && allowOrigin !== undefined) out.allowOrigin = allowOrigin;
        return out;
      });
    const router: fc.Arbitrary<RouterAnswer | null> = fc.option(fc.record({ answered: fc.integer({ min: 0, max: 2 }), listed: fc.integer({ min: 0, max: 4 }) }), { nil: null });
    const previous: fc.Arbitrary<Finding | null> = fc.option(
      fc.record({ status: fc.constantFrom<LiveStatus>(LIVE_UNKNOWN, LIVE_GONE, LIVE_UNREACHABLE, LIVE_OK), lastSeenDays: fc.option(fc.integer({ min: 0, max: 300 }), { nil: undefined }) }).map(({ status, lastSeenDays }) => {
        const finding: Finding = { status, providers: status === LIVE_OK ? [A] : [] };
        if (lastSeenDays !== undefined) finding.lastSeenDays = lastSeenDays;
        return finding;
      }),
      { nil: null },
    );
    fc.assert(
      fc.property(fc.array(answer, { maxLength: 5 }), router, previous, (hosts, routers, before) => {
        const { finding, settled } = decide(hosts, routers, before);
        const anyReadable = hosts.some(readable);
        expect(finding?.status === LIVE_OK && settled).toBe(anyReadable);
        if (!settled) {
          expect(finding).toBe(before);
          return;
        }
        expect(finding).not.toBeNull();
        if (finding!.status === LIVE_OK) {
          expect(finding!.providers.length).toBeGreaterThan(0);
          for (const origin of finding!.providers) expect(hosts.some((h) => h.origin === origin && readable(h))).toBe(true);
        } else {
          expect(finding!.providers).toEqual([]);
          // Only a router's answer can say a file is gone or out of reach.
          expect(routers !== null && routers.answered > 0).toBe(true);
          expect(hosts.some((h) => h.skipped || h.status === 429)).toBe(false);
        }
        if (finding!.status === LIVE_GONE) {
          expect(routers!.listed).toBe(0);
          expect(hosts.some((h) => h.status !== undefined && h.status >= 200 && h.status < 300)).toBe(false);
          expect(finding!.lastSeenDays).toBe(before?.lastSeenDays);
        } else {
          expect(finding!.lastSeenDays).toBe(0);
        }
        expect(finding!.status).not.toBe(LIVE_UNKNOWN);
      }),
      { numRuns: 1000 },
    );
  });
});

describe('carrying a finding forward', () => {
  it('adds the days since to the last sighting and leaves the rest alone', () => {
    expect(carry({ status: LIVE_OK, providers: [A], lastSeenDays: 0 }, 3)).toEqual({ status: LIVE_OK, providers: [A], lastSeenDays: 3 });
    expect(carry({ status: LIVE_GONE, providers: [], lastSeenDays: 40 }, 1)).toEqual({ status: LIVE_GONE, providers: [], lastSeenDays: 41 });
  });

  it('does not invent a sighting for a file that was never seen', () => {
    const moved = carry({ status: LIVE_GONE, providers: [] }, 5);
    expect(moved).toEqual({ status: LIVE_GONE, providers: [] });
    expect('lastSeenDays' in moved).toBe(false);
  });

  it('never moves a sighting closer when the earlier check is dated later', () => {
    expect(carry({ status: LIVE_OK, providers: [A], lastSeenDays: 2 }, -4).lastSeenDays).toBe(2);
  });
});
