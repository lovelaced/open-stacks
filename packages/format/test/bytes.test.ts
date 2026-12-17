import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ByteReader, ByteWriter, bytesEqual, concatBytes, fromHex, fromUtf8, toHex, utf8 } from '../src/index.ts';
import { text } from './helpers.ts';

describe('varints', () => {
  it('give back any whole number up to the largest safe one', () => {
    fc.assert(
      fc.property(fc.array(fc.maxSafeNat(), { maxLength: 20 }), (values) => {
        // Starting from one byte makes the writer grow its buffer along the way.
        const w = new ByteWriter(1);
        for (const v of values) w.varint(v);
        const r = new ByteReader(w.finish());
        expect(values.map(() => r.varint())).toEqual(values);
        expect(r.done).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  it('take one byte below 128 and eight for the largest safe number', () => {
    const size = (value: number): number => new ByteWriter().varint(value).finish().length;
    expect(size(0)).toBe(1);
    expect(size(127)).toBe(1);
    expect(size(128)).toBe(2);
    expect(size(2 ** 32)).toBe(5);
    expect(size(Number.MAX_SAFE_INTEGER)).toBe(8);
    expect(new ByteReader(new ByteWriter().varint(Number.MAX_SAFE_INTEGER).finish()).varint()).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('refuse numbers that would not come back the same', () => {
    for (const bad of [-1, 0.5, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new ByteWriter().varint(bad)).toThrow(RangeError);
    }
  });

  it('refuse to read past the end, or a number that never ends', () => {
    expect(() => new ByteReader(new Uint8Array()).varint()).toThrow('read past end');
    expect(() => new ByteReader(Uint8Array.of(0x80)).varint()).toThrow('read past end');
    expect(() => new ByteReader(new Uint8Array(12).fill(0xff)).varint()).toThrow('varint too long');
  });
});

describe('strings and byte runs', () => {
  it('come back in the order they were written', () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(text, fc.uint8Array({ maxLength: 40 }), fc.nat(255)), { maxLength: 8 }), (items) => {
        const w = new ByteWriter(2);
        for (const [s, b, n] of items) w.string(s).lp(b).u8(n);
        const r = new ByteReader(w.finish());
        for (const [s, b, n] of items) {
          expect(r.string()).toBe(s);
          expect(r.lp()).toEqual(b);
          expect(r.u8()).toBe(n);
        }
        expect(r.done).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  it('can be skipped without being decoded', () => {
    const r = new ByteReader(new ByteWriter().string('first').string('second').finish());
    r.skipLp();
    expect(r.string()).toBe('second');
  });

  it('refuse text that is not valid UTF-8, and a length that runs off the end', () => {
    expect(() => fromUtf8(Uint8Array.of(0xc3))).toThrow();
    expect(() => new ByteReader(Uint8Array.of(5, 1, 2)).lp()).toThrow('read past end');
    expect(() => new ByteReader(Uint8Array.of(5, 1, 2)).skipLp()).toThrow('read past end');
  });

  it('store text as UTF-8', () => {
    fc.assert(
      fc.property(text, (s) => {
        expect(fromUtf8(utf8(s))).toBe(s);
      }),
      { numRuns: 100 },
    );
  });
});

describe('hex', () => {
  it('gives back the bytes it was made from', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 64 }), (bytes) => {
        const hex = toHex(bytes);
        expect(hex).toMatch(/^[0-9a-f]*$/);
        expect(hex.length).toBe(bytes.length * 2);
        expect(fromHex(hex)).toEqual(bytes);
        expect(fromHex(`0x${hex.toUpperCase()}`)).toEqual(bytes);
      }),
      { numRuns: 100 },
    );
  });

  it('refuses half a byte and anything that is not a hex digit', () => {
    expect(() => fromHex('abc')).toThrow('bad hex');
    expect(() => fromHex('zz')).toThrow('bad hex');
    expect(() => fromHex('12 4')).toThrow('bad hex');
  });
});

describe('byte helpers', () => {
  it('join parts end to end and compare by content', () => {
    fc.assert(
      fc.property(fc.array(fc.uint8Array({ maxLength: 20 }), { maxLength: 6 }), (parts) => {
        const joined = concatBytes(parts);
        expect(Array.from(joined)).toEqual(parts.flatMap((p) => Array.from(p)));
        expect(bytesEqual(joined, joined.slice())).toBe(true);
        expect(bytesEqual(joined, Uint8Array.of(...joined, 0))).toBe(false);
        if (joined.length > 0) {
          const changed = joined.slice();
          changed[0]! ^= 1;
          expect(bytesEqual(joined, changed)).toBe(false);
        }
      }),
      { numRuns: 50 },
    );
  });
});
