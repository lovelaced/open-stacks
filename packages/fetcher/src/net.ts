/**
 * One HTTP request with a stall timeout, a size cap and cancellation, on top
 * of whatever `fetch` the caller configured.
 */
import type { AttemptOutcome } from './errors.ts';

export interface Net {
  fetch: typeof fetch;
  timeoutMs: number;
}

/** Why a single request did not produce usable bytes. Never shown to callers directly. */
export class Failure {
  readonly outcome: AttemptOutcome | 'aborted';
  readonly detail: string;
  readonly status: number | undefined;

  constructor(outcome: AttemptOutcome | 'aborted', detail: string, status?: number) {
    this.outcome = outcome;
    this.detail = detail;
    this.status = status;
  }
}

export function now(): number {
  return performance.now();
}

function seconds(ms: number): string {
  const s = ms / 1000;
  return `${Number.isInteger(s) ? s : s.toFixed(1)} ${s === 1 ? 'second' : 'seconds'}`;
}

function sizeText(bytes: number): string {
  if (bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} bytes`;
}

export function httpFailure(res: Response): Failure {
  void res.body?.cancel().catch(() => {});
  const status = res.status;
  let gloss = '';
  if (status === 404 || status === 410) gloss = ' (does not have it)';
  else if (status === 429) gloss = ' (too many requests)';
  else if (status === 504) gloss = ' (gave up looking for it)';
  else if (status >= 500) gloss = ' (server error)';
  return new Failure('http-error', `HTTP ${status}${gloss}`, status);
}

/**
 * Runs one request. `read` gets the response and a `bump` function to call
 * whenever bytes arrive: the request is abandoned when `timeoutMs` passes
 * without a bump, so a slow but moving download is not cut off.
 *
 * Rejects with a `Failure`, never with anything else.
 */
export async function request<T>(
  net: Net,
  url: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
  read: (res: Response, bump: () => void) => Promise<T>,
): Promise<T> {
  if (signal?.aborted) throw new Failure('aborted', 'Canceled');
  const ctl = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bump = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, net.timeoutMs);
  };
  const onAbort = (): void => ctl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  bump();
  try {
    const res = await net.fetch(url, {
      ...init,
      signal: ctl.signal,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    bump();
    return await read(res, bump);
  } catch (err) {
    if (err instanceof Failure) throw err;
    if (timedOut) throw new Failure('timeout', `No answer within ${seconds(net.timeoutMs)}`);
    if (signal?.aborted) throw new Failure('aborted', 'Canceled');
    const reason = err instanceof Error && err.message ? err.message : 'connection failed';
    throw new Failure('network-error', `Network error (${reason})`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    // Stops any download still running, for example a body that was too large.
    ctl.abort();
  }
}

/** Reads a response body, refusing to hold more than `cap` bytes. */
export async function readCapped(res: Response, cap: number, bump: () => void): Promise<Uint8Array> {
  const tooLarge = (): Failure => new Failure('too-large', `Sent more than ${sizeText(cap)}`, res.status);
  const declared = Number(res.headers.get('content-length') ?? Number.NaN);
  if (declared > cap) throw tooLarge();

  const body = res.body;
  if (!body) {
    const all = new Uint8Array(await res.arrayBuffer());
    if (all.length > cap) throw tooLarge();
    return all;
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bump();
    total += value.length;
    if (total > cap) {
      void reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
