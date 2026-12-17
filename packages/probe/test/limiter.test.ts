import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { RateLimiter } from '../src/limiter.ts';
import { FakeClock } from './helpers.ts';

interface Arrival {
  host: string;
  /** Milliseconds after the one before it. */
  after: number;
}

/** Lets each arrival ask for a turn at its time and records when every turn starts, per host. */
async function simulate(clock: FakeClock, rateOf: (host: string) => number, arrivals: Arrival[]): Promise<Map<string, { asked: number; started: number }[]>> {
  const limiter = new RateLimiter(clock, rateOf);
  const log = new Map<string, { asked: number; started: number }[]>();
  const feed = (async () => {
    for (const { host, after } of arrivals) {
      if (after > 0) await clock.sleep(after);
      const asked = clock.now();
      void limiter.turn(host).then(() => {
        const list = log.get(host) ?? [];
        list.push({ asked, started: clock.now() });
        log.set(host, list);
      });
    }
  })();
  await clock.run();
  await feed;
  return log;
}

/** The most starts that fall in any stretch of 1,000 ms. */
function busiestSecond(starts: number[]): number {
  let most = 0;
  for (let i = 0, j = 0; i < starts.length; i++) {
    while (starts[i]! - starts[j]! >= 1000) j++;
    most = Math.max(most, i - j + 1);
  }
  return most;
}

const arrivalsArb = fc.array(fc.record({ host: fc.constantFrom('a', 'b', 'c'), after: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 40 }), fc.integer({ min: 0, max: 1500 })) }), { minLength: 1, maxLength: 120 });

describe('rate limiter', () => {
  it('never lets more than the rate start in any one second, per host', async () => {
    await fc.assert(
      fc.asyncProperty(arrivalsArb, fc.integer({ min: 1, max: 20 }), fc.integer({ min: 1, max: 20 }), async (arrivals, rateA, rateOther) => {
        const rateOf = (host: string): number => (host === 'a' ? rateA : rateOther);
        const log = await simulate(new FakeClock(), rateOf, arrivals);
        let started = 0;
        for (const [host, turns] of log) {
          started += turns.length;
          expect(busiestSecond(turns.map((t) => t.started))).toBeLessThanOrEqual(rateOf(host));
          turns.forEach((turn, i) => {
            // Nobody starts before asking, and turns are taken in the order they were asked for.
            expect(turn.started).toBeGreaterThanOrEqual(turn.asked);
            if (i > 0) expect(turn.asked).toBeGreaterThanOrEqual(turns[i - 1]!.asked);
          });
        }
        expect(started).toBe(arrivals.length);
      }),
      { numRuns: 200 },
    );
  });

  it('holds the limit when timers fire early', async () => {
    await fc.assert(
      fc.asyncProperty(arrivalsArb, fc.integer({ min: 1, max: 20 }), async (arrivals, rate) => {
        const log = await simulate(new FakeClock(0.6), () => rate, arrivals);
        for (const turns of log.values()) expect(busiestSecond(turns.map((t) => t.started))).toBeLessThanOrEqual(rate);
      }),
      { numRuns: 100 },
    );
  });

  it('does not hold anyone back without a reason', async () => {
    const burst: Arrival[] = Array.from({ length: 17 }, () => ({ host: 'a', after: 0 }));
    const log = await simulate(new FakeClock(), () => 8, [...burst, { host: 'b', after: 0 }, { host: 'a', after: 5000 }]);
    const a = log.get('a')!.map((t) => t.started);
    // Eight a second means one every 125 ms, the first at once.
    expect(a.slice(0, 17)).toEqual(Array.from({ length: 17 }, (_, i) => i * 125));
    // Another host does not wait for this one, and a host left idle starts at once again.
    expect(log.get('b')![0]!.started).toBe(0);
    expect(a[17]).toBe(log.get('a')![17]!.asked);
  });

  it('does not make up for a stall with a burst', async () => {
    const clock = new FakeClock();
    const limiter = new RateLimiter(clock, () => 4);
    const starts: number[] = [];
    // Ten callers queue up, and the first sleep takes ten times as long as asked.
    const realSleep = clock.sleep.bind(clock);
    let stalled = false;
    clock.sleep = (ms) => {
      if (stalled) return realSleep(ms);
      stalled = true;
      return realSleep(ms * 10);
    };
    for (let i = 0; i < 10; i++) void limiter.turn('a').then(() => starts.push(clock.now()));
    await clock.run();
    expect(starts.length).toBe(10);
    for (let i = 1; i < starts.length; i++) expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(250);
  });

  it('rounds the gap up, so a rate that does not divide a second is never passed', async () => {
    const log = await simulate(new FakeClock(), () => 3, Array.from({ length: 10 }, () => ({ host: 'a', after: 0 })));
    const starts = log.get('a')!.map((t) => t.started);
    expect(starts.slice(0, 4)).toEqual([0, 334, 668, 1002]);
    expect(busiestSecond(starts)).toBe(3);
  });

  it('refuses a rate of zero', () => {
    expect(() => new RateLimiter(new FakeClock(), () => 0).turn('a')).toThrow();
  });
});
