/**
 * Provider lookup over the delegated routing HTTP API
 * (`GET {router}/routing/v1/providers/{cid}`).
 */
import type { Attempt } from './errors.ts';
import type { Net } from './net.ts';
import { Failure, httpFailure, now, readCapped, request } from './net.ts';
import type { FoundProvider } from './types.ts';

const MAX_ROUTER_REPLY_BYTES = 1024 * 1024;

export interface ProviderLookup {
  /** Providers with an address a browser can reach, first listing wins. */
  https: FoundProvider[];
  /** Distinct providers listed by any router, over any transport. */
  total: number;
  /** Routers that gave an answer, including "nobody". */
  answered: number;
  attempts: Attempt[];
}

const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;

/**
 * Turns a multiaddr into an HTTPS origin, or undefined when the address is
 * not HTTP over TLS on a DNS name.
 *
 * Seen live on 2026-12-16: `/dns/main2.ezpdpz.net/tcp/443/https`. Also
 * handled: `dns4` and `dns6`, the `/tls/http` spelling, an `sni` component,
 * a missing `/tcp/443`, other ports, and a trailing `/p2p/{peer}`.
 *
 * Left out on purpose: bare IP addresses (certificates are issued for
 * names), plain `http` (a secure page cannot call it), anything with
 * `ws`/`wss`/`quic`/`webtransport` (libp2p transports, not gateways), and
 * `http-path` prefixes.
 */
export function httpsOriginFromMultiaddr(addr: string): string | undefined {
  const parts = addr.split('/');
  if (parts[0] !== '' || parts.length < 4) return undefined;
  const family = parts[1];
  if (family !== 'dns' && family !== 'dns4' && family !== 'dns6') return undefined;
  const host = parts[2] ?? '';
  if (!HOST.test(host)) return undefined;

  let i = 3;
  let port = 443;
  if (parts[i] === 'tcp') {
    port = Number(parts[i + 1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
    i += 2;
  }

  let tls = false;
  let http = false;
  for (; i < parts.length; i++) {
    const part = parts[i];
    if (part === 'https') {
      tls = true;
      http = true;
    } else if (part === 'tls') {
      tls = true;
    } else if (part === 'http') {
      http = true;
    } else if (part === 'sni' || part === 'p2p' || part === 'ipfs') {
      i++;
    } else {
      return undefined;
    }
  }
  if (!tls || !http) return undefined;
  return port === 443 ? `https://${host.toLowerCase()}` : `https://${host.toLowerCase()}:${port}`;
}

interface RouterReply {
  ids: string[];
  https: string[];
}

function readProviders(json: unknown): RouterReply {
  const ids: string[] = [];
  const https: string[] = [];
  const list = (json as { Providers?: unknown } | null)?.Providers;
  if (!Array.isArray(list)) return { ids, https };
  list.forEach((entry: unknown, index) => {
    if (!entry || typeof entry !== 'object') return;
    const { ID, Addrs } = entry as { ID?: unknown; Addrs?: unknown };
    ids.push(typeof ID === 'string' ? ID : `unnamed-${index}`);
    if (!Array.isArray(Addrs)) return;
    for (const addr of Addrs) {
      const origin = typeof addr === 'string' ? httpsOriginFromMultiaddr(addr) : undefined;
      if (origin && !https.includes(origin)) https.push(origin);
    }
  });
  return { ids, https };
}

async function askRouter(net: Net, router: string, cid: string, signal: AbortSignal | undefined): Promise<RouterReply> {
  const url = `${router}/routing/v1/providers/${cid}`;
  return request(net, url, { headers: { Accept: 'application/json' } }, signal, async (res, bump) => {
    // The routing spec lets a router answer 404 for "nobody".
    if (res.status === 404) {
      void res.body?.cancel().catch(() => {});
      return { ids: [], https: [] };
    }
    if (!res.ok) throw httpFailure(res);
    const raw = await readCapped(res, MAX_ROUTER_REPLY_BYTES, bump);
    try {
      return readProviders(JSON.parse(new TextDecoder().decode(raw)));
    } catch {
      throw new Failure('bad-response', 'Sent a reply that is not JSON', res.status);
    }
  });
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Asks every router at once and merges what they list. Never rejects. */
export async function lookupProviders(
  net: Net,
  routers: readonly string[],
  cid: string,
  signal: AbortSignal | undefined,
): Promise<ProviderLookup> {
  const https: FoundProvider[] = [];
  const ids = new Set<string>();
  const attempts: Attempt[] = [];
  let answered = 0;

  const replies = await Promise.all(
    routers.map(async (router): Promise<{ router: string; ms: number; reply: RouterReply | Failure }> => {
      const started = now();
      try {
        const reply = await askRouter(net, router, cid, signal);
        return { router, reply, ms: now() - started };
      } catch (err) {
        if (!(err instanceof Failure)) throw err;
        return { router, reply: err, ms: now() - started };
      }
    }),
  );

  for (const { router, reply, ms } of replies) {
    if (reply instanceof Failure) {
      if (reply.outcome === 'aborted') continue;
      const attempt: Attempt = { origin: router, kind: 'router', cid, outcome: reply.outcome, ms, detail: reply.detail };
      if (reply.status !== undefined) attempt.status = reply.status;
      attempts.push(attempt);
      continue;
    }
    answered++;
    for (const id of reply.ids) ids.add(id);
    for (const origin of reply.https) {
      if (!https.some((p) => p.origin === origin)) https.push({ origin, via: router });
    }
    const detail =
      reply.ids.length === 0
        ? 'Lists no one for this content'
        : `Lists ${plural(reply.ids.length, 'provider')}, ${reply.https.length} reachable over HTTPS`;
    attempts.push({ origin: router, kind: 'router', cid, outcome: 'ok', status: 200, ms, detail });
  }

  return { https, total: ids.size, answered, attempts };
}
