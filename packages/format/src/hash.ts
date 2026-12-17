import { sha256 } from '@noble/hashes/sha2';
import { toHex, utf8 } from './bytes.ts';
import { PAGE_HASH_BYTES } from './types.ts';

export { sha256 };

/** The check value stored next to every page reference. */
export function pageHash(stored: Uint8Array): string {
  return toHex(sha256(stored).subarray(0, PAGE_HASH_BYTES));
}

function first40(digest: Uint8Array): number {
  return digest[0]! * 2 ** 32 + digest[1]! * 2 ** 24 + digest[2]! * 2 ** 16 + digest[3]! * 2 ** 8 + digest[4]!;
}

/** Lookup key for a record's collection and id: 40 bits of a SHA-256. */
export function idKey(collection: string, id: string): number {
  return first40(sha256(utf8(`${collection}\u0000${id}`)));
}

/** Lookup key for a content hash: its first 40 bits. */
export function digestKey(digest: Uint8Array): number {
  if (digest.length < 5) throw new Error('digest too short for a lookup key');
  return first40(digest);
}
