import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  PAGE_HASH_BYTES,
  PAGE_MAX_BYTES,
  PAGE_RAW_MAX,
  PAGE_RAW_TARGET,
  PageTooLarge,
  compress,
  decompress,
  loadPage,
  pageHash,
  sha256,
  storePage,
  toHex,
  utf8,
} from '../src/index.ts';
import { noise } from './helpers.ts';

/** Pages of every sort: empty, short, repetitive and random. */
const raw = fc.oneof(
  fc.uint8Array({ maxLength: 600 }),
  fc.tuple(fc.uint8Array({ minLength: 1, maxLength: 12 }), fc.nat(400)).map(([unit, times]) => Uint8Array.from({ length: unit.length * times }, (_, i) => unit[i % unit.length]!)),
);

describe('compress and decompress', () => {
  it('give back the bytes that went in', () => {
    fc.assert(
      fc.property(raw, (bytes) => {
        expect(decompress(compress(bytes))).toEqual(bytes);
      }),
      { numRuns: 150 },
    );
  });

  it('give the same output for the same input, call after call', () => {
    fc.assert(
      fc.property(raw, (bytes) => {
        expect(compress(bytes)).toEqual(compress(bytes.slice()));
      }),
      { numRuns: 50 },
    );
  });

  it('still produce the bytes this encoder is known by', () => {
    // Pack digests depend on these bytes. If a compressor upgrade changes them,
    // every index has to be rebuilt and ENCODER_ID in src/types.ts has to change.
    expect(toHex(compress(new Uint8Array()))).toBe('0300');
    expect(toHex(compress(utf8('open stacks, open stacks, open stacks')))).toBe('cb2f48cd53282e494cce2ed651c0c50100');
  });

  it('shrink what repeats and add little to what does not', () => {
    expect(compress(new Uint8Array(10_000)).length).toBeLessThan(100);
    expect(compress(noise(10_000)).length).toBeLessThan(10_000 + 64);
  });

  it('refuse bytes that are not a DEFLATE stream', () => {
    expect(() => decompress(Uint8Array.of(0xff, 0xff, 0xff))).toThrow();
  });
});

describe('storePage and loadPage', () => {
  it('give back the raw page when the stored bytes and the hash match', () => {
    fc.assert(
      fc.property(raw, (bytes) => {
        const stored = storePage(bytes);
        expect(stored.bytes).toEqual(compress(bytes));
        expect(loadPage(stored.bytes, stored.hash)).toEqual(bytes);
      }),
      { numRuns: 100 },
    );
  });

  it('hash the stored bytes with SHA-256, cut to the length a ref carries', () => {
    const stored = storePage(utf8('a page'));
    expect(stored.hash).toBe(pageHash(stored.bytes));
    expect(stored.hash).toBe(toHex(sha256(stored.bytes)).slice(0, PAGE_HASH_BYTES * 2));
  });

  it('refuse a page with any one bit changed', () => {
    fc.assert(
      fc.property(raw, fc.nat(), fc.nat(7), (bytes, at, bit) => {
        const stored = storePage(bytes);
        const changed = stored.bytes.slice();
        changed[at % changed.length]! ^= 1 << bit;
        expect(() => loadPage(changed, stored.hash)).toThrow('page does not match its hash');
      }),
      { numRuns: 150 },
    );
  });

  it('refuse a page that lost or gained a byte', () => {
    const stored = storePage(utf8('a page of some length, long enough to cut'));
    expect(() => loadPage(stored.bytes.subarray(0, stored.bytes.length - 1), stored.hash)).toThrow('page does not match its hash');
    expect(() => loadPage(Uint8Array.of(...stored.bytes, 0), stored.hash)).toThrow('page does not match its hash');
    expect(() => loadPage(new Uint8Array(), stored.hash)).toThrow('page does not match its hash');
  });

  it('refuse the right page under the wrong hash', () => {
    const one = storePage(utf8('page one'));
    const two = storePage(utf8('page two'));
    expect(() => loadPage(one.bytes, two.hash)).toThrow('page does not match its hash');
    expect(() => loadPage(one.bytes, '')).toThrow('page does not match its hash');
  });

  it('store a page of data that does not compress, up to the raw target', () => {
    const page = noise(PAGE_RAW_TARGET);
    const stored = storePage(page);
    expect(stored.bytes.length).toBeLessThanOrEqual(PAGE_MAX_BYTES);
    expect(loadPage(stored.bytes, stored.hash)).toEqual(page);
  });

  it('throw PageTooLarge, with the size, when the stored page is over the limit', () => {
    const page = noise(PAGE_MAX_BYTES + 1024);
    let thrown: unknown;
    try {
      storePage(page);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(PageTooLarge);
    expect((thrown as PageTooLarge).name).toBe('PageTooLarge');
    expect((thrown as PageTooLarge).stored).toBe(compress(page).length);
    expect((thrown as PageTooLarge).stored).toBeGreaterThan(PAGE_MAX_BYTES);
  });

  it('go by the stored size, so a large page that compresses well is fine', () => {
    const page = new Uint8Array(PAGE_MAX_BYTES * 4);
    const stored = storePage(page);
    expect(stored.bytes.length).toBeLessThan(PAGE_MAX_BYTES);
    expect(loadPage(stored.bytes, stored.hash)).toEqual(page);
  });

  it('refuse a raw page over the size a reader will inflate, before compressing it', () => {
    expect(storePage(new Uint8Array(PAGE_RAW_MAX)).bytes.length).toBeLessThan(PAGE_MAX_BYTES);
    expect(() => storePage(new Uint8Array(PAGE_RAW_MAX + 1))).toThrow(`raw page of ${PAGE_RAW_MAX + 1} bytes is over the limit`);
  });

  it('refuse stored bytes over the page limit, even with the right hash', () => {
    const big = noise(PAGE_MAX_BYTES + 1);
    expect(() => loadPage(big, pageHash(big))).toThrow('stored page is over the size limit');
  });

  it('refuse a small stored page that inflates past the raw limit', () => {
    // A writer cannot make one through storePage, but a reader takes bytes from anywhere.
    const bomb = compress(new Uint8Array(PAGE_RAW_MAX + 1));
    expect(bomb.length).toBeLessThan(PAGE_MAX_BYTES);
    expect(() => loadPage(bomb, pageHash(bomb))).toThrow('page inflates past the limit');
  });
});
