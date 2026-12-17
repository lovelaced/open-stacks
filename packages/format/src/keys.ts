// Key shards: the lookup from a 40-bit key (part of a CID's hash, or a hash of
// collection and id) to the docs that have it. Keys are spread evenly, so the
// shard for a key is simply its top bits.

import { ByteReader, ByteWriter } from './bytes.ts';
import { KEY_BITS, KEY_SHARD_TARGET } from './types.ts';

/** How many leading bits pick the shard, for a segment with this many keys. */
export function shardBits(keyCount: number): number {
  let bits = 0;
  while (keyCount / 2 ** bits > KEY_SHARD_TARGET && bits < 32) bits++;
  return bits;
}

export function shardOf(key: number, bits: number): number {
  return Math.floor(key / 2 ** (KEY_BITS - bits));
}

/** `keys` ascending (ties allowed), with the doc for each. */
export function encodeKeyShard(keys: ArrayLike<number>, docs: ArrayLike<number>, bits: number): Uint8Array {
  const span = 2 ** (KEY_BITS - bits);
  const w = new ByteWriter(8 + keys.length * 8);
  w.varint(keys.length);
  let previous = 0;
  for (let i = 0; i < keys.length; i++) {
    const low = keys[i]! % span;
    if (low < previous) throw new Error('shard keys must ascend');
    w.varint(low - previous);
    previous = low;
  }
  for (let i = 0; i < docs.length; i++) w.varint(docs[i]!);
  return w.finish();
}

/** Docs stored under `key` in a decoded shard. Usually zero or one. */
export function lookupKeyShard(raw: Uint8Array, key: number, bits: number): number[] {
  const span = 2 ** (KEY_BITS - bits);
  const want = key % span;
  const r = new ByteReader(raw);
  const count = r.varint();
  const hits: number[] = [];
  let low = 0;
  for (let i = 0; i < count; i++) {
    low += r.varint();
    if (low === want) hits.push(i);
    else if (low > want) {
      // Skip the rest of the key column.
      for (let k = i + 1; k < count; k++) r.varint();
      break;
    }
  }
  if (hits.length === 0) return [];
  const out: number[] = [];
  let next = 0;
  for (let i = 0; i < count && next < hits.length; i++) {
    const doc = r.varint();
    if (i === hits[next]) {
      out.push(doc);
      next++;
    }
  }
  return out;
}
