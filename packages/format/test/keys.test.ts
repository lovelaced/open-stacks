import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { KEY_BITS, KEY_SHARD_TARGET, encodeKeyShard, lookupKeyShard, shardBits, shardOf } from '../src/index.ts';

const anyKey = fc.integer({ min: 0, max: 2 ** KEY_BITS - 1 });
const anyBits = fc.integer({ min: 0, max: 32 });

/** One shard's keys in ascending order, some of them shared by several docs, with a doc for each. */
const shard = anyBits.chain((bits) => {
  const span = 2 ** (KEY_BITS - bits);
  return fc.record({
    bits: fc.constant(bits),
    number: fc.integer({ min: 0, max: 2 ** bits - 1 }),
    // Drawn from a narrow range as well as the whole shard, so that keys repeat.
    lows: fc.array(fc.oneof(fc.integer({ min: 0, max: Math.min(span, 8) - 1 }), fc.integer({ min: 0, max: span - 1 })), { maxLength: 60 }),
    docs: fc.array(fc.nat(0xffffffff), { minLength: 60, maxLength: 60 }),
    probe: fc.integer({ min: 0, max: span - 1 }),
  });
});

describe('shards', () => {
  it('are few enough that each holds about the target number of keys', () => {
    expect(shardBits(0)).toBe(0);
    expect(shardBits(KEY_SHARD_TARGET)).toBe(0);
    expect(shardBits(KEY_SHARD_TARGET + 1)).toBe(1);
    expect(shardBits(KEY_SHARD_TARGET * 2 + 1)).toBe(2);
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 2 ** KEY_BITS }), (count) => {
        const bits = shardBits(count);
        expect(count / 2 ** bits).toBeLessThanOrEqual(KEY_SHARD_TARGET);
        // One bit fewer would have put more than the target in a shard.
        if (bits > 0) expect(count / 2 ** (bits - 1)).toBeGreaterThan(KEY_SHARD_TARGET);
      }),
      { numRuns: 200 },
    );
  });

  it('never use more than 32 bits, however many keys there are', () => {
    expect(shardBits(Number.MAX_SAFE_INTEGER)).toBe(32);
  });

  it('are picked by the top bits of a key', () => {
    fc.assert(
      fc.property(anyKey, anyKey, anyBits, (a, b, bits) => {
        const span = 2 ** (KEY_BITS - bits);
        expect(shardOf(a, bits)).toBeGreaterThanOrEqual(0);
        expect(shardOf(a, bits)).toBeLessThan(2 ** bits);
        expect(shardOf(a, bits) * span + (a % span)).toBe(a);
        // Keys in order land in shards in order, which is what lets the builder write shards one after another.
        if (a <= b) expect(shardOf(a, bits)).toBeLessThanOrEqual(shardOf(b, bits));
      }),
      { numRuns: 200 },
    );
    expect(shardOf(2 ** KEY_BITS - 1, 0)).toBe(0);
    expect(shardOf(2 ** KEY_BITS - 1, 8)).toBe(255);
  });
});

describe('key shards', () => {
  it('give back the docs stored under each key, and none for a key that is not there', () => {
    fc.assert(
      fc.property(shard, ({ bits, number, lows, docs, probe }) => {
        const span = 2 ** (KEY_BITS - bits);
        const keys = [...lows].sort((a, b) => a - b).map((low) => number * span + low);
        const held = docs.slice(0, keys.length);
        for (const key of keys) expect(shardOf(key, bits)).toBe(number);
        const raw = encodeKeyShard(keys, held, bits);
        for (const key of new Set([...keys, number * span + probe])) {
          expect(lookupKeyShard(raw, key, bits)).toEqual(held.filter((_, i) => keys[i] === key));
        }
      }),
      { numRuns: 150 },
    );
  });

  it('take typed arrays, the way the builder hands keys over', () => {
    const keys = Float64Array.of(3, 3, 2 ** 39 + 1);
    const docs = Uint32Array.of(8, 9, 4_000_000_000);
    const raw = encodeKeyShard(keys, docs, 0);
    expect(lookupKeyShard(raw, 3, 0)).toEqual([8, 9]);
    expect(lookupKeyShard(raw, 2 ** 39 + 1, 0)).toEqual([4_000_000_000]);
    expect(lookupKeyShard(raw, 4, 0)).toEqual([]);
  });

  it('answer for an empty shard', () => {
    expect(lookupKeyShard(encodeKeyShard([], [], 4), 12345, 4)).toEqual([]);
  });

  it('refuse keys that go backwards', () => {
    expect(() => encodeKeyShard([5, 4], [0, 1], 0)).toThrow('shard keys must ascend');
  });
});
