// Asks the routers who has a file (`GET {router}/routing/v1/providers/{cid}`,
// the delegated routing HTTP API).
//
// The fetcher's own `findProviders` returns only the providers a browser can
// reach. Telling "nobody has it" from "someone has it, out of a web page's
// reach" also takes the number of providers of every kind, so the lookup is
// done here, with the fetcher's reading of provider addresses.

import { httpsOriginFromMultiaddr } from '@open-stacks/fetcher';
import type { RouterAnswer } from './decide.ts';

export interface RouterLookup extends RouterAnswer {
  /** HTTPS origins of listed providers, in the order they were first listed. */
  https: string[];
}

export interface RouterNet {
  fetch: typeof fetch;
  /** Give up on a router that has not answered after this long. */
  timeoutMs: number;
  /** Routers to leave out, for example ones that were dropped. */
  skip?: (router: string) => boolean;
}

const MAX_REPLY_BYTES = 1024 * 1024;

interface Reply {
  ids: string[];
  https: string[];
}

function readProviders(json: unknown): Reply {
  const reply: Reply = { ids: [], https: [] };
  const list = (json as { Providers?: unknown } | null)?.Providers;
  if (!Array.isArray(list)) return reply;
  list.forEach((entry: unknown, index) => {
    if (!entry || typeof entry !== 'object') return;
    const { ID, Addrs } = entry as { ID?: unknown; Addrs?: unknown };
    reply.ids.push(typeof ID === 'string' ? ID : `unnamed-${index}`);
    if (!Array.isArray(Addrs)) return;
    for (const addr of Addrs) {
      const origin = typeof addr === 'string' ? httpsOriginFromMultiaddr(addr) : undefined;
      if (origin && !reply.https.includes(origin)) reply.https.push(origin);
    }
  });
  return reply;
}

/** The reply body as text, or null when it is larger than a router has any reason to send. */
async function readCapped(res: Response): Promise<string | null> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_REPLY_BYTES) {
      void reader.cancel().catch(() => undefined);
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/** One router's answer, or null when it gave none. A network error is tried once more, since connections do drop. */
async function askRouter(net: RouterNet, router: string, cid: string, signal: AbortSignal | undefined): Promise<Reply | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, net.timeoutMs);
    const onAbort = (): void => ctl.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    let text: string | null;
    try {
      const res = await net.fetch(`${router}/routing/v1/providers/${cid}`, { headers: { Accept: 'application/json' }, signal: ctl.signal });
      // The routing spec lets a router answer 404 for "nobody".
      if (res.status === 404 || !res.ok) {
        void res.body?.cancel().catch(() => undefined);
        return res.status === 404 ? { ids: [], https: [] } : null;
      }
      text = await readCapped(res);
    } catch {
      if (signal?.aborted || timedOut || attempt > 0) return null;
      continue;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    if (text === null) return null;
    try {
      return readProviders(JSON.parse(text));
    } catch {
      return null;
    }
  }
  return null;
}

/** Asks every router at once and adds up what they list. Never rejects. */
export async function askRouters(net: RouterNet, routers: readonly string[], cid: string, signal?: AbortSignal): Promise<RouterLookup> {
  const asked = routers.filter((router) => !net.skip?.(router));
  const replies = await Promise.all(asked.map((router) => askRouter(net, router, cid, signal)));
  const ids = new Set<string>();
  const https: string[] = [];
  let answered = 0;
  for (const reply of replies) {
    if (!reply) continue;
    answered++;
    for (const id of reply.ids) ids.add(id);
    for (const origin of reply.https) if (!https.includes(origin)) https.push(origin);
  }
  return { answered, listed: ids.size, https };
}
