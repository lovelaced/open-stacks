// Spaces requests out so that no host is asked more often than agreed.

/** Time as the limiter sees it. Tests pass one they can move by hand. */
export interface Clock {
  /** Milliseconds from some fixed point. */
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

interface Line {
  /** When the last request to this host started. */
  last: number;
  /** Settles when the caller at the back of the line has started. */
  tail: Promise<void>;
}

/**
 * Hands out turns per host. Starts for one host are at least `1000 / rate`
 * milliseconds apart (rounded up to a whole millisecond), measured when each
 * one really starts, so any one second holds at most `rate` of them. A stall
 * does not get made up for with a burst afterwards.
 */
export class RateLimiter {
  private readonly clock: Clock;
  private readonly rateOf: (host: string) => number;
  private readonly lines = new Map<string, Line>();

  /** `rateOf` gives the most requests per second for a host. */
  constructor(clock: Clock, rateOf: (host: string) => number) {
    this.clock = clock;
    this.rateOf = rateOf;
  }

  /** Resolves when the caller may start a request to `host`. Callers go in the order they asked. */
  turn(host: string): Promise<void> {
    const rate = this.rateOf(host);
    if (!(rate > 0)) throw new Error(`the rate for ${host} must be above zero`);
    const gap = Math.ceil(1000 / rate);
    let line = this.lines.get(host);
    if (!line) {
      line = { last: -Infinity, tail: Promise.resolve() };
      this.lines.set(host, line);
    }
    const mine = line;
    const turn = mine.tail.then(async () => {
      for (;;) {
        const wait = mine.last + gap - this.clock.now();
        if (wait <= 0) break;
        // A timer may fire a little early, so look again after every sleep.
        await this.clock.sleep(wait);
      }
      mine.last = this.clock.now();
    });
    mine.tail = turn;
    return turn;
  }
}
