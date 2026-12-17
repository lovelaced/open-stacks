import type { CID } from './cid.ts';
import { HASH_SHA2_256 } from './cid.ts';
import { FetchError } from './errors.ts';
import type { Hasher } from './types.ts';

export const sha256: Hasher = async (bytes) => {
  // A copy is only made when the bytes sit on a SharedArrayBuffer, which WebCrypto refuses.
  const input = bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : new Uint8Array(bytes);
  return new Uint8Array(await crypto.subtle.digest('SHA-256', input));
};

export function buildHashers(extra: Record<number, Hasher> | undefined): Map<number, Hasher> {
  const hashers = new Map<number, Hasher>([[HASH_SHA2_256, sha256]]);
  for (const [code, hasher] of Object.entries(extra ?? {})) hashers.set(Number(code), hasher);
  return hashers;
}

export function unsupportedHash(cid: CID): FetchError {
  return new FetchError('unsupported', {
    cid: cid.toString(),
    message: `This content is addressed with a hash this reader cannot check (multihash code 0x${cid.multihash.code.toString(16)}).`,
  });
}

/**
 * True when the bytes hash to the digest in the CID. A digest of a different
 * length than the hasher produces (a truncated hash) can never be satisfied
 * by any source, so that is reported as unsupported instead of as a mismatch.
 */
export async function matchesCid(cid: CID, bytes: Uint8Array, hasher: Hasher): Promise<boolean> {
  const want = cid.multihash.digest;
  const got = await hasher(bytes);
  if (got.length !== want.length) throw unsupportedHash(cid);
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= got[i]! ^ want[i]!;
  return diff === 0;
}
