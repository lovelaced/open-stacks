// Stored pages and the root manifest.

import { fromUtf8, toHex, utf8 } from './bytes.ts';
import { compress, decompress } from './compress.ts';
import { pageHash, sha256 } from './hash.ts';
import { ENCODER_ID, FORMAT_VERSION, PAGE_MAX_BYTES, PAGE_RAW_MAX, ROOT_MAX_BYTES } from './types.ts';
import type { RootManifest, SegmentHeader } from './types.ts';

export interface StoredPage {
  bytes: Uint8Array;
  hash: string;
}

/** Compress a raw page for storage. Throws when the result is over the page limit. */
export function storePage(raw: Uint8Array): StoredPage {
  if (raw.length > PAGE_RAW_MAX) throw new Error(`raw page of ${raw.length} bytes is over the limit`);
  const bytes = compress(raw);
  if (bytes.length > PAGE_MAX_BYTES) throw new PageTooLarge(bytes.length);
  return { bytes, hash: pageHash(bytes) };
}

export class PageTooLarge extends Error {
  readonly stored: number;
  constructor(stored: number) {
    super(`stored page of ${stored} bytes is over ${PAGE_MAX_BYTES}`);
    this.name = 'PageTooLarge';
    this.stored = stored;
  }
}

/** Check stored bytes against the hash in their ref, then inflate. Throws on any mismatch. */
export function loadPage(stored: Uint8Array, hash: string): Uint8Array {
  if (stored.length > PAGE_MAX_BYTES) throw new Error('stored page is over the size limit');
  if (pageHash(stored) !== hash) throw new Error('page does not match its hash');
  const raw = decompress(stored);
  if (raw.length > PAGE_RAW_MAX) throw new Error('page inflates past the limit');
  return raw;
}

/** A segment's identity: a hash of everything in its header except the id itself. */
export function segmentId(header: Omit<SegmentHeader, 'id'>): string {
  return toHex(sha256(utf8(JSON.stringify({ ...header, id: undefined }))).subarray(0, 16));
}

export function encodeRoot(root: RootManifest): Uint8Array {
  const bytes = utf8(JSON.stringify(root));
  if (bytes.length > ROOT_MAX_BYTES) throw new Error(`root manifest of ${bytes.length} bytes is over ${ROOT_MAX_BYTES}`);
  return bytes;
}

/**
 * The same root, numbered as the one that replaces `previous`. Keys are written
 * in the order every root uses, so the result does not depend on how `root` was
 * put together.
 */
export function rootAfter(root: RootManifest, previous: { cid: string; sequence: number }): RootManifest {
  return {
    type: root.type,
    format: root.format,
    encoder: root.encoder,
    sequence: previous.sequence + 1,
    builtAt: root.builtAt,
    previous: previous.cid,
    docCount: root.docCount,
    collections: root.collections,
    segments: root.segments,
    overlay: root.overlay,
  };
}

/** True when two roots describe the same index, whatever their place in the line of published roots. */
export function sameIndex(a: RootManifest, b: RootManifest): boolean {
  const bare = (root: RootManifest): string => JSON.stringify(rootAfter(root, { cid: '', sequence: 0 }));
  return bare(a) === bare(b);
}

export function decodeRoot(bytes: Uint8Array): RootManifest {
  if (bytes.length > ROOT_MAX_BYTES) throw new Error('root manifest is over the size limit');
  const root = JSON.parse(fromUtf8(bytes)) as RootManifest;
  if (root === null || typeof root !== 'object' || root.type !== 'open-stacks-root') throw new Error('not an index root');
  if (root.format !== FORMAT_VERSION) throw new Error(`index format ${String(root.format)} is not supported by this reader`);
  if (!Array.isArray(root.segments) || !Array.isArray(root.collections)) throw new Error('index root is missing parts');
  return root;
}

export function emptyRoot(builtAt: string): RootManifest {
  return {
    type: 'open-stacks-root',
    format: FORMAT_VERSION,
    encoder: ENCODER_ID,
    sequence: 0,
    builtAt,
    docCount: 0,
    collections: [],
    segments: [],
    overlay: null,
  };
}
