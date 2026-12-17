// Sample positions are turned into docs through each collection's posting
// list. Built with tiny chunks so the lists come in every stored form.

import { afterEach, describe, expect, it } from 'vitest';
import { MemorySink, SegmentBuilder, orderRecords } from '@open-stacks/builder';
import { emptyRoot, filterTerm } from '@open-stacks/format';
import type { Postings, SourceRecord } from '@open-stacks/format';
import { MemorySource, StacksIndex, StoredList, findEntry } from '@open-stacks/reader';
import type { ChunkInfo, PostingList } from '@open-stacks/reader';
import { chooseDocs } from '../src/choose.ts';
import { docsAt, sampleDocs } from '../src/sample.ts';
import { record, removeTempDirs, tempDir } from './helpers.ts';

afterEach(removeTempDirs);

/** 10 entries in "few" (stored inside the term leaf), 40 in "some" (a short chunk list), 350 in "many" (a tree of chunks). */
function corpus(): SourceRecord[] {
  const out: SourceRecord[] = [];
  for (let i = 0; i < 400; i++) out.push(record(i % 44 === 0 ? 'few' : i % 10 === 3 ? 'some' : 'many', `n${i}`));
  return out;
}

async function build() {
  const sink = new MemorySink();
  const builder = new SegmentBuilder({
    sink,
    workDir: tempDir(),
    fanout: 4,
    wideFanout: 3,
    packTarget: 4096,
    leafTarget: 500,
    chunkPostings: 16,
    inlineBytes: 24,
    inlineChunks: 3,
    recordsPerPage: 8,
    runPostings: 700,
  });
  for (const item of orderRecords(corpus())) builder.add(item);
  const header = builder.finish();
  const index = new StacksIndex(new MemorySource(sink.packs), { ...emptyRoot('2026-01-01T00:00:00Z'), docCount: header.docCount, segments: [header] });
  const members = new Map<string, number[]>();
  for (let doc = 0; doc < header.docCount; doc++) {
    const collection = (await index.record(0, doc))!.collection;
    members.set(collection, [...(members.get(collection) ?? []), doc]);
  }
  return { header, index, members };
}

/** A list cut into chunks of the given sizes, to stand in for one the builder had to shrink partway. */
function listOf(sizes: number[]): { list: PostingList; docs: number[] } {
  const docs: number[] = [];
  const chunks: Postings[] = [];
  let doc = 0;
  for (const size of sizes) {
    const mine: number[] = [];
    for (let i = 0; i < size; i++) mine.push((doc += 3));
    docs.push(...mine);
    chunks.push({ docs: Uint32Array.from(mine), payload: null });
  }
  const info = (index: number): ChunkInfo => ({ index, first: chunks[index]!.docs[0]!, ref: null });
  const list: PostingList = {
    df: docs.length,
    chunkCount: chunks.length,
    coversUpTo: Infinity,
    inMemory: false,
    chunksCovering: async () => chunks.map((_, i) => info(i)),
    chunkAt: async (index) => (chunks[index] ? info(index) : null),
    load: async (chunk) => chunks[chunk.index]!,
  };
  return { list, docs };
}

describe('sample positions', () => {
  it('find the same docs a full scan does, however the list is stored', async () => {
    const { header, index, members } = await build();
    expect([...members].map(([id, docs]) => [id, docs.length]).sort()).toEqual([['few', 10], ['many', 350], ['some', 40]]);
    const modes: string[] = [];
    for (const [collection, docs] of members) {
      const entry = (await findEntry(index.store, header, filterTerm('collection', collection)))!;
      modes.push(entry.postings.mode);
      const list = new StoredList(index.store, entry);
      const every = docs.map((_, i) => i);
      expect(await docsAt(list, every)).toEqual(docs);
      const some = every.filter((p) => p % 7 === 2);
      expect(await docsAt(list, some)).toEqual(some.map((p) => docs[p]));
      expect(await docsAt(list, [docs.length - 1])).toEqual([docs[docs.length - 1]]);
      expect(await docsAt(list, [])).toEqual([]);
    }
    expect(modes.sort()).toEqual(['chunks', 'inline', 'tree']);
  });

  it('read only the chunks the positions fall in', async () => {
    const { header, index } = await build();
    const entry = (await findEntry(index.store, header, filterTerm('collection', 'many')))!;
    index.store.clear();
    index.store.resetStats();
    await docsAt(new StoredList(index.store, entry), [200]);
    // The first chunk, the one position 200 is in, and the directory pages on the way to each: not the list's 22 chunks.
    expect(index.store.stats.fetches).toBeLessThanOrEqual(8);
  });

  it('turn a choice into docs of the right collections, ascending and once each', async () => {
    const { header, index, members } = await build();
    const choice = chooseDocs({ segments: [{ docCount: header.docCount, collections: header.collections }], budget: 200, day: 20_804, perCollection: 12 });
    const [segment] = choice.segments;
    expect(segment!.samples.map((s) => [s.collection, s.positions.length])).toEqual([['few', 10], ['many', 12], ['some', 12]]);
    const docs = await sampleDocs(index.store, header, segment!.samples);
    expect(docs.length).toBe(34);
    for (let i = 1; i < docs.length; i++) expect(docs[i]).toBeGreaterThan(docs[i - 1]!);
    for (const { collection, positions } of segment!.samples) {
      const mine = members.get(collection)!;
      for (const p of positions) expect(docs).toContain(mine[p]);
    }
  });

  it('skip a collection the segment does not have', async () => {
    const { header, index } = await build();
    expect(await sampleDocs(index.store, header, [{ collection: 'nowhere', positions: [0, 1] }])).toEqual([]);
  });

  it('count through the list when its chunks are not all the same size', async () => {
    for (const sizes of [[8, 8, 4, 4, 4, 1], [8, 8, 8, 8], [8, 8, 8, 3], [5], [8, 8, 2, 2, 2, 2, 2]]) {
      const { list, docs } = listOf(sizes);
      const every = docs.map((_, i) => i);
      expect(await docsAt(list, every)).toEqual(docs);
      for (const p of every) expect(await docsAt(list, [p])).toEqual([docs[p]]);
      expect(await docsAt(list, [docs.length + 5])).toEqual([]);
    }
  });
});
