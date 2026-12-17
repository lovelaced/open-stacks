// Turns sample positions into doc numbers. A position counts through one
// collection's docs in a segment, and the index already keeps that list: the
// posting list of the collection's filter term. Reading the few chunks the
// positions fall in is all it takes, however large the collection is.

import { filterTerm } from '@open-stacks/format';
import type { SegmentHeader } from '@open-stacks/format';
import { StoredList, findEntry } from '@open-stacks/reader';
import type { PageStore, PostingList } from '@open-stacks/reader';

async function chunkDocs(list: PostingList, index: number, signal?: AbortSignal): Promise<Uint32Array> {
  const chunk = await list.chunkAt(index, signal);
  if (!chunk) throw new Error(`posting list has no chunk ${index}`);
  return (await list.load(chunk, signal)).docs;
}

/** Counts through every chunk. Right for any list, at the price of reading all of it. */
async function byCounting(list: PostingList, positions: number[], signal?: AbortSignal): Promise<number[]> {
  const out: number[] = [];
  let seen = 0;
  let p = 0;
  for (let i = 0; i < list.chunkCount && p < positions.length; i++) {
    const docs = await chunkDocs(list, i, signal);
    while (p < positions.length && positions[p]! < seen + docs.length) out.push(docs[positions[p++]! - seen]!);
    seen += docs.length;
  }
  return out;
}

/**
 * The docs at `positions` (ascending) of a posting list.
 *
 * The builder fills every chunk of a list to the same size except the last,
 * so a position's chunk follows from the size of the first one. Each chunk
 * read is checked against that: if one has an unexpected size, the list is
 * counted through from the start instead.
 */
export async function docsAt(list: PostingList, positions: number[], signal?: AbortSignal): Promise<number[]> {
  if (positions.length === 0) return [];
  const first = await chunkDocs(list, 0, signal);
  if (list.chunkCount === 1) return positions.filter((p) => p < first.length).map((p) => first[p]!);
  const size = first.length;
  const out: number[] = [];
  for (const position of positions) {
    const index = Math.floor(position / size);
    if (index >= list.chunkCount) return byCounting(list, positions, signal);
    const docs = await chunkDocs(list, index, signal);
    const expected = index < list.chunkCount - 1 ? size : list.df - index * size;
    if (docs.length !== expected) return byCounting(list, positions, signal);
    out.push(docs[position - index * size]!);
  }
  return out;
}

/**
 * Doc numbers for a segment's sample, ascending and without repeats, from the
 * `samples` part of that segment's choice.
 */
export async function sampleDocs(
  store: PageStore,
  segment: SegmentHeader,
  samples: { collection: string; positions: number[] }[],
  signal?: AbortSignal,
): Promise<number[]> {
  const docs = new Set<number>();
  for (const { collection, positions } of samples) {
    const entry = await findEntry(store, segment, filterTerm('collection', collection), signal);
    if (!entry) continue;
    for (const doc of await docsAt(new StoredList(store, entry), positions, signal)) docs.add(doc);
  }
  return [...docs].sort((a, b) => a - b);
}
