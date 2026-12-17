// Walking trees of pages.

import { FENCE_NUMBER, FENCE_TERM, decodeDirPage, floorNumber, floorTerm } from '@open-stacks/format';
import type { DirPage, Ref, Tree } from '@open-stacks/format';
import type { PageStore } from './pages.ts';

function dir(store: PageStore, ref: Ref, signal?: AbortSignal): Promise<DirPage> {
  return store.get(ref, decodeDirPage, signal);
}

/** The leaf at position `index` in a tree whose directory pages are all full except the last. */
export async function leafAt(store: PageStore, tree: Tree, index: number, signal?: AbortSignal): Promise<Ref | null> {
  if (!tree.root || index < 0 || index >= tree.count) return null;
  const fanout = tree.fanout;
  let ref = tree.root;
  for (let level = tree.depth; level >= 1; level--) {
    const page = await dir(store, ref, signal);
    const child = Math.floor(index / fanout ** (level - 1)) % fanout;
    const next = page.refs[child];
    if (!next) return null;
    ref = next;
  }
  return ref;
}

export interface Located {
  ref: Ref;
  /** Position of the leaf among all leaves. */
  index: number;
  /** The leaf's own fence. */
  fence: string | number;
  /** The fence of the leaf after it, or null when it is the last. */
  nextFence: string | number | null;
}

/**
 * The leaf whose fence is the greatest one not above `key` (the first leaf when
 * every fence is above it), in a tree fenced by term or by number.
 */
export async function leafFor(
  store: PageStore,
  tree: Tree,
  key: string | number,
  signal?: AbortSignal,
): Promise<Located | null> {
  if (!tree.root) return null;
  const fanout = tree.fanout;
  let ref = tree.root;
  let index = 0;
  let fence: string | number = typeof key === 'number' ? 0 : '';
  let nextFence: string | number | null = null;
  for (let level = tree.depth; level >= 1; level--) {
    const page = await dir(store, ref, signal);
    let child: number;
    let fences: readonly (string | number)[];
    if (page.kind === FENCE_TERM && typeof key === 'string') {
      child = floorTerm(page.terms, key);
      fences = page.terms;
    } else if (page.kind === FENCE_NUMBER && typeof key === 'number') {
      child = floorNumber(page.numbers, key);
      fences = page.numbers;
    } else {
      throw new Error('tree is not ordered by this kind of key');
    }
    index = index * fanout + child;
    fence = fences[child]!;
    if (child + 1 < fences.length) nextFence = fences[child + 1]!;
    ref = page.refs[child]!;
  }
  return { ref, index, fence, nextFence };
}

/** Every leaf from position `from` up to `to` (exclusive), in order, with fences. */
export async function leavesBetween(
  store: PageStore,
  tree: Tree,
  from: number,
  to: number,
  signal?: AbortSignal,
): Promise<{ refs: Ref[]; fences: (string | number)[] }> {
  const out = { refs: [] as Ref[], fences: [] as (string | number)[] };
  if (!tree.root) return out;
  const fanout = tree.fanout;
  const end = Math.min(to, tree.count);
  if (from >= end) return out;
  if (tree.depth === 0) {
    out.refs.push(tree.root);
    out.fences.push(0);
    return out;
  }
  // Walk the level-1 directory pages that cover the span. Each covers `fanout` leaves.
  const pages: Promise<{ start: number; page: DirPage }>[] = [];
  for (let start = Math.floor(from / fanout) * fanout; start < end; start += fanout) {
    pages.push(
      (async () => {
        let ref = tree.root!;
        for (let level = tree.depth; level >= 2; level--) {
          const page = await dir(store, ref, signal);
          ref = page.refs[Math.floor(start / fanout ** (level - 1)) % fanout]!;
        }
        return { start, page: await dir(store, ref, signal) };
      })(),
    );
  }
  for (const { start, page } of await Promise.all(pages)) {
    const fences = page.kind === FENCE_TERM ? page.terms : page.numbers;
    for (let i = 0; i < page.refs.length; i++) {
      const position = start + i;
      if (position < from || position >= end) continue;
      out.refs.push(page.refs[i]!);
      out.fences.push(fences[i] ?? position);
    }
  }
  return out;
}
