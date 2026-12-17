/**
 * Name lookup in a HAMT-sharded UnixFS directory.
 *
 * Each level of the tree uses the next few bits of a hash of the entry name
 * to pick a slot. The slot number, in upper-case hex, prefixes the link name.
 * A link whose name is only the prefix points at a deeper shard. A link whose
 * name is the prefix plus the entry name is the entry.
 *
 * The hash is the first 64 bits of murmur3 x64 128 over the UTF-8 name, read
 * most significant bit first. That is what both Kubo and the JS importer
 * write.
 */
import { FetchError } from './errors.ts';

/** Multihash code UnixFS records for the HAMT hash function. */
export const HAMT_HASH_MURMUR3 = 0x22;

const MASK = (1n << 64n) - 1n;
const C1 = 0x87c37b91114253d5n;
const C2 = 0x4cf5ad432745937fn;

function rotl(x: bigint, r: bigint): bigint {
  return ((x << r) | (x >> (64n - r))) & MASK;
}

function fmix(k: bigint): bigint {
  k ^= k >> 33n;
  k = (k * 0xff51afd7ed558ccdn) & MASK;
  k ^= k >> 33n;
  k = (k * 0xc4ceb9fe1a85ec53n) & MASK;
  k ^= k >> 33n;
  return k;
}

/** murmur3 x64 128 with seed 0, as its two 64-bit halves. */
export function murmur3x64128(data: Uint8Array): [bigint, bigint] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const length = data.length;
  const blocks = length >> 4;
  let h1 = 0n;
  let h2 = 0n;

  for (let i = 0; i < blocks; i++) {
    let k1 = view.getBigUint64(i * 16, true);
    let k2 = view.getBigUint64(i * 16 + 8, true);
    k1 = (k1 * C1) & MASK;
    k1 = rotl(k1, 31n);
    k1 = (k1 * C2) & MASK;
    h1 ^= k1;
    h1 = rotl(h1, 27n);
    h1 = (h1 + h2) & MASK;
    h1 = (h1 * 5n + 0x52dce729n) & MASK;
    k2 = (k2 * C2) & MASK;
    k2 = rotl(k2, 33n);
    k2 = (k2 * C1) & MASK;
    h2 ^= k2;
    h2 = rotl(h2, 31n);
    h2 = (h2 + h1) & MASK;
    h2 = (h2 * 5n + 0x38495ab5n) & MASK;
  }

  const tail = blocks * 16;
  let k1 = 0n;
  let k2 = 0n;
  for (let i = length - 1; i >= tail; i--) {
    const at = i - tail;
    const byte = BigInt(data[i]!);
    if (at >= 8) k2 ^= byte << BigInt((at - 8) * 8);
    else k1 ^= byte << BigInt(at * 8);
  }
  if (length - tail > 8) {
    k2 = (k2 * C2) & MASK;
    k2 = rotl(k2, 33n);
    k2 = (k2 * C1) & MASK;
    h2 ^= k2;
  }
  if (length > tail) {
    k1 = (k1 * C1) & MASK;
    k1 = rotl(k1, 31n);
    k1 = (k1 * C2) & MASK;
    h1 ^= k1;
  }

  h1 ^= BigInt(length);
  h2 ^= BigInt(length);
  h1 = (h1 + h2) & MASK;
  h2 = (h2 + h1) & MASK;
  h1 = fmix(h1);
  h2 = fmix(h2);
  h1 = (h1 + h2) & MASK;
  h2 = (h2 + h1) & MASK;
  return [h1, h2];
}

const encoder = new TextEncoder();

export interface HamtKey {
  /** Link-name prefix for the slot this name falls in at the given depth. */
  prefixAt(depth: number): string;
  /** Length of every prefix in this directory. */
  prefixLength: number;
}

export function hamtKey(name: string, fanout: number | undefined, hashType: number | undefined): HamtKey {
  if (hashType !== HAMT_HASH_MURMUR3) {
    throw new FetchError('unsupported', {
      message: 'This folder is indexed with a hash this reader does not support.',
    });
  }
  const bits = fanout === undefined ? NaN : Math.log2(fanout);
  if (!Number.isInteger(bits) || bits < 1 || bits > 16) {
    throw new FetchError('unsupported', {
      message: 'This folder is split in a way this reader does not support.',
    });
  }
  const prefixLength = prefixLengthFor(fanout!);
  const hash = murmur3x64128(encoder.encode(name))[0];
  const mask = BigInt(fanout! - 1);
  return {
    prefixLength,
    prefixAt(depth: number): string {
      const used = (depth + 1) * bits;
      if (used > 64) {
        throw new FetchError('unsupported', {
          message: 'This folder is nested deeper than this reader can follow.',
        });
      }
      const slot = Number((hash >> BigInt(64 - used)) & mask);
      return slot.toString(16).toUpperCase().padStart(prefixLength, '0');
    },
  };
}

export function prefixLengthFor(fanout: number): number {
  return (fanout - 1).toString(16).length;
}
