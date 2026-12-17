import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compareTerms, decodeTermLeaf, encodeTermLeaf, findTerm, lowerBound } from '../src/index.ts';
import type { TermEntry, TermPostings } from '../src/index.ts';
import { OPEN, asRead, digest, ref, text } from './helpers.ts';

const inline: fc.Arbitrary<TermPostings> = fc.record({ mode: fc.constant('inline' as const), block: fc.uint8Array({ maxLength: 40 }) });

/** Chunk pages listed by the first doc each one holds, which only ever goes up. */
const chunks: fc.Arbitrary<TermPostings> = fc.array(fc.tuple(fc.nat(100_000), ref), { minLength: 1, maxLength: 5 }).map((list) => {
  let doc = 0;
  return { mode: 'chunks' as const, firstDocs: list.map(([gap]) => (doc += gap)), refs: list.map(([, r]) => r) };
});

const chunkTree: fc.Arbitrary<TermPostings> = fc.record({
  mode: fc.constant('tree' as const),
  tree: fc.record({ count: fc.integer({ min: 1, max: 1_000_000 }), depth: fc.nat(5), fanout: fc.integer({ min: 2, max: 1024 }), root: ref }),
});

/** A leaf's worth of entries, sorted the way the builder sorts them. */
const entries: fc.Arbitrary<TermEntry[]> = fc
  .uniqueArray(fc.tuple(fc.oneof(text, fc.constantFrom('luna', 'lunar', 'lunes', 'mar', '\u0001k:book', '\u{1F600}', '～')), fc.nat(5_000_000), fc.oneof(inline, chunks, chunkTree)), {
    selector: ([term]) => term,
    maxLength: 15,
  })
  .map((list) => list.map(([term, df, postings]) => ({ term, df, postings })).sort((a, b) => compareTerms(a.term, b.term)));

function asReadEntry(entry: TermEntry, self: string): TermEntry {
  const p = entry.postings;
  if (p.mode === 'chunks') return { ...entry, postings: { ...p, refs: p.refs.map((r) => asRead(r, self)) } };
  if (p.mode === 'tree') return { ...entry, postings: { mode: 'tree', tree: { ...p.tree, root: asRead(p.tree.root!, self) } } };
  return entry;
}

describe('term leaves', () => {
  it('give back every term with its count and where its postings are', () => {
    fc.assert(
      fc.property(entries, digest, (written, self) => {
        const leaf = decodeTermLeaf(encodeTermLeaf(written, OPEN), self);
        expect(leaf.terms).toEqual(written.map((e) => e.term));
        expect(leaf.entries).toEqual(written.map((e) => asReadEntry(e, self)));
      }),
      { numRuns: 150 },
    );
  });

  it('find each term they hold, and nothing they do not', () => {
    fc.assert(
      fc.property(entries, text, (written, other) => {
        const leaf = decodeTermLeaf(encodeTermLeaf(written, OPEN), OPEN);
        written.forEach((entry, i) => {
          expect(lowerBound(leaf.terms, entry.term)).toBe(i);
          expect(findTerm(leaf, entry.term)).toBe(leaf.entries[i]);
        });
        if (!leaf.terms.includes(other)) expect(findTerm(leaf, other)).toBeNull();
      }),
      { numRuns: 150 },
    );
  });

  it('store a term as what it adds to the term before it', () => {
    const block = Uint8Array.of(0, 1, 5);
    const leaf = (terms: string[]): Uint8Array => encodeTermLeaf(terms.map((term) => ({ term, df: 1, postings: { mode: 'inline', block } })), OPEN);
    // "lunar" after "luna" costs one letter, not five.
    expect(leaf(['luna', 'lunar']).length - leaf(['luna']).length).toBe(leaf(['luna', 'x']).length - leaf(['luna']).length);
    // The shared part is counted in bytes, and may end inside a character.
    const decoded = decodeTermLeaf(leaf(['día', 'dío', '東京', '東亰']), OPEN);
    expect(decoded.terms).toEqual(['día', 'dío', '東京', '東亰']);
  });

  it('refuse a chunk tree that has no root, and a mode they do not know', () => {
    expect(() => encodeTermLeaf([{ term: 'luna', df: 1, postings: { mode: 'tree', tree: { count: 0, depth: 0, fanout: 4, root: null } } }], OPEN)).toThrow('chunk tree without a root');
    // No pack table, one entry, term "a", count 1, then a mode number that does not exist.
    expect(() => decodeTermLeaf(Uint8Array.of(0, 1, 0, 1, 97, 1, 9), OPEN)).toThrow('unknown posting mode');
  });

  it('refuse a ref to a pack that has no digest yet, unless it is the leaf\'s own pack', () => {
    const entry = (pack: string): TermEntry => ({ term: 'luna', df: 1, postings: { mode: 'chunks', firstDocs: [0], refs: [[pack, 0, 10, '00'.repeat(16)]] } });
    expect(() => encodeTermLeaf([entry('open:8')], OPEN)).toThrow('not finished');
    expect(() => encodeTermLeaf([entry(OPEN)], OPEN)).not.toThrow();
  });
});

describe('lowerBound', () => {
  it('is the number of terms that sort before the key', () => {
    fc.assert(
      fc.property(fc.uniqueArray(text, { maxLength: 30 }), text, (terms, key) => {
        const sorted = [...terms].sort(compareTerms);
        expect(lowerBound(sorted, key)).toBe(sorted.filter((t) => compareTerms(t, key) < 0).length);
      }),
      { numRuns: 200 },
    );
    expect(lowerBound([], 'luna')).toBe(0);
  });

  it('gives the place where the terms that start with a prefix begin', () => {
    const terms = ['lu', 'luna', 'lunar', 'lunes', 'mar'];
    expect(lowerBound(terms, 'lun')).toBe(1);
    expect(lowerBound(terms, 'm')).toBe(4);
    expect(lowerBound(terms, 'z')).toBe(terms.length);
  });
});
