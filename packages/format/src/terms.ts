// Term leaves: sorted terms, each with its posting list inline (most terms) or
// with the places to find it (frequent terms).

import { fromUtf8, utf8 } from './bytes.ts';
import { RefDecoder, RefEncoder } from './refs.ts';
import { compareTerms } from './tokenize.ts';
import type { Ref, Tree } from './types.ts';

export type TermPostings =
  /** The encoded posting block itself. */
  | { mode: 'inline'; block: Uint8Array }
  /** A short list of posting chunk pages, each with the first doc it holds. */
  | { mode: 'chunks'; firstDocs: number[]; refs: Ref[] }
  /** A tree of posting chunk pages, fenced by first doc. */
  | { mode: 'tree'; tree: Tree };

export interface TermEntry {
  term: string;
  /** How many docs the term appears in. */
  df: number;
  postings: TermPostings;
}

const MODE_INLINE = 0;
const MODE_CHUNKS = 1;
const MODE_TREE = 2;

function sharedPrefix(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

/** Rough raw size of an entry, used by the builder to decide when a leaf is full. */
export function termEntrySize(entry: TermEntry): number {
  const base = entry.term.length + 8;
  if (entry.postings.mode === 'inline') return base + entry.postings.block.length + 2;
  if (entry.postings.mode === 'chunks') return base + entry.postings.refs.length * 28 + 34;
  return base + 64;
}

export function encodeTermLeaf(entries: TermEntry[], self: string): Uint8Array {
  const enc = new RefEncoder(self);
  const w = enc.body;
  w.varint(entries.length);
  let previous: Uint8Array = new Uint8Array();
  for (const entry of entries) {
    const bytes = utf8(entry.term);
    const shared = sharedPrefix(previous, bytes);
    w.varint(shared).lp(bytes.subarray(shared)).varint(entry.df);
    previous = bytes;
    const p = entry.postings;
    if (p.mode === 'inline') {
      w.varint(MODE_INLINE).lp(p.block);
    } else if (p.mode === 'chunks') {
      w.varint(MODE_CHUNKS).varint(p.refs.length);
      let last = 0;
      for (let i = 0; i < p.refs.length; i++) {
        w.varint(p.firstDocs[i]! - last);
        last = p.firstDocs[i]!;
        enc.ref(p.refs[i]!);
      }
    } else {
      if (!p.tree.root) throw new Error('chunk tree without a root');
      w.varint(MODE_TREE).varint(p.tree.count).varint(p.tree.depth).varint(p.tree.fanout);
      enc.ref(p.tree.root);
    }
  }
  return enc.finish();
}

export interface TermLeaf {
  terms: string[];
  entries: TermEntry[];
}

export function decodeTermLeaf(raw: Uint8Array, self: string): TermLeaf {
  const dec = new RefDecoder(raw, self);
  const r = dec.reader;
  const count = r.varint();
  const leaf: TermLeaf = { terms: [], entries: [] };
  let previous: Uint8Array = new Uint8Array();
  for (let i = 0; i < count; i++) {
    const shared = r.varint();
    const suffix = r.lp();
    const bytes = new Uint8Array(shared + suffix.length);
    bytes.set(previous.subarray(0, shared));
    bytes.set(suffix, shared);
    previous = bytes;
    const term = fromUtf8(bytes);
    const df = r.varint();
    const mode = r.varint();
    let postings: TermPostings;
    if (mode === MODE_INLINE) {
      postings = { mode: 'inline', block: r.lp() };
    } else if (mode === MODE_CHUNKS) {
      const n = r.varint();
      const firstDocs: number[] = [];
      const refs: Ref[] = [];
      let last = 0;
      for (let k = 0; k < n; k++) {
        last += r.varint();
        firstDocs.push(last);
        refs.push(dec.ref());
      }
      postings = { mode: 'chunks', firstDocs, refs };
    } else if (mode === MODE_TREE) {
      const chunkCount = r.varint();
      const depth = r.varint();
      const fanout = r.varint();
      postings = { mode: 'tree', tree: { count: chunkCount, depth, fanout, root: dec.ref() } };
    } else {
      throw new Error('unknown posting mode');
    }
    leaf.terms.push(term);
    leaf.entries.push({ term, df, postings });
  }
  return leaf;
}

/** Index of the first term that is not less than `key` (may equal terms.length). */
export function lowerBound(terms: readonly string[], key: string): number {
  let lo = 0;
  let hi = terms.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareTerms(terms[mid]!, key) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function findTerm(leaf: TermLeaf, term: string): TermEntry | null {
  const i = lowerBound(leaf.terms, term);
  return leaf.terms[i] === term ? leaf.entries[i]! : null;
}
