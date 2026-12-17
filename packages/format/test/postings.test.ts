import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { decodePostings, encodePostings, firstDocOf } from '../src/index.ts';

/** Doc numbers in ascending order, anywhere in the 32-bit range, each with a payload byte. */
const postings = fc
  .uniqueArray(fc.tuple(fc.oneof(fc.nat(500), fc.nat(0xffffffff)), fc.nat(255)), { selector: ([doc]) => doc, maxLength: 120 })
  .map((pairs) => [...pairs].sort((a, b) => a[0] - b[0]))
  .map((pairs) => ({ docs: pairs.map(([doc]) => doc), payload: pairs.map(([, byte]) => byte) }));

describe('posting blocks', () => {
  it('give back the docs and the payload byte of each', () => {
    fc.assert(
      fc.property(postings, ({ docs, payload }) => {
        const decoded = decodePostings(encodePostings(docs, payload));
        expect(Array.from(decoded.docs)).toEqual(docs);
        expect(Array.from(decoded.payload!)).toEqual(payload);
      }),
      { numRuns: 150 },
    );
  });

  it('carry no payload for filter terms', () => {
    fc.assert(
      fc.property(postings, ({ docs }) => {
        const raw = encodePostings(docs, null);
        const decoded = decodePostings(raw);
        expect(Array.from(decoded.docs)).toEqual(docs);
        expect(decoded.payload).toBeNull();
        // One byte a doc is what a payload costs, so leaving it out has to save exactly that.
        expect(encodePostings(docs, docs.map(() => 0)).length - raw.length).toBe(docs.length);
      }),
      { numRuns: 100 },
    );
  });

  it('encode a stretch of a longer list on its own', () => {
    fc.assert(
      fc.property(postings, fc.nat(120), fc.nat(120), ({ docs, payload }, a, b) => {
        const start = Math.min(a, b, docs.length);
        const end = Math.min(Math.max(a, b), docs.length);
        const decoded = decodePostings(encodePostings(docs, payload, start, end));
        expect(Array.from(decoded.docs)).toEqual(docs.slice(start, end));
        expect(Array.from(decoded.payload!)).toEqual(payload.slice(start, end));
        expect(encodePostings(docs, payload, start, end)).toEqual(encodePostings(docs.slice(start, end), payload.slice(start, end)));
      }),
      { numRuns: 150 },
    );
  });

  it('take typed arrays as well as plain ones', () => {
    const docs = Uint32Array.of(3, 4, 4_000_000_000);
    const payload = Uint8Array.of(9, 0, 255);
    expect(encodePostings(docs, payload)).toEqual(encodePostings([3, 4, 4_000_000_000], [9, 0, 255]));
  });

  it('tell the first doc without decoding the rest', () => {
    fc.assert(
      fc.property(postings, fc.boolean(), ({ docs, payload }, withPayload) => {
        fc.pre(docs.length > 0);
        expect(firstDocOf(encodePostings(docs, withPayload ? payload : null))).toBe(docs[0]);
      }),
      { numRuns: 100 },
    );
    expect(() => firstDocOf(encodePostings([], null))).toThrow('empty posting block');
  });

  it('refuse docs that repeat or go backwards', () => {
    expect(() => encodePostings([5, 5], null)).toThrow('postings must ascend');
    expect(() => encodePostings([5, 3], null)).toThrow('postings must ascend');
    expect(() => encodePostings([0, 0], [1, 1])).toThrow('postings must ascend');
    // The same docs are fine when the stretch asked for leaves the repeat out.
    expect(Array.from(decodePostings(encodePostings([5, 5, 9], null, 1, 3)).docs)).toEqual([5, 9]);
  });

  it('refuse a block that was cut short', () => {
    const raw = encodePostings([1, 2, 3], [7, 8, 9]);
    expect(() => decodePostings(raw.subarray(0, raw.length - 1))).toThrow('read past end');
    expect(() => decodePostings(new Uint8Array())).toThrow('read past end');
  });
});
