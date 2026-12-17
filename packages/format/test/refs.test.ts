import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ByteWriter,
  FENCE_NONE,
  FENCE_NUMBER,
  FENCE_TERM,
  compareTerms,
  decodeDigestPage,
  decodeDirPage,
  encodeDigestPage,
  encodeDirPage,
  floorNumber,
  floorTerm,
} from '../src/index.ts';
import type { DirEntry, Ref } from '../src/index.ts';
import { OPEN, asRead, digest, ref, text } from './helpers.ts';

const refs = fc.array(ref, { maxLength: 20 });
const HASH = '00'.repeat(16);

describe('directory pages', () => {
  it('with no fences give back their refs in order', () => {
    fc.assert(
      fc.property(refs, digest, (written, self) => {
        const page = decodeDirPage(encodeDirPage(FENCE_NONE, written.map((r) => ({ ref: r })), OPEN), self);
        expect(page).toEqual({ kind: FENCE_NONE, terms: [], numbers: [], refs: written.map((r) => asRead(r, self)) });
      }),
      { numRuns: 100 },
    );
  });

  it('fenced by term give back each term with its ref', () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(text, ref), { maxLength: 20 }), digest, (written, self) => {
        const entries: DirEntry[] = written.map(([fence, r]) => ({ fence, ref: r }));
        const page = decodeDirPage(encodeDirPage(FENCE_TERM, entries, OPEN), self);
        expect(page).toEqual({ kind: FENCE_TERM, terms: written.map(([fence]) => fence), numbers: [], refs: written.map(([, r]) => asRead(r, self)) });
      }),
      { numRuns: 100 },
    );
  });

  it('fenced by number give back each number with its ref', () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.oneof(fc.constant(0), fc.nat(1000), fc.nat(0xffffffff)), ref), { maxLength: 20 }), digest, (written, self) => {
        // Fences are first docs, so they never go down. Two the same are allowed.
        let fence = 0;
        const entries: DirEntry[] = written.map(([gap, r]) => ({ fence: (fence += gap), ref: r }));
        const page = decodeDirPage(encodeDirPage(FENCE_NUMBER, entries, OPEN), self);
        expect(page).toEqual({ kind: FENCE_NUMBER, terms: [], numbers: entries.map((e) => e.fence), refs: written.map(([, r]) => asRead(r, self)) });
      }),
      { numRuns: 100 },
    );
  });

  it('write each pack digest once, however many refs point into that pack', () => {
    const pack = 'ab'.repeat(32);
    const page = (count: number): Uint8Array =>
      encodeDirPage(FENCE_NONE, Array.from({ length: count }, (_, i) => ({ ref: [pack, i, 1, HASH] as Ref })), OPEN);
    // One more ref costs its three small numbers and its hash, not another 32-byte digest.
    expect(page(51).length - page(50).length).toBe(3 + 16);
  });

  it('name their own pack without its digest, which is not known when the page is written', () => {
    const own = encodeDirPage(FENCE_NONE, [{ ref: [OPEN, 5, 9, HASH] }], OPEN);
    const other = encodeDirPage(FENCE_NONE, [{ ref: ['cd'.repeat(32), 5, 9, HASH] }], OPEN);
    expect(other.length - own.length).toBe(32);
    expect(decodeDirPage(own, 'ef'.repeat(32)).refs).toEqual([['ef'.repeat(32), 5, 9, HASH]]);
  });

  it('refuse a ref into some other pack that has no digest yet', () => {
    expect(() => encodeDirPage(FENCE_NONE, [{ ref: ['open:8', 0, 1, HASH] }], OPEN)).toThrow('ref to a pack that is not finished: open:8');
  });

  it('refuse a fence of the wrong kind, and numbers that go down', () => {
    const r: Ref = [OPEN, 0, 1, HASH];
    expect(() => encodeDirPage(FENCE_TERM, [{ ref: r }], OPEN)).toThrow('term fence expected');
    expect(() => encodeDirPage(FENCE_TERM, [{ fence: 3, ref: r }], OPEN)).toThrow('term fence expected');
    expect(() => encodeDirPage(FENCE_NUMBER, [{ fence: 'a', ref: r }], OPEN)).toThrow('ascending number fence expected');
    expect(() => encodeDirPage(FENCE_NUMBER, [{ fence: 5, ref: r }, { fence: 4, ref: r }], OPEN)).toThrow('ascending number fence expected');
  });

  it('refuse a page of a kind they do not know, or with a ref outside its pack table', () => {
    expect(() => decodeDirPage(new ByteWriter().varint(0).u8(3).varint(0).finish(), OPEN)).toThrow('unknown directory kind');
    // An empty pack table, then one ref that asks for the fifth pack in it.
    const stray = new ByteWriter().varint(0).u8(FENCE_NONE).varint(1).varint(5).varint(0).varint(1).bytes(new Uint8Array(16)).finish();
    expect(() => decodeDirPage(stray, OPEN)).toThrow('ref names a pack outside the page table');
  });
});

describe('floorTerm and floorNumber', () => {
  it('pick the last fence that is not above the key, or the first entry when all are', () => {
    expect(floorTerm(['b', 'd', 'f'], 'a')).toBe(0);
    expect(floorTerm(['b', 'd', 'f'], 'b')).toBe(0);
    expect(floorTerm(['b', 'd', 'f'], 'c')).toBe(0);
    expect(floorTerm(['b', 'd', 'f'], 'd')).toBe(1);
    expect(floorTerm(['b', 'd', 'f'], 'z')).toBe(2);
    expect(floorNumber([10, 20, 30], 5)).toBe(0);
    expect(floorNumber([10, 20, 30], 20)).toBe(1);
    expect(floorNumber([10, 20, 30], 29)).toBe(1);
    expect(floorNumber([10, 20, 30], 1e9)).toBe(2);
    expect(floorTerm([], 'a')).toBe(0);
    expect(floorNumber([], 7)).toBe(0);
  });

  it('agree with looking at every term fence in turn', () => {
    fc.assert(
      fc.property(fc.uniqueArray(text, { maxLength: 30 }), text, (terms, key) => {
        const fences = [...terms].sort(compareTerms);
        const below = fences.filter((f) => compareTerms(f, key) <= 0).length;
        expect(floorTerm(fences, key)).toBe(Math.max(0, below - 1));
      }),
      { numRuns: 200 },
    );
  });

  it('agree with looking at every number fence in turn', () => {
    fc.assert(
      fc.property(fc.array(fc.nat(200), { maxLength: 30 }), fc.nat(220), (numbers, key) => {
        const fences = [...numbers].sort((a, b) => a - b);
        const below = fences.filter((f) => f <= key).length;
        expect(floorNumber(fences, key)).toBe(Math.max(0, below - 1));
        expect(floorNumber(Uint32Array.from(fences), key)).toBe(Math.max(0, below - 1));
      }),
      { numRuns: 200 },
    );
  });
});

describe('digest pages', () => {
  it('give back the digests they were made from', () => {
    fc.assert(
      fc.property(fc.array(digest, { maxLength: 20 }), (digests) => {
        const raw = encodeDigestPage(digests);
        expect(raw.length).toBe(digests.length * 32);
        expect(decodeDigestPage(raw)).toEqual(digests);
      }),
      { numRuns: 100 },
    );
  });

  it('refuse a page that ends part way through a digest', () => {
    expect(() => decodeDigestPage(new Uint8Array(33))).toThrow('partial entry');
    expect(decodeDigestPage(new Uint8Array())).toEqual([]);
  });
});
