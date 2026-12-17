import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PACK_MAX_BYTES, PAGE_MAX_BYTES, parseCid, toV1 } from '@open-stacks/format';
import { MemorySource, StacksIndex, parseQuery, searchSegment } from '../src/index.ts';
import { COMMON, TINY, build, randomCorpus, scan } from './helpers.ts';

const EVERYTHING = { want: 1e9, enough: Infinity, chunkBudget: 1e9, prefixTerms: 1e9, readMax: 1e9, stepBytes: Infinity };

describe('index built with tiny pages, so every structure goes deep', () => {
  const built = build(randomCorpus(7, 1500), TINY);

  it('uses multi-level trees, chunked lists and chunk trees', () => {
    expect(built.header.docCount).toBe(1500);
    expect(built.header.terms.depth).toBeGreaterThan(1);
    expect(built.header.records.depth).toBeGreaterThan(2);
    expect(built.header.packs.count).toBeGreaterThan(20);
  });

  it('returns every record by doc number', async () => {
    for (let doc = 0; doc < built.records.length; doc += 7) {
      expect(await built.index.record(0, doc)).toEqual(built.records[doc]);
    }
    expect(await built.index.record(0, built.records.length - 1)).toEqual(built.records.at(-1));
    expect(await built.index.record(0, built.records.length)).toBeNull();
  });

  it('finds records by collection and id', async () => {
    for (let doc = 0; doc < built.records.length; doc += 31) {
      const record = built.records[doc]!;
      const hit = await built.index.byId(record.collection, record.id);
      expect(hit?.doc).toBe(doc);
      expect(hit?.record).toEqual(record);
    }
    expect(await built.index.byId('alpha', 'nope')).toBeNull();
  });

  it('finds records by CID in either version', async () => {
    let checked = 0;
    for (let doc = 0; doc < built.records.length && checked < 40; doc += 13) {
      const record = built.records[doc]!;
      if (record.cid === '') continue;
      checked++;
      const cid = parseCid(record.cid);
      const forms = [record.cid];
      if (cid.code === 0x70) forms.push(cid.toV0().toString());
      for (const form of forms) {
        const hits = await built.index.byCid(form);
        expect(hits.map((h) => h.doc)).toContain(doc);
        expect(toV1(parseCid(hits[0]!.record.cid)).toString()).toBe(record.cid);
      }
    }
    expect(checked).toBeGreaterThan(10);
    expect(await built.index.byCid('bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy')).toEqual([]);
  });

  it('matches a full scan for word and filter queries', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(...COMMON, 'w1', 'w2a', 'zzz'), { minLength: 0, maxLength: 3 }),
        fc.option(fc.constantFrom('alpha', 'beta', 'gamma', 'missing'), { nil: undefined }),
        fc.option(fc.constantFrom('book', 'image', 'article'), { nil: undefined }),
        fc.option(fc.constantFrom('es', 'en'), { nil: undefined }),
        // How many entries may be read to check words: none, a few, or as many as it likes.
        fc.constantFrom(0, 3, 1e9),
        async (words, collection, kind, language, readMax) => {
          const filters = {
            ...(collection ? { collection } : {}),
            ...(kind ? { kind } : {}),
            ...(language ? { language } : {}),
          };
          const query = parseQuery(words.join(' '), filters);
          if (query.words.length + query.filters.length === 0) return;
          const got = await searchSegment(built.index.store, built.header, query, { ...EVERYTHING, readMax });
          expect(got.complete).toBe(true);
          expect(got.hits).toEqual(scan(built.records, query));
        },
      ),
      { numRuns: 150 },
    );
  });

  it('with a small budget returns the most prominent matches and says it is not everything', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(...COMMON.slice(0, 6)), { minLength: 1, maxLength: 3 }),
        fc.integer({ min: 0, max: 6 }),
        fc.integer({ min: 1, max: 40 }),
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 0, max: 10 }),
        fc.option(fc.constantFrom('alpha', 'beta'), { nil: undefined }),
        fc.constantFrom(0, 40, 400, Infinity),
        async (words, chunkBudget, want, enough, readMax, collection, stepBytes) => {
          const query = parseQuery(words.join(' '), collection ? { collection } : {});
          const expected = scan(built.records, query);
          const got = await searchSegment(built.index.store, built.header, query, { want, enough, chunkBudget, prefixTerms: 16, readMax, stepBytes });
          const expectedDocs = expected.map((h) => h.doc).sort((a, b) => a - b);
          const gotDocs = got.hits.map((h) => h.doc).sort((a, b) => a - b);
          // Whatever comes back is right, and it is an unbroken run from the most prominent match down.
          expect(gotDocs).toEqual(expectedDocs.slice(0, gotDocs.length));
          if (got.complete) expect(gotDocs.length).toBe(expectedDocs.length);
          expect(got.atMost).toBeGreaterThanOrEqual(expectedDocs.length);
        },
      ),
      { numRuns: 150 },
    );
  });

  it('answers as-you-type queries with nothing wrong in them', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(...COMMON), { minLength: 0, maxLength: 2 }),
        fc.constantFrom('l', 'lu', 'ca', 'w', 'w1', 'hist', 'zz', 'a'),
        fc.boolean(),
        async (words, prefix, generous) => {
          const query = parseQuery([...words, prefix].join(' '), {}, true);
          expect(query.prefix).toBe(prefix);
          const expected = scan(built.records, query);
          const got = await searchSegment(built.index.store, built.header, query, generous ? EVERYTHING : { want: 20, enough: 6, chunkBudget: 8, prefixTerms: 4, readMax: 5, stepBytes: 200 });
          const allowed = new Map(expected.map((h) => [h.doc, h.score]));
          for (const hit of got.hits) expect(allowed.has(hit.doc)).toBe(true);
          if (got.complete) expect(got.hits.map((h) => h.doc).sort((a, b) => a - b)).toEqual(expected.map((h) => h.doc).sort((a, b) => a - b));
        },
      ),
      { numRuns: 120 },
    );
  });

  it('pages through results in order and fetches the records', async () => {
    const all = scan(built.records, parseQuery('luna'));
    const first = await built.index.search('luna', { limit: 5, limits: EVERYTHING });
    const second = await built.index.search('luna', { limit: 5, offset: 5, limits: EVERYTHING });
    expect(first.found).toBe(all.length);
    expect(first.complete).toBe(true);
    expect([...first.hits, ...second.hits].map((h) => h.doc)).toEqual(all.slice(0, 10).map((h) => h.doc));
    expect(first.hits[0]!.record).toEqual(built.records[first.hits[0]!.doc]);
  });

  it('reports what a query cost, and costs nothing the second time', async () => {
    const fresh = new StacksIndex(new MemorySource(built.packs), built.root);
    const cold = await fresh.search('luna mar', { limit: 5 });
    expect(cold.cost.fetches).toBeGreaterThan(0);
    expect(cold.cost.bytes).toBeGreaterThan(0);
    const warm = await fresh.search('luna mar', { limit: 5 });
    expect(warm.cost.fetches).toBe(0);
    expect(warm.hits).toEqual(cold.hits);
  });

  it('with no query returns the most prominent entries', async () => {
    const result = await built.index.search('', { limit: 3 });
    expect(result.hits.map((h) => h.doc)).toEqual([0, 1, 2]);
    expect(result.complete).toBe(false);
  });

  it('keeps every page and pack inside the storage limits', () => {
    for (const pack of built.packs.values()) expect(pack.length).toBeLessThanOrEqual(PACK_MAX_BYTES);
    expect(built.header.packs.count).toBe(built.packs.size);
    expect([...built.packs.values()].reduce((sum, p) => sum + p.length, 0)).toBe(built.header.packs.bytes);
    // With a 4 KiB pack target a pack holds one oversized page at most.
    for (const pack of built.packs.values()) expect(pack.length).toBeLessThanOrEqual(4096 + PAGE_MAX_BYTES);
  });

  it('refuses a page that has been altered', async () => {
    const tampered = new Map([...built.packs].map(([digest, bytes]) => [digest, bytes.slice()]));
    for (const bytes of tampered.values()) bytes[Math.floor(bytes.length / 2)]! ^= 0x01;
    const index = new StacksIndex(new MemorySource(tampered), built.root);
    await expect(index.search('luna', { limits: EVERYTHING })).rejects.toThrow(/hash/);
  });
});

describe('builds are repeatable', () => {
  const corpus = randomCorpus(11, 600);

  it('gives the same packs every time, whatever the input order', () => {
    const a = build(corpus, TINY);
    const b = build([...corpus].reverse(), TINY);
    expect(b.header).toEqual(a.header);
    expect([...b.packs.keys()].sort()).toEqual([...a.packs.keys()].sort());
  });

  it('gives the same packs however much is held in memory before spilling to disk', () => {
    const a = build(corpus, { ...TINY, runPostings: 50 });
    const b = build(corpus, { ...TINY, runPostings: 1e9 });
    expect(b.header).toEqual(a.header);
  });

  it('works at default sizes too', async () => {
    const built = build(corpus);
    const query = parseQuery('luna mar');
    const got = await searchSegment(built.index.store, built.header, query);
    expect(got.hits).toEqual(scan(built.records, query));
    expect(built.header.terms.depth).toBeLessThanOrEqual(1);
  });
});
