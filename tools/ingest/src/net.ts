// A small, polite block fetcher: a rate limit per host, retries with backoff,
// a hard stop when a host keeps refusing, and a count of every byte received.

import type { CID } from 'multiformats/cid';
import { blockMatches } from './blocks.ts';

export interface FetcherOptions {
  userAgent: string;
  /** Requests per second allowed for each host. */
  rps: number;
  timeoutMs: number;
  /** Largest response body accepted. */
  maxBodyBytes: number;
  /** This many 429 or 403 answers in a row from one host stops the run. */
  refusalLimit: number;
  /** This many timeouts, network errors or 5xx answers in a row from one host stops the run. */
  failureLimit: number;
  /** Stop the run once this many bytes (headers and bodies) have come in. */
  budgetBytes: number;
  /** Shortest pause for a host after it answers 429 or 403. Default 5 seconds. */
  refusalPauseMs?: number;
  /** Pause before the second round of attempts; it doubles for each round after. Default 1 second. */
  backoffMs?: number;
}

export interface HostStats {
  requests: number;
  ok: number;
  /** Count per HTTP status, plus "timeout" and "network". */
  outcomes: Record<string, number>;
  bodyBytes: number;
  /** Response header bytes, estimated from the decoded header lines. */
  headerBytes: number;
  hashMismatches: number;
}

/** Thrown when going on would be rude or over budget. The cache keeps what was fetched. */
export class StopRun extends Error {
  override name = 'StopRun';
}

type Attempt = { ok: true; bytes: Uint8Array } | { ok: false; reason: string };

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function retryAfterMs(value: string | null): number {
  if (value === null) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? 0 : Math.max(0, date - Date.now());
}

async function readCapped(res: Response, cap: number): Promise<Uint8Array> {
  const declared = res.headers.get('content-length');
  if (declared !== null && Number(declared) > cap) {
    await res.body?.cancel();
    throw new Error(`body of ${declared} bytes is over the ${cap} byte cap`);
  }
  if (res.body === null) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > cap) {
      await reader.cancel();
      throw new Error(`body is over the ${cap} byte cap`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

class Host {
  stats: HostStats = { requests: 0, ok: 0, outcomes: {}, bodyBytes: 0, headerBytes: 0, hashMismatches: 0 };
  refusalsInARow = 0;
  failuresInARow = 0;
  private nextAt = 0;
  private pausedUntil = 0;
  private readonly intervalMs: number;

  constructor(rps: number) {
    // Ten percent slower than asked, so timer jitter never pushes a second over the limit.
    this.intervalMs = (1000 / rps) * 1.1;
  }

  /** Resolves when this caller may send its request. */
  async turn(): Promise<void> {
    for (;;) {
      const now = Date.now();
      const at = Math.max(now, this.nextAt, this.pausedUntil);
      this.nextAt = at + this.intervalMs;
      if (at > now) await sleep(at - now);
      if (Date.now() >= this.pausedUntil) return;
    }
  }

  pause(ms: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, Date.now() + ms);
  }

  count(outcome: string): void {
    this.stats.outcomes[outcome] = (this.stats.outcomes[outcome] ?? 0) + 1;
  }
}

export class BlockFetcher {
  private readonly options: FetcherOptions;
  private readonly hosts = new Map<string, Host>();
  private stopped: StopRun | undefined;

  constructor(options: FetcherOptions) {
    this.options = options;
  }

  private host(origin: string): Host {
    let host = this.hosts.get(origin);
    if (host === undefined) {
      host = new Host(this.options.rps);
      this.hosts.set(origin, host);
    }
    return host;
  }

  stats(): Record<string, HostStats> {
    return Object.fromEntries([...this.hosts].map(([origin, host]) => [origin, host.stats]));
  }

  totalBytes(): number {
    let total = 0;
    for (const host of this.hosts.values()) total += host.stats.bodyBytes + host.stats.headerBytes;
    return total;
  }

  private stop(message: string): StopRun {
    this.stopped ??= new StopRun(message);
    return this.stopped;
  }

  private failed(origin: string, host: Host): void {
    host.failuresInARow++;
    if (host.failuresInARow >= this.options.failureLimit) {
      throw this.stop(`${origin} failed ${host.failuresInARow} times in a row (timeouts, network errors or 5xx)`);
    }
  }

  /** One request for one raw block. Throws StopRun when the run has to end. */
  private async attempt(origin: string, cid: string): Promise<Attempt> {
    const host = this.host(origin);
    await host.turn();
    if (this.stopped !== undefined) throw this.stopped;
    if (this.totalBytes() > this.options.budgetBytes) {
      throw this.stop(`download budget of ${this.options.budgetBytes} bytes is used up`);
    }

    host.stats.requests++;
    let res: Response;
    try {
      res = await fetch(`${origin}/ipfs/${cid}?format=raw`, {
        headers: { accept: 'application/vnd.ipld.raw', 'user-agent': this.options.userAgent },
        redirect: 'error',
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      host.count(timedOut ? 'timeout' : 'network');
      this.failed(origin, host);
      return { ok: false, reason: timedOut ? 'timeout' : `network error: ${describe(error)}` };
    }

    host.count(String(res.status));
    host.stats.headerBytes += 17;
    for (const [name, value] of res.headers) host.stats.headerBytes += name.length + value.length + 4;

    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      if (res.status === 429 || res.status === 403) {
        host.refusalsInARow++;
        const asked = retryAfterMs(res.headers.get('retry-after'));
        host.pause(Math.min(Math.max(asked, this.options.refusalPauseMs ?? 5_000), 120_000));
        if (host.refusalsInARow >= this.options.refusalLimit) {
          throw this.stop(`${origin} answered ${res.status} ${host.refusalsInARow} times in a row`);
        }
      } else if (res.status >= 500) {
        this.failed(origin, host);
      }
      return { ok: false, reason: `HTTP ${res.status}` };
    }

    host.refusalsInARow = 0;
    host.failuresInARow = 0;
    try {
      const bytes = await readCapped(res, this.options.maxBodyBytes);
      host.stats.bodyBytes += bytes.length;
      host.stats.ok++;
      return { ok: true, bytes };
    } catch (error) {
      host.count('body');
      return { ok: false, reason: describe(error) };
    }
  }

  /**
   * Fetches a block and checks it against its CID. Hosts are tried in turn,
   * starting at `first`, with a growing pause after each full round.
   * Returns the reasons for every failed attempt when nothing worked.
   */
  async fetchBlock(
    cid: CID,
    origins: string[],
    first = 0,
    rounds = 3,
  ): Promise<{ bytes: Uint8Array; origin: string } | { failed: string[] }> {
    const failed: string[] = [];
    const text = cid.toString();
    for (let round = 0; round < rounds; round++) {
      if (round > 0) await sleep((this.options.backoffMs ?? 1000) * 2 ** (round - 1));
      for (let i = 0; i < origins.length; i++) {
        const origin = origins[(first + i) % origins.length]!;
        const got = await this.attempt(origin, text);
        if (!got.ok) {
          failed.push(`${origin}: ${got.reason}`);
          continue;
        }
        if (blockMatches(cid, got.bytes)) return { bytes: got.bytes, origin };
        this.host(origin).stats.hashMismatches++;
        failed.push(`${origin}: SHA-256 does not match the CID`);
      }
    }
    return { failed };
  }
}

export function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? ` (${error.cause.message})` : '';
  return `${error.message}${cause}`;
}

/** Runs `work` over `items` with at most `width` in flight. The first error ends the pool. */
export async function pool<T>(items: T[], width: number, work: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  let failure: unknown;
  const runner = async (): Promise<void> => {
    while (failure === undefined) {
      const index = next++;
      if (index >= items.length) return;
      try {
        await work(items[index]!, index);
      } catch (error) {
        failure ??= error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, runner));
  if (failure !== undefined) throw failure;
}
