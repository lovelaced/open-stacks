import type { Env } from './blocks.ts';
import { classify, raceBlock } from './blocks.ts';
import { HASH_IDENTITY, parseCid } from './cid.ts';
import type { Attempt } from './errors.ts';
import { FetchError, aborted, throwIfAborted } from './errors.ts';
import { buildHashers } from './hash.ts';
import { Failure, now, request } from './net.ts';
import { lookupProviders } from './routing.ts';
import type { Plan } from './session.ts';
import { Session } from './session.ts';
import { RAW_BLOCK_TYPE, blockUrl, cleanOrigin, toSources } from './sources.ts';
import type {
  Address,
  BlockResult,
  Fetcher,
  FetcherOptions,
  FoundProvider,
  OpenOptions,
  OpenedDirectory,
  OpenedFile,
  ProbeResult,
  Source,
} from './types.ts';
import { fileStream, listDirectory, resolvePath, visibleEntries } from './unixfs.ts';

/** Recursive gateways that answered raw block requests from a browser on 2026-12-16. */
export const DEFAULT_GATEWAYS: readonly string[] = ['https://ipfs.filebase.io', 'https://ipfs.orbitor.dev'];

export const DEFAULT_ROUTERS: readonly string[] = ['https://delegated-ipfs.dev', 'https://cid.contact'];

export const DEFAULT_BULLETIN: { readonly gateways: readonly string[]; readonly rpc: readonly string[] } = {
  gateways: ['https://paseo-bulletin-next-ipfs.polkadot.io'],
  rpc: ['https://paseo-bulletin-next-rpc.polkadot.io'],
};

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_ROUTER_TIMEOUT_MS = 5_000;
export const DEFAULT_CONCURRENCY = 4;

function splitPath(path: string | undefined): string[] {
  return (path ?? '').split('/').filter((segment) => segment !== '');
}

export function createFetcher(options: FetcherOptions = {}): Fetcher {
  // Called through a wrapper because a bare reference to the browser's fetch loses its `this`.
  const fetchImpl: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const env: Env = {
    net: { fetch: fetchImpl, timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS },
    hashers: buildHashers(options.hashers),
    bad: new Map(),
  };
  const routerNet = { fetch: fetchImpl, timeoutMs: options.routerTimeoutMs ?? DEFAULT_ROUTER_TIMEOUT_MS };
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY));
  const gateways = toSources(options.gateways ?? DEFAULT_GATEWAYS, 'gateway');
  const routers = toSources(options.routers ?? DEFAULT_ROUTERS, 'gateway').map((s) => s.origin);
  const bulletinGateways = toSources(options.bulletin?.gateways ?? DEFAULT_BULLETIN.gateways, 'bulletin-gateway');
  const bulletinRpc = toSources(options.bulletin?.rpc ?? DEFAULT_BULLETIN.rpc, 'bulletin-rpc');

  async function open(address: Address, opts: OpenOptions = {}): Promise<OpenedFile | OpenedDirectory> {
    const root = parseCid(address.cid);
    throwIfAborted(opts.signal, root.toString());
    const plan: Plan = {
      hints: toSources(opts.hints, 'gateway'),
      bulletinGateways: opts.onBulletin ? bulletinGateways : [],
      bulletinRpc: opts.onBulletin ? bulletinRpc : [],
      gateways,
      routers,
      routerTimeoutMs: routerNet.timeoutMs,
    };
    const session = new Session(env, plan, root, opts.signal);
    const found = await resolvePath(session, root, splitPath(address.path));

    if (found.kind === 'directory') {
      return {
        type: 'directory',
        cid: found.cid.toString(),
        sharded: found.fanout !== undefined,
        ...visibleEntries(found),
        sources: session.used,
        list: () => listDirectory(session, found),
      };
    }

    const stream = (): ReadableStream<Uint8Array> => fileStream(session, found, { concurrency, onProgress: opts.onProgress });
    const file: OpenedFile = {
      type: 'file',
      cid: found.cid.toString(),
      size: found.size,
      sources: session.used,
      stream,
      async blob(type?: string): Promise<Blob> {
        const parts: Uint8Array<ArrayBuffer>[] = [];
        const reader = stream().getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          // Blob parts cannot sit on shared memory. Blocks from fetch never do, so this is a cast in practice.
          parts.push(value.buffer instanceof ArrayBuffer ? (value as Uint8Array<ArrayBuffer>) : new Uint8Array(value));
        }
        return new Blob(parts, type === undefined ? {} : { type });
      },
    };
    if (found.links.length === 0) file.blocks = 1;
    return file;
  }

  async function getBlock(cid: string, sources: (string | Source)[], signal?: AbortSignal): Promise<BlockResult> {
    const parsed = parseCid(cid);
    if (parsed.multihash.code === HASH_IDENTITY) return { bytes: parsed.multihash.digest, origin: undefined };
    const list: Source[] = [];
    for (const item of sources) {
      const kind = typeof item === 'string' ? 'gateway' : item.kind;
      const origin = cleanOrigin(typeof item === 'string' ? item : item.origin);
      if (origin && !list.some((s) => s.origin === origin)) list.push({ origin, kind });
    }
    const attempts: Attempt[] = [];
    const won = await raceBlock(env, parsed, list, signal, attempts);
    if (!won) throw classify(parsed, attempts);
    return { bytes: won.bytes, origin: won.source.origin };
  }

  async function findProviders(cid: string, signal?: AbortSignal): Promise<FoundProvider[]> {
    const text = parseCid(cid).toString();
    throwIfAborted(signal, text);
    const lookup = await lookupProviders(routerNet, routers, text, signal);
    throwIfAborted(signal, text);
    if (lookup.answered === 0 && routers.length > 0) {
      const limited = lookup.attempts.some((a) => a.status === 429);
      throw new FetchError(limited ? 'rate-limited' : 'unreachable', {
        cid: text,
        attempts: lookup.attempts,
        message: limited
          ? 'The lookup services are getting too many requests. Wait a minute and try again.'
          : 'None of the lookup services answered, so there is no way to tell who holds this file.',
      });
    }
    return lookup.https;
  }

  async function probe(cid: string, origins: string[], signal?: AbortSignal): Promise<ProbeResult[]> {
    const text = parseCid(cid).toString();
    throwIfAborted(signal, text);
    const ask = (origin: string, method: 'HEAD' | 'GET'): Promise<{ status: number; allowOrigin: string | null }> =>
      request(env.net, blockUrl(origin, text), { method, headers: { Accept: RAW_BLOCK_TYPE } }, signal, async (res) => {
        // Only the status and one header matter. Leaving `request` cancels the body, so a GET costs a few packets.
        return { status: res.status, allowOrigin: res.headers.get('access-control-allow-origin') };
      });
    const results = await Promise.all(
      origins.map(async (given): Promise<ProbeResult> => {
        const started = now();
        const origin = cleanOrigin(given);
        if (!origin) return { origin: given, ok: false, ms: 0 };
        try {
          let answer: { status: number; allowOrigin: string | null };
          try {
            answer = await ask(origin, 'HEAD');
          } catch (err) {
            // Some servers allow GET across origins but not HEAD, which a browser reports as a network error.
            if (!(err instanceof Failure) || err.outcome !== 'network-error') throw err;
            answer = await ask(origin, 'GET');
          }
          if (answer.status === 405 || answer.status === 501) answer = await ask(origin, 'GET');
          const { status, allowOrigin } = answer;
          const result: ProbeResult = { origin, ok: status >= 200 && status < 300, status, ms: now() - started };
          if (allowOrigin !== null) result.allowOrigin = allowOrigin;
          return result;
        } catch (err) {
          if (!(err instanceof Failure)) throw err;
          return { origin, ok: false, ms: now() - started };
        }
      }),
    );
    if (signal?.aborted) throw aborted(text);
    return results;
  }

  return { open, getBlock, findProviders, probe, badOrigins: () => [...env.bad.keys()] };
}
