// One term's posting list, whatever way it is stored, seen as a row of chunks.

import { decodePostings, floorNumber } from '@open-stacks/format';
import type { Postings, Ref, TermEntry } from '@open-stacks/format';
import type { PageStore } from './pages.ts';
import { leafFor, leavesBetween } from './tree.ts';

export interface ChunkInfo {
  index: number;
  /** First doc in the chunk. */
  first: number;
  ref: Ref | null;
}

export interface PostingList {
  /** How many docs the list holds (an upper bound for merged lists). */
  readonly df: number;
  readonly chunkCount: number;
  /** Docs at or past this number are not available from this list. Infinity for a whole list. */
  readonly coversUpTo: number;
  /** True when reading the list needs no download. */
  readonly inMemory: boolean;
  /** Chunks that can hold docs from `fromDoc` to `toDoc`, in order. */
  chunksCovering(fromDoc: number, toDoc: number, signal?: AbortSignal): Promise<ChunkInfo[]>;
  chunkAt(index: number, signal?: AbortSignal): Promise<ChunkInfo | null>;
  load(chunk: ChunkInfo, signal?: AbortSignal): Promise<Postings>;
}

/** A list that is already in memory. */
export class MemoryList implements PostingList {
  readonly df: number;
  readonly chunkCount = 1;
  readonly coversUpTo: number;
  readonly inMemory = true;
  private readonly postings: Postings;

  constructor(postings: Postings, df = postings.docs.length, coversUpTo = Infinity) {
    this.postings = postings;
    this.df = df;
    this.coversUpTo = coversUpTo;
  }

  async chunksCovering(): Promise<ChunkInfo[]> {
    return [{ index: 0, first: 0, ref: null }];
  }

  async chunkAt(index: number): Promise<ChunkInfo | null> {
    return index === 0 ? { index: 0, first: 0, ref: null } : null;
  }

  async load(): Promise<Postings> {
    return this.postings;
  }
}

/** A list as stored in a term leaf. */
export class StoredList implements PostingList {
  readonly df: number;
  readonly chunkCount: number;
  readonly coversUpTo = Infinity;
  readonly inMemory: boolean;
  private readonly store: PageStore;
  private readonly entry: TermEntry;
  private inline: Postings | null = null;

  constructor(store: PageStore, entry: TermEntry) {
    this.store = store;
    this.entry = entry;
    this.df = entry.df;
    const p = entry.postings;
    this.inMemory = p.mode === 'inline';
    this.chunkCount = p.mode === 'inline' ? 1 : p.mode === 'chunks' ? p.refs.length : p.tree.count;
  }

  async chunksCovering(fromDoc: number, toDoc: number, signal?: AbortSignal): Promise<ChunkInfo[]> {
    const p = this.entry.postings;
    if (p.mode === 'inline') return [{ index: 0, first: 0, ref: null }];
    if (p.mode === 'chunks') {
      const a = floorNumber(p.firstDocs, fromDoc);
      const b = floorNumber(p.firstDocs, toDoc);
      const out: ChunkInfo[] = [];
      for (let i = a; i <= b; i++) out.push({ index: i, first: p.firstDocs[i]!, ref: p.refs[i]! });
      return out;
    }
    const [a, b] = await Promise.all([
      leafFor(this.store, p.tree, fromDoc, signal),
      leafFor(this.store, p.tree, toDoc, signal),
    ]);
    if (!a || !b) return [];
    const span = await leavesBetween(this.store, p.tree, a.index, b.index + 1, signal);
    return span.refs.map((ref, i) => ({ index: a.index + i, first: span.fences[i] as number, ref }));
  }

  async chunkAt(index: number, signal?: AbortSignal): Promise<ChunkInfo | null> {
    const p = this.entry.postings;
    if (index < 0 || index >= this.chunkCount) return null;
    if (p.mode === 'inline') return { index: 0, first: 0, ref: null };
    if (p.mode === 'chunks') return { index, first: p.firstDocs[index]!, ref: p.refs[index]! };
    const at = await leavesBetween(this.store, p.tree, index, index + 1, signal);
    const ref = at.refs[0];
    return ref ? { index, first: at.fences[0] as number, ref } : null;
  }

  async load(chunk: ChunkInfo, signal?: AbortSignal): Promise<Postings> {
    const p = this.entry.postings;
    if (p.mode === 'inline') {
      this.inline ??= decodePostings(p.block);
      return this.inline;
    }
    if (!chunk.ref) throw new Error('chunk has no ref');
    return this.store.get(chunk.ref, decodePostings, signal);
  }
}

/** Several lists read as one, from the first chunk of each. */
export interface FirstChunks {
  /** Every doc found in any of the first chunks. Each one is in at least one of the lists. */
  list: MemoryList;
  /**
   * A doc under this number that is missing from `list` is in none of the lists.
   * At or past it, a missing doc might still be in a part that was not read.
   */
  certainBelow: number;
}

/**
 * Several lists read as one: a doc is in the result when it is in any of them.
 * Only the first chunk of each is read. That is the whole list for all but the
 * most common terms, and for those it is their most prominent docs.
 */
export async function unionOfFirstChunks(lists: PostingList[], signal?: AbortSignal): Promise<FirstChunks> {
  const loaded = await Promise.all(
    lists.map(async (list) => {
      const first = await list.chunkAt(0, signal);
      if (!first) return { postings: { docs: new Uint32Array(), payload: null } as Postings, end: Infinity };
      const postings = await list.load(first, signal);
      let end = list.coversUpTo;
      if (list.chunkCount > 1) {
        const last = postings.docs[postings.docs.length - 1];
        end = Math.min(end, last === undefined ? 0 : last + 1);
      }
      return { postings, end };
    }),
  );
  const certainBelow = loaded.reduce((min, l) => Math.min(min, l.end), Infinity);
  const merged = new Map<number, number>();
  let anyPayload = false;
  for (const { postings } of loaded) {
    if (postings.payload) anyPayload = true;
    for (let i = 0; i < postings.docs.length; i++) {
      const doc = postings.docs[i]!;
      merged.set(doc, (merged.get(doc) ?? 0) | (postings.payload ? postings.payload[i]! : 0));
    }
  }
  const docs = Uint32Array.from(merged.keys()).sort();
  const payload = anyPayload ? Uint8Array.from(docs, (doc) => merged.get(doc)!) : null;
  const df = lists.reduce((sum, l) => sum + l.df, 0);
  return { list: new MemoryList({ docs, payload }, df), certainBelow };
}
