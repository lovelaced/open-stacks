/**
 * Fetching one block from several sources at once, trusting none of them.
 */
import type { CID } from './cid.ts';
import type { Attempt } from './errors.ts';
import { FetchError, aborted } from './errors.ts';
import { matchesCid, unsupportedHash } from './hash.ts';
import type { Net } from './net.ts';
import { Failure, now } from './net.ts';
import { fetchBlockFrom } from './sources.ts';
import type { Hasher, Source } from './types.ts';

export interface Env {
  net: Net;
  hashers: Map<number, Hasher>;
  /** Origins that sent bytes failing the hash check, with the CID it happened on. */
  bad: Map<string, string>;
}

export interface Won {
  bytes: Uint8Array;
  source: Source;
}

type Tried = { attempt: Attempt; bytes?: Uint8Array } | undefined;

/** One source, one block. Resolves to undefined when the request was canceled. */
async function tryOne(env: Env, cid: CID, hasher: Hasher, source: Source, signal: AbortSignal): Promise<Tried> {
  const started = now();
  const base = { origin: source.origin, kind: source.kind, cid: cid.toString() };
  if (env.bad.has(source.origin)) {
    return {
      attempt: { ...base, outcome: 'skipped', ms: 0, detail: 'Not asked, because it sent wrong data earlier in this session' },
    };
  }
  let bytes: Uint8Array;
  try {
    bytes = await fetchBlockFrom(env.net, source, cid, signal);
  } catch (err) {
    if (!(err instanceof Failure)) throw err;
    if (err.outcome === 'aborted') return undefined;
    const attempt: Attempt = { ...base, outcome: err.outcome, ms: now() - started, detail: err.detail };
    if (err.status !== undefined) attempt.status = err.status;
    return { attempt };
  }
  const ms = now() - started;
  if (!(await matchesCid(cid, bytes, hasher))) {
    env.bad.set(source.origin, cid.toString());
    return {
      attempt: { ...base, outcome: 'hash-mismatch', status: 200, ms, detail: 'Sent data that does not match the content ID' },
    };
  }
  return { attempt: { ...base, outcome: 'ok', status: 200, ms, detail: 'Sent the block' }, bytes };
}

/**
 * Asks every source for the block at the same time. The first answer whose
 * hash matches wins and the other requests are canceled. A source that
 * sends wrong bytes is marked bad for the session and the race goes on.
 *
 * Resolves to undefined when no source produced the block. What each one
 * said is appended to `attempts` either way. Rejects only when the caller
 * cancels or the CID's hash cannot be checked.
 */
export function raceBlock(
  env: Env,
  cid: CID,
  sources: readonly Source[],
  signal: AbortSignal | undefined,
  attempts: Attempt[],
): Promise<Won | undefined> {
  const hasher = env.hashers.get(cid.multihash.code);
  if (!hasher) return Promise.reject(unsupportedHash(cid));
  if (signal?.aborted) return Promise.reject(aborted(cid.toString()));
  if (sources.length === 0) return Promise.resolve(undefined);

  return new Promise<Won | undefined>((resolve, reject) => {
    const controllers = sources.map(() => new AbortController());
    let open = sources.length;
    let settled = false;

    const finish = (act: () => void): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      for (const c of controllers) c.abort();
      act();
    };
    const onAbort = (): void => finish(() => reject(aborted(cid.toString())));
    signal?.addEventListener('abort', onAbort, { once: true });

    sources.forEach((source, i) => {
      tryOne(env, cid, hasher, source, controllers[i]!.signal).then(
        (tried) => {
          if (settled) return;
          if (tried) attempts.push(tried.attempt);
          const bytes = tried?.bytes;
          if (bytes) finish(() => resolve({ bytes, source }));
          else if (--open === 0) finish(() => resolve(undefined));
        },
        (err: unknown) => finish(() => reject(err)),
      );
    });
  });
}

/**
 * Picks the error code for a block nobody produced. See `FetchErrorCode`
 * for the order of precedence. `lookedUp` says what the routers answered,
 * when they were asked.
 */
export function classify(
  cid: CID,
  attempts: Attempt[],
  lookedUp?: { answered: number; total: number; attempts: Attempt[]; servedBefore: boolean },
): FetchError {
  const info = { cid: cid.toString(), attempts: lookedUp ? [...attempts, ...lookedUp.attempts] : attempts };
  const limited = (list: Attempt[]): boolean => list.some((a) => a.status === 429);

  if (limited(attempts)) return new FetchError('rate-limited', info);
  if (lookedUp && lookedUp.answered === 0 && limited(lookedUp.attempts)) return new FetchError('rate-limited', info);
  if (attempts.some((a) => a.outcome === 'too-large')) return new FetchError('too-large', info);
  if (attempts.length > 0 && attempts.every((a) => a.outcome === 'hash-mismatch' || a.outcome === 'skipped')) {
    return new FetchError('integrity', info);
  }
  if (lookedUp && lookedUp.answered > 0 && lookedUp.total === 0 && !lookedUp.servedBefore) {
    return new FetchError('no-providers', info);
  }
  return new FetchError('unreachable', info);
}
