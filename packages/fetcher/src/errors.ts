import type { SourceKind } from './types.ts';

/**
 * What went wrong, in a form the UI can switch on.
 *
 * When several things went wrong for the same block, the code is picked in
 * this order:
 *
 * 1. `aborted`: the caller canceled.
 * 2. `unsupported` / `invalid-cid` / `not-found`: decided before or after the
 *    network, never by a source.
 * 3. `rate-limited`: at least one source answered HTTP 429, so waiting may help.
 * 4. `too-large`: at least one source sent more than the block limit.
 * 5. `integrity`: every source that was asked sent bytes that failed the hash
 *    check (or was skipped because it did so earlier in the session).
 * 6. `no-providers`: nothing above, the routers answered, and none of them
 *    lists anyone for this content.
 * 7. `unreachable`: everything else. Someone is listed, or the routers could
 *    not be asked, but no source answered over HTTPS.
 */
export type FetchErrorCode =
  | 'no-providers'
  | 'unreachable'
  | 'rate-limited'
  | 'integrity'
  | 'too-large'
  | 'aborted'
  | 'unsupported'
  | 'not-found'
  | 'invalid-cid';

export type AttemptOutcome =
  | 'ok'
  | 'http-error'
  | 'timeout'
  | 'network-error'
  | 'hash-mismatch'
  | 'too-large'
  | 'rpc-error'
  | 'bad-response'
  | 'skipped';

/** One request to one origin and what came back. */
export interface Attempt {
  origin: string;
  kind: SourceKind | 'router';
  /** The block (or, for routers, the content) the request was about. */
  cid: string;
  outcome: AttemptOutcome;
  /** HTTP status, when the origin answered at all. */
  status?: number;
  ms: number;
  /** What the origin said, in plain words. */
  detail: string;
}

const MESSAGES: Record<FetchErrorCode, string> = {
  'no-providers': 'No one on the network lists this file right now.',
  unreachable: 'None of the places that hold this file answered. They may be offline or not reachable from a browser.',
  'rate-limited': 'The servers holding this file are getting too many requests. Wait a minute and try again.',
  integrity: 'Every server sent data that did not match the file, so none of it was used.',
  'too-large': 'Part of this file is larger than 2 MiB, which is too big to check safely.',
  aborted: 'The download was canceled.',
  unsupported: 'This file is stored in a format this reader does not support yet.',
  'not-found': 'There is nothing at that path.',
  'invalid-cid': 'That does not look like a valid content ID.',
};

export interface FetchErrorInfo {
  cid?: string | undefined;
  attempts?: Attempt[] | undefined;
  message?: string | undefined;
}

export class FetchError extends Error {
  override name = 'FetchError';
  readonly code: FetchErrorCode;
  /** The block or file the error is about, when there is one. */
  readonly cid: string | undefined;
  /** Every origin that was asked for the failing block, and what each said. */
  readonly attempts: Attempt[];

  constructor(code: FetchErrorCode, info: FetchErrorInfo = {}) {
    super(info.message ?? MESSAGES[code]);
    this.code = code;
    this.cid = info.cid;
    this.attempts = info.attempts ?? [];
  }

  /** The distinct origins that were asked, in the order they were tried. */
  get origins(): string[] {
    return [...new Set(this.attempts.map((a) => a.origin))];
  }
}

export function aborted(cid?: string): FetchError {
  return new FetchError('aborted', { cid });
}

export function throwIfAborted(signal: AbortSignal | undefined, cid?: string): void {
  if (signal?.aborted) throw aborted(cid);
}
