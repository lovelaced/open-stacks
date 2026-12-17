// A `fetch` that keeps the manners every request of a run has to keep: a
// plain User-Agent, a rate limit per host, and a hard stop for a host that
// keeps refusing. It also counts what each host was sent and sent back.
//
// Redirects are followed here, one polite request at a time, so that the host
// a redirect points at gets the same rate limit and the same count as any other.

import { RateLimiter } from './limiter.ts';
import type { Clock } from './limiter.ts';

/** Says what the client is and nothing about who runs it. */
export const USER_AGENT = 'ipfs-liveness-check/0.1';

/** This many 429 or 5xx answers in a row and a host is left alone for the rest of the run. */
export const STRIKES = 3;

export interface HostStats {
  /** Requests sent. */
  requests: number;
  /**
   * Bytes sent and received. When the transport keeps count this is what TCP
   * carried, TLS handshakes and encryption included, and only the IP and TCP
   * headers of each packet are missing. Otherwise it is an estimate from the
   * HTTP headers and the bodies that were read, which leaves out encryption
   * and connection setup.
   */
  bytes: number;
  /** Connections opened to the host, when the transport keeps count. */
  connections?: number;
  /** Answers by HTTP status, plus "timeout" and "error" for requests that got none. */
  statuses: Record<string, number>;
}

export interface DroppedHost {
  host: string;
  /** How many requests it had been sent when it was dropped. */
  after: number;
  /** The statuses that did it. */
  statuses: number[];
}

export interface PoliteOptions {
  /** The `fetch` that does the real work. */
  fetch: typeof fetch;
  clock: Clock;
  /** Most requests a second to any one host. */
  perHost: number;
  /** Origins of the routers. */
  routers: readonly string[];
  /** Most requests a second to each router. */
  routerRate: number;
  userAgent?: string;
  /** What a host has cost on the wire so far, from a transport that keeps count. */
  wire?: (host: string) => { connections: number; bytes: number } | undefined;
  /** Called once when a host is dropped. */
  onDrop?: (dropped: DroppedHost) => void;
}

/** Thrown instead of sending a request to a host that has been dropped. */
export class HostDroppedError extends Error {
  override name = 'HostDroppedError';
  constructor(host: string) {
    super(`${host} was dropped for the rest of the run`);
  }
}

/** A redirect is followed this many times, then the last answer is returned as it is. */
export const MAX_REDIRECTS = 3;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Headers Node's own `fetch` adds to every request: accept-encoding, accept-language, connection, sec-fetch-mode. */
const ADDED_BY_NODE = 120;

function requestBytes(method: string, url: URL, headers: Headers): number {
  let n = `${method} ${url.pathname}${url.search} HTTP/1.1\r\nhost: ${url.host}\r\n\r\n`.length + ADDED_BY_NODE;
  headers.forEach((value, name) => (n += name.length + value.length + 4));
  return n;
}

function responseHeadBytes(res: Response): number {
  let n = `HTTP/1.1 ${res.status} ${res.statusText}\r\n\r\n`.length;
  res.headers.forEach((value, name) => (n += name.length + value.length + 4));
  return n;
}

export class PoliteNet {
  /** Use this in place of `fetch` for everything the run sends. */
  readonly fetch: typeof fetch;
  readonly dropped: DroppedHost[] = [];
  private readonly stats = new Map<string, HostStats>();
  private readonly recent = new Map<string, number[]>();
  private readonly gone = new Set<string>();
  private readonly wire: PoliteOptions['wire'];

  constructor(options: PoliteOptions) {
    this.wire = options.wire;
    const routers = new Set(options.routers.map((r) => new URL(r).origin));
    const limiter = new RateLimiter(options.clock, (host) => (routers.has(host) ? options.routerRate : options.perHost));
    const userAgent = options.userAgent ?? USER_AGENT;

    const once = async (url: URL, init: RequestInit | undefined): Promise<Response> => {
      const host = url.origin;
      if (this.gone.has(host)) throw new HostDroppedError(host);
      await limiter.turn(host);
      // While this request waited its turn the caller may have given up, or the host may have been dropped.
      if (init?.signal?.aborted) throw init.signal.reason ?? new Error('canceled');
      if (this.gone.has(host)) throw new HostDroppedError(host);

      const headers = new Headers(init?.headers);
      headers.set('user-agent', userAgent);
      const stats = this.statsOf(host);
      stats.requests++;
      stats.bytes += requestBytes(init?.method ?? 'GET', url, headers);

      let res: Response;
      try {
        res = await options.fetch(url.href, { ...init, headers, redirect: 'manual' });
      } catch (error) {
        const what = init?.signal?.aborted ? 'timeout' : 'error';
        stats.statuses[what] = (stats.statuses[what] ?? 0) + 1;
        throw error;
      }
      stats.statuses[res.status] = (stats.statuses[res.status] ?? 0) + 1;
      stats.bytes += responseHeadBytes(res);

      const recent = this.recent.get(host) ?? [];
      if (res.status === 429 || res.status >= 500) {
        recent.push(res.status);
        this.recent.set(host, recent);
        if (recent.length >= STRIKES && !this.gone.has(host)) {
          this.gone.add(host);
          const dropped: DroppedHost = { host, after: stats.requests, statuses: recent.slice(-STRIKES) };
          this.dropped.push(dropped);
          options.onDrop?.(dropped);
        }
      } else {
        this.recent.set(host, []);
      }

      if (!res.body) return res;
      const counted = res.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            stats.bytes += chunk.length;
            controller.enqueue(chunk);
          },
        }),
      );
      return new Response(counted, { status: res.status, statusText: res.statusText, headers: res.headers });
    };

    this.fetch = async (input, init) => {
      let url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      for (let hop = 0; ; hop++) {
        const res = await once(url, init);
        const location = hop < MAX_REDIRECTS && REDIRECTS.has(res.status) ? res.headers.get('location') : null;
        if (location === null) return res;
        let next: URL;
        try {
          next = new URL(location, url);
        } catch {
          return res;
        }
        // A redirect may not lead off https, and nothing but http and https can be asked.
        if (next.protocol !== 'https:' && next.protocol !== url.protocol) return res;
        void res.body?.cancel().catch(() => undefined);
        url = next;
      }
    };
  }

  private statsOf(host: string): HostStats {
    let stats = this.stats.get(host);
    if (!stats) {
      stats = { requests: 0, bytes: 0, statuses: {} };
      this.stats.set(host, stats);
    }
    return stats;
  }

  /** True once a host has been dropped. `origin` may carry a path, which is ignored. */
  isDropped(origin: string): boolean {
    try {
      return this.gone.has(new URL(origin).origin);
    } catch {
      return false;
    }
  }

  /** Every host that was sent anything, by name. */
  hosts(): Record<string, HostStats> {
    const out: Record<string, HostStats> = {};
    for (const host of [...this.stats.keys()].sort()) {
      const stats = this.stats.get(host)!;
      const statuses: Record<string, number> = {};
      for (const key of Object.keys(stats.statuses).sort()) statuses[key] = stats.statuses[key]!;
      const wire = this.wire?.(host);
      out[host] = wire
        ? { requests: stats.requests, bytes: wire.bytes, connections: wire.connections, statuses }
        : { requests: stats.requests, bytes: stats.bytes, statuses };
    }
    return out;
  }

  totalBytes(): number {
    let total = 0;
    for (const [host, stats] of this.stats) total += this.wire?.(host)?.bytes ?? stats.bytes;
    return total;
  }
}
