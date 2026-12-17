// A segment built from a few hundred records, with pages small enough that its
// record and term trees are several levels deep.

import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  KEY_SHARD_TARGET,
  PACK_MAX_BYTES,
  PAGE_MAX_BYTES,
  PAGE_RAW_MAX,
  PAGE_RAW_TARGET,
  PageTooLarge,
  RECORDS_PER_PAGE_MAX,
  analyze,
  bytesEqual,
  compareTerms,
  decodeTermLeaf,
  emptyRoot,
  encodeRoot,
  loadPage,
  packCid,
  packDigest,
  toHex,
} from '@open-stacks/format';
import type { IndexRecord, Ref, RootManifest, SegmentHeader, SourceRecord } from '@open-stacks/format';
import { MemorySource, PageStore, StacksIndex, leavesBetween } from '@open-stacks/reader';
import { MemorySink, SegmentBuilder, assembleRoot, orderRecords } from '../src/index.ts';
import type { SegmentOptions } from '../src/index.ts';
import { TINY, corpus, noise, removeScratch, rng, scratch } from './helpers.ts';

interface Built {
  records: IndexRecord[];
  header: SegmentHeader;
  packs: Map<string, Uint8Array>;
  /** Pack digests in the order the packs were finished. */
  digests: string[];
  /** The ref of every page that was stored. */
  pages: Ref[];
  /** How many times a page was turned away for being too large. */
  tooLarge: number;
}

function build(sources: SourceRecord[], options: Partial<Omit<SegmentOptions, 'sink' | 'workDir'>>): Built {
  const records = orderRecords(sources);
  const sink = new MemorySink();
  const builder = new SegmentBuilder({ sink, workDir: scratch(), ...options });
  const appended = vi.spyOn(builder.writer, 'append');
  for (const record of records) builder.add(record);
  const header = builder.finish();
  const pages = appended.mock.results.flatMap((result) => (result.type === 'return' ? [result.value] : []));
  const tooLarge = appended.mock.results.filter((result) => result.type === 'throw' && result.value instanceof PageTooLarge).length;
  return { records, header, packs: sink.packs, digests: builder.writer.digests, pages, tooLarge };
}

afterAll(removeScratch);

function rootOf(header: SegmentHeader): RootManifest {
  return assembleRoot({ collections: [], segments: [header], overlay: null, builtAt: '2026-01-01T00:00:00Z', sequence: 1 });
}

function reader(built: Built): StacksIndex {
  return new StacksIndex(new MemorySource(built.packs), { ...emptyRoot('2026-01-01T00:00:00Z'), docCount: built.header.docCount, segments: [built.header] });
}

/** Records that carry `note` in a field that is stored but not searched, so they are large without adding terms. */
function bulky(count: number, note: (i: number) => string): SourceRecord[] {
  return Array.from({ length: count }, (_, i) => ({
    collection: 'alpha',
    id: `n${i}`,
    title: `luna ${i}`,
    creators: [],
    kind: 'book' as const,
    address: { path: `books/${i}.html` },
    extra: { note: note(i) },
  }));
}

describe('segment builder', () => {
  const sources = corpus(21, 300);
  const built = build(sources, TINY);

  it('makes the record and term trees several levels deep with these page sizes', () => {
    // Otherwise the tests below would pass without touching a directory page.
    expect(built.header.docCount).toBe(300);
    expect(built.header.records.depth).toBeGreaterThan(1);
    expect(built.header.terms.depth).toBeGreaterThan(1);
    expect(built.header.packs.count).toBeGreaterThan(10);
  });

  it('writes the same packs, header and root when the same records are built again', () => {
    const again = build(sources, TINY);
    expect(again.header).toEqual(built.header);
    expect(again.digests).toEqual(built.digests);
    for (const [digest, bytes] of built.packs) expect(bytesEqual(again.packs.get(digest)!, bytes)).toBe(true);
    expect(encodeRoot(rootOf(again.header))).toEqual(encodeRoot(rootOf(built.header)));
  });

  it('keeps every stored page and every pack inside the format limits', () => {
    expect(built.pages.length).toBe(built.header.stats.pages);
    for (const page of built.pages) expect(page[2]).toBeLessThanOrEqual(PAGE_MAX_BYTES);
    for (const pack of built.packs.values()) expect(pack.length).toBeLessThanOrEqual(PACK_MAX_BYTES);
    // With a small pack target, a pack goes past it only when it is a single page.
    const largestPage = Math.max(...built.pages.map((page) => page[2]));
    for (const pack of built.packs.values()) expect(pack.length).toBeLessThanOrEqual(Math.max(TINY.packTarget!, largestPage));
  });

  it('accounts for every pack and every byte in the header', () => {
    expect(built.digests.length).toBe(built.packs.size);
    expect(built.header.packs.count).toBe(built.packs.size);
    expect(built.header.packs.bytes).toBe([...built.packs.values()].reduce((sum, pack) => sum + pack.length, 0));
    for (const [digest, bytes] of built.packs) expect(packDigest(bytes)).toBe(digest);
    // The packs that hold the pack list cannot be in it. They are listed in the header instead.
    expect(built.header.packs.tail).toEqual(built.digests.slice(built.digests.length - built.header.packs.tail.length));
    expect(built.header.packs.tail.length).toBeGreaterThan(0);
  });

  it('leaves no page named by a pack that was never finished', () => {
    expect(JSON.stringify(built.header)).not.toContain('open:');
    for (const [pack, offset, length, hash] of built.pages) {
      const bytes = built.packs.get(pack);
      expect(bytes).toBeDefined();
      // Every page is where its ref says, and passes its hash check.
      expect(() => loadPage(bytes!.subarray(offset, offset + length), hash)).not.toThrow();
    }
  });

  it('counts docs per collection, and terms and postings as the records have them', () => {
    const perCollection = new Map<string, number>();
    const perTerm = new Map<string, number>();
    for (const record of built.records) {
      perCollection.set(record.collection, (perCollection.get(record.collection) ?? 0) + 1);
      const terms = analyze(record);
      for (const term of [...terms.words.keys(), ...terms.filters]) perTerm.set(term, (perTerm.get(term) ?? 0) + 1);
    }
    expect(built.header.collections).toEqual([...perCollection].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([id, count]) => ({ id, count })));
    expect(built.header.stats.terms).toBe(perTerm.size);
    expect(built.header.stats.postings).toBe([...perTerm.values()].reduce((sum, n) => sum + n, 0));
  });

  it('writes term leaves in term order, each fenced by its first term', async () => {
    const store = new PageStore(new MemorySource(built.packs));
    const { refs, fences } = await leavesBetween(store, built.header.terms, 0, built.header.terms.count);
    expect(refs.length).toBe(built.header.terms.count);
    const leaves = await Promise.all(refs.map((ref) => store.get(ref, decodeTermLeaf)));
    expect(fences).toEqual(leaves.map((leaf) => leaf.terms[0]));

    const terms = leaves.flatMap((leaf) => leaf.terms);
    for (let i = 1; i < terms.length; i++) expect(compareTerms(terms[i - 1]!, terms[i]!)).toBeLessThan(0);

    // The same terms, with the same counts, as going through the records one by one.
    const expected = new Map<string, number>();
    for (const record of built.records) {
      const analyzed = analyze(record);
      for (const term of [...analyzed.words.keys(), ...analyzed.filters]) expected.set(term, (expected.get(term) ?? 0) + 1);
    }
    expect(terms).toEqual([...expected.keys()].sort(compareTerms));
    expect(leaves.flatMap((leaf) => leaf.entries.map((entry) => entry.df))).toEqual(terms.map((term) => expected.get(term)));
  });

  it('stores records in the order they were added, which is their doc number', async () => {
    const index = reader(built);
    for (let doc = 0; doc < built.records.length; doc += 7) expect(await index.record(0, doc)).toEqual(built.records[doc]);
    expect(await index.record(0, built.records.length - 1)).toEqual(built.records.at(-1));
  });

  it('builds an empty segment with no pages in any tree', () => {
    const empty = build([], TINY);
    expect(empty.header.docCount).toBe(0);
    expect(empty.header.records).toEqual({ count: 0, depth: 0, fanout: TINY.fanout, root: null });
    expect(empty.header.terms).toEqual({ count: 0, depth: 0, fanout: TINY.fanout, root: null });
    expect(JSON.stringify(empty.header)).not.toContain('open:');
  });

  it('refuses records once it is finished, and refuses to finish twice', () => {
    const builder = new SegmentBuilder({ sink: new MemorySink(), workDir: scratch(), ...TINY });
    builder.finish();
    expect(() => builder.add(built.records[0]!)).toThrow('segment is already finished');
    expect(() => builder.finish()).toThrow('segment is already finished');
  });
});

describe('lookup keys', () => {
  it('are spread over several shards once there are enough of them, and every one is still found', async () => {
    // Each record has two keys, one for its id and one for its CID. Shards only
    // split past KEY_SHARD_TARGET keys, which is not a build option, so this takes
    // a few thousand small records.
    const count = KEY_SHARD_TARGET + 200;
    const rand = rng(41);
    const sources: SourceRecord[] = Array.from({ length: count }, (_, i) => ({
      collection: 'alpha',
      id: `n${i}`,
      title: `luna ${i % 50}`,
      creators: [],
      kind: 'book' as const,
      address: { cid: packCid(toHex(noise(rand, 32))) },
    }));
    const sharded = build(sources, { wideFanout: 3 });
    expect(sharded.header.keys.count).toBe(count * 2);
    expect(sharded.header.keys.bits).toBe(2);
    expect(sharded.header.keys.tree).toMatchObject({ count: 4, depth: 2, fanout: 3 });

    const index = reader(sharded);
    for (let doc = 0; doc < count; doc += 97) {
      const record = sharded.records[doc]!;
      expect((await index.byId(record.collection, record.id))?.doc).toBe(doc);
      expect((await index.byCid(record.cid)).map((hit) => hit.doc)).toEqual([doc]);
    }
    expect(await index.byId('alpha', 'missing')).toBeNull();
  });
});

describe('record pages at the size limits', () => {
  // No byte target, so a page fills to the record count and is far too large to store.
  const options = { recordPageBytes: Number.POSITIVE_INFINITY };

  it('splits a page that does not compress under the page limit, until each part does', async () => {
    const rand = rng(31);
    const text = (length: number): string => Array.from(noise(rand, length), (b) => (b % 36).toString(36)).join('');
    const split = build(bulky(RECORDS_PER_PAGE_MAX + 40, () => text(1200)), options);
    expect(split.tooLarge).toBeGreaterThan(0);
    for (const page of split.pages) expect(page[2]).toBeLessThanOrEqual(PAGE_MAX_BYTES);
    // Two pages if nothing had to be split: the full one and the 40 left over.
    expect(split.header.records.count).toBeGreaterThan(2);
    const index = reader(split);
    for (let doc = 0; doc < split.records.length; doc++) expect(await index.record(0, doc)).toEqual(split.records[doc]);
  });

  it('splits a page whose raw size is more than a reader will inflate, however well it compresses', async () => {
    const perRecord = Math.ceil((PAGE_RAW_MAX / RECORDS_PER_PAGE_MAX) * 1.2);
    const split = build(bulky(RECORDS_PER_PAGE_MAX + 40, () => 'a'.repeat(perRecord)), options);
    expect(split.header.records.count).toBe(3);
    for (const page of split.pages) expect(page[2]).toBeLessThanOrEqual(PAGE_MAX_BYTES);
    const index = reader(split);
    for (let doc = 0; doc < split.records.length; doc += 5) expect(await index.record(0, doc)).toEqual(split.records[doc]);
    expect(await index.record(0, split.records.length - 1)).toEqual(split.records.at(-1));
  });

  it('stops the build when one record alone is too large for a page', () => {
    const rand = rng(37);
    const text = Array.from(noise(rand, PAGE_RAW_TARGET * 2), (b) => (b % 36).toString(36)).join('');
    expect(() => build(bulky(1, () => text), {})).toThrow(PageTooLarge);
  });
});
