// Fetching a file from public IPFS. Every piece is checked against the file's
// address before it is kept, so it does not matter who it came from.

import { FetchError, createFetcher } from '@open-stacks/fetcher';
import type { Progress } from '@open-stacks/fetcher';

export const fetcher = createFetcher();

export type Download =
  | { phase: 'idle' }
  | { phase: 'finding' }
  | { phase: 'fetching'; bytes: number; total: number | undefined; pieces: number; sources: string[] }
  | { phase: 'done'; blob: Blob; pieces: number; sources: string[] }
  | { phase: 'failed'; message: string; canRetry: boolean };

export interface Wanted {
  cid: string;
  path: string;
  mediaType: string;
}

/** Fetch a file, reporting progress. Resolves when it is done, has failed, or was canceled. */
export async function download(wanted: Wanted, hints: string[], onChange: (state: Download) => void, signal: AbortSignal): Promise<void> {
  onChange({ phase: 'finding' });
  let sources: string[] = [];
  let latest: Progress = { bytes: 0, total: undefined, blocks: 0 };
  try {
    const opened = await fetcher.open(
      { cid: wanted.cid, path: wanted.path === '' ? undefined : wanted.path },
      {
        hints,
        signal,
        onProgress: (progress) => {
          latest = progress;
          onChange({ phase: 'fetching', bytes: progress.bytes, total: progress.total, pieces: progress.blocks, sources });
        },
      },
    );
    if (opened.type !== 'file') {
      onChange({ phase: 'failed', message: 'This address is a folder, not a single file, so there is nothing to download here.', canRetry: false });
      return;
    }
    sources = opened.sources;
    onChange({ phase: 'fetching', bytes: latest.bytes, total: opened.size, pieces: latest.blocks, sources });
    const blob = await opened.blob(wanted.mediaType === '' ? undefined : wanted.mediaType);
    onChange({ phase: 'done', blob, pieces: latest.blocks, sources: [...opened.sources] });
  } catch (error) {
    if (signal.aborted) {
      onChange({ phase: 'idle' });
      return;
    }
    if (error instanceof FetchError) {
      onChange({ phase: 'failed', message: error.message, canRetry: error.code !== 'unsupported' && error.code !== 'invalid-cid' && error.code !== 'not-found' });
      return;
    }
    onChange({ phase: 'failed', message: 'Something went wrong while fetching this file.', canRetry: true });
  }
}

export function hostName(origin: string): string {
  if (origin === 'bulletin') return 'the Bulletin chain';
  try {
    return new URL(origin).hostname;
  } catch {
    return origin;
  }
}
