// Random inputs shared by the codec tests.

import fc from 'fast-check';
import { CID } from 'multiformats/cid';
import * as Digest from 'multiformats/hashes/digest';
import { CODEC_DAG_PB, CODEC_RAW, MH_BLAKE2B_256, MH_SHA2_256, PACK_MAX_BYTES, PAGE_HASH_BYTES, PAGE_MAX_BYTES, toHex } from '../src/index.ts';
import type { Ref } from '../src/index.ts';

/** Any text that can be stored: every code point, but no half of a surrogate pair, which UTF-8 cannot carry. */
export const text = fc.string({ unit: 'binary', maxLength: 12 });

export const bytesOf = (length: number): fc.Arbitrary<Uint8Array> => fc.uint8Array({ minLength: length, maxLength: length });

/** A pack digest, as hex. */
export const digest = bytesOf(32).map(toHex);

const pageHashHex = bytesOf(PAGE_HASH_BYTES).map(toHex);

/** The kind of stand-in name the builder gives a pack that has no digest yet. */
export const OPEN = 'open:7';

/** A ref into some finished pack, or into the pack the page holding the ref is about to join. */
export const ref: fc.Arbitrary<Ref> = fc.tuple(fc.oneof(digest, fc.constant(OPEN)), fc.nat(PACK_MAX_BYTES), fc.nat(PAGE_MAX_BYTES), pageHashHex);

/** What a reader gets back for a ref: "this pack" has become the digest of the pack the page was read from. */
export function asRead(written: Ref, self: string): Ref {
  return [written[0] === OPEN ? self : written[0], written[1], written[2], written[3]];
}

/** A version 1 CID over a hash that is given, not computed: the tests never need the content behind it. */
export function makeCid(codec: number, hashKind: number, hash: Uint8Array): CID {
  return CID.createV1(codec, Digest.create(hashKind, hash));
}

export const cidV0 = bytesOf(32).map((hash) => CID.createV0(Digest.create(MH_SHA2_256, hash)));

export const cidV1 = fc
  .tuple(fc.constantFrom(CODEC_RAW, CODEC_DAG_PB), fc.constantFrom(MH_SHA2_256, MH_BLAKE2B_256), bytesOf(32))
  .map(([codec, hashKind, hash]) => makeCid(codec, hashKind, hash));

/** Bytes that do not compress, the same on every run. */
export function noise(length: number, seed = 1): Uint8Array {
  const out = new Uint8Array(length);
  let a = seed >>> 0;
  for (let i = 0; i < length; i++) {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    out[i] = (t ^ (t >>> 14)) & 0xff;
  }
  return out;
}

export const sign = (n: number): number => (n < 0 ? -1 : n > 0 ? 1 : 0);
