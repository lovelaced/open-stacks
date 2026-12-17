// Small pieces used in more than one view.

import type { LiveStatus } from '@open-stacks/format';
import type { Hit, StacksIndex } from '@open-stacks/reader';
import { markMatches, statusWords } from './text.ts';

/** Three stacked books: the site's mark. */
export function Mark() {
  return (
    <svg class="mark" viewBox="0 0 28 24" width="28" height="24" aria-hidden="true">
      <rect class="mark-a" x="5" y="1" width="16" height="6" rx="1.5" />
      <rect class="mark-b" x="1" y="9" width="23" height="6" rx="1.5" />
      <rect class="mark-a" x="7" y="17" width="20" height="6" rx="1.5" />
    </svg>
  );
}

export function Status({ status, long = false }: { status: LiveStatus; long?: boolean }) {
  const words = statusWords(status);
  return (
    <span class={`status status-${words.tone}`}>
      <span class="status-dot" aria-hidden="true" />
      {long ? words.long : words.short}
    </span>
  );
}

/** Text with the words the search matched picked out. */
export function Marked({ text, words, prefix }: { text: string; words: string[]; prefix: string | null }) {
  return (
    <>
      {markMatches(text, words, prefix).map((piece, i) => (piece.marked ? <mark key={i}>{piece.text}</mark> : piece.text))}
    </>
  );
}

/**
 * Entries already downloaded as search results, so opening one does not fetch it
 * a second time. Kept per index, and forgotten when the page is closed.
 */
const seen = new WeakMap<StacksIndex, Map<string, Hit>>();

export function remember(index: StacksIndex, hits: Hit[]): void {
  let known = seen.get(index);
  if (!known) seen.set(index, (known = new Map()));
  for (const hit of hits) known.set(`${hit.record.collection}/${hit.record.id}`, hit);
  // A long session should not grow without limit: drop the oldest.
  while (known.size > 2000) known.delete(known.keys().next().value!);
}

export function recall(index: StacksIndex, collection: string, id: string): Hit | null {
  return seen.get(index)?.get(`${collection}/${id}`) ?? null;
}
