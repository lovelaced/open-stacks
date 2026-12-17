import { CID } from 'multiformats/cid';
import * as Digest from 'multiformats/hashes/digest';
import { blake2b } from '@noble/hashes/blake2';
import { fromHex, toHex } from './bytes.ts';
import { digestKey } from './hash.ts';

export const MH_SHA2_256 = 0x12;
export const MH_BLAKE2B_256 = 0xb220;
export const CODEC_RAW = 0x55;
export const CODEC_DAG_PB = 0x70;

export type { CID };

export function parseCid(text: string): CID {
  return CID.parse(text.trim());
}

/** Bulletin only answers CIDv1. The hash is unchanged, so this is a re-encoding. */
export function toV1(cid: CID): CID {
  return cid.version === 1 ? cid : cid.toV1();
}

/** Binary CIDv1 for a CID in any text form. */
export function cidBytes(text: string): Uint8Array {
  return toV1(parseCid(text)).bytes;
}

export function cidFromBytes(bytes: Uint8Array): CID {
  return CID.decode(bytes);
}

export function blake2b256(bytes: Uint8Array): Uint8Array {
  return blake2b(bytes, { dkLen: 32 });
}

/** Hex digest that names a pack: blake2b-256 of its bytes, Bulletin's default hash. */
export function packDigest(bytes: Uint8Array): string {
  return toHex(blake2b256(bytes));
}

/** The CID Bulletin serves a pack under (CIDv1, raw, blake2b-256). */
export function packCid(digestHex: string): string {
  return CID.createV1(CODEC_RAW, Digest.create(MH_BLAKE2B_256, fromHex(digestHex))).toString();
}

/** The digest inside a pack CID. Throws for anything that is not blake2b-256. */
export function packDigestOf(cidText: string): string {
  const cid = parseCid(cidText);
  if (cid.multihash.code !== MH_BLAKE2B_256 || cid.multihash.digest.length !== 32) {
    throw new Error(`not a blake2b-256 CID: ${cidText}`);
  }
  return toHex(cid.multihash.digest);
}

/**
 * Lookup key for "which record has this CID": 40 bits of the content hash.
 * CIDv0 and CIDv1 forms of the same content share a key on purpose. Collisions
 * are settled by comparing full hashes after the record is loaded.
 */
export function cidKey(cid: CID): number {
  return digestKey(cid.multihash.digest);
}

/** True when two CIDs name the same content hash, whatever their version or codec. */
export function sameContent(a: CID, b: CID): boolean {
  const x = a.multihash.bytes;
  const y = b.multihash.bytes;
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}
