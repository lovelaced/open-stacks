// How pages name other pages, and the directory pages that make up a tree.

import { ByteReader, ByteWriter, concatBytes, fromHex, toHex } from './bytes.ts';
import { compareTerms } from './tokenize.ts';
import { FENCE_NONE, FENCE_NUMBER, FENCE_TERM, PAGE_HASH_BYTES } from './types.ts';
import type { FenceKind, Ref } from './types.ts';

const DIGEST_BYTES = 32;

/**
 * Writes a page that contains refs. Pack digests go into a small table at the
 * front of the page, and each ref points into the table. A ref to a page in the
 * same pack as the page being written is stored as "this pack", because a pack
 * cannot contain its own digest.
 */
export class RefEncoder {
  readonly body = new ByteWriter();
  private readonly packs: string[] = [];
  private readonly byDigest = new Map<string, number>();
  private readonly self: string;

  /** `self` is whatever the caller uses to name the pack this page will be stored in. */
  constructor(self: string) {
    this.self = self;
  }

  ref(ref: Ref): void {
    let index = 0;
    if (ref[0] !== this.self) {
      if (ref[0].length !== DIGEST_BYTES * 2) throw new Error(`ref to a pack that is not finished: ${ref[0]}`);
      let found = this.byDigest.get(ref[0]);
      if (found === undefined) {
        this.packs.push(ref[0]);
        found = this.packs.length;
        this.byDigest.set(ref[0], found);
      }
      index = found;
    }
    this.body.varint(index).varint(ref[1]).varint(ref[2]).bytes(fromHex(ref[3]));
  }

  finish(): Uint8Array {
    const head = new ByteWriter(8 + this.packs.length * DIGEST_BYTES);
    head.varint(this.packs.length);
    for (const digest of this.packs) head.bytes(fromHex(digest));
    return concatBytes([head.finish(), this.body.finish()]);
  }
}

export class RefDecoder {
  readonly reader: ByteReader;
  private readonly packs: string[];

  /** `self` is the digest of the pack the page was read from. */
  constructor(raw: Uint8Array, self: string) {
    this.reader = new ByteReader(raw);
    const count = this.reader.varint();
    this.packs = [self];
    for (let i = 0; i < count; i++) this.packs.push(toHex(this.reader.bytes(DIGEST_BYTES)));
  }

  ref(): Ref {
    const index = this.reader.varint();
    const pack = this.packs[index];
    if (pack === undefined) throw new Error('ref names a pack outside the page table');
    const offset = this.reader.varint();
    const length = this.reader.varint();
    return [pack, offset, length, toHex(this.reader.bytes(PAGE_HASH_BYTES))];
  }
}

export interface DirEntry {
  /** Smallest key under this entry: a term, a number, or nothing for trees addressed by position. */
  fence?: string | number;
  ref: Ref;
}

export interface DirPage {
  kind: FenceKind;
  terms: string[];
  numbers: number[];
  refs: Ref[];
}

export function encodeDirPage(kind: FenceKind, entries: DirEntry[], self: string): Uint8Array {
  const enc = new RefEncoder(self);
  enc.body.u8(kind).varint(entries.length);
  let previous = 0;
  for (const entry of entries) {
    if (kind === FENCE_TERM) {
      if (typeof entry.fence !== 'string') throw new Error('term fence expected');
      enc.body.string(entry.fence);
    } else if (kind === FENCE_NUMBER) {
      if (typeof entry.fence !== 'number' || entry.fence < previous) throw new Error('ascending number fence expected');
      enc.body.varint(entry.fence - previous);
      previous = entry.fence;
    }
    enc.ref(entry.ref);
  }
  return enc.finish();
}

export function decodeDirPage(raw: Uint8Array, self: string): DirPage {
  const dec = new RefDecoder(raw, self);
  const kind = dec.reader.u8() as FenceKind;
  if (kind !== FENCE_NONE && kind !== FENCE_TERM && kind !== FENCE_NUMBER) throw new Error('unknown directory kind');
  const count = dec.reader.varint();
  const page: DirPage = { kind, terms: [], numbers: [], refs: [] };
  let previous = 0;
  for (let i = 0; i < count; i++) {
    if (kind === FENCE_TERM) page.terms.push(dec.reader.string());
    else if (kind === FENCE_NUMBER) {
      previous += dec.reader.varint();
      page.numbers.push(previous);
    }
    page.refs.push(dec.ref());
  }
  return page;
}

/** Index of the last fence that is not greater than `key`, or 0 when every fence is greater. */
export function floorTerm(fences: readonly string[], key: string): number {
  let lo = 0;
  let hi = fences.length - 1;
  let found = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (compareTerms(fences[mid]!, key) <= 0) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/** Index of the last number that is not greater than `key`, or 0 when every number is greater. */
export function floorNumber(fences: ArrayLike<number>, key: number): number {
  let lo = 0;
  let hi = fences.length - 1;
  let found = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (fences[mid]! <= key) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/** Pages of raw pack digests, used for the list of every pack in a segment. */
export function encodeDigestPage(digests: string[]): Uint8Array {
  return concatBytes(digests.map((d) => fromHex(d)));
}

export function decodeDigestPage(raw: Uint8Array): string[] {
  if (raw.length % DIGEST_BYTES !== 0) throw new Error('digest page has a partial entry');
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += DIGEST_BYTES) out.push(toHex(raw.subarray(i, i + DIGEST_BYTES)));
  return out;
}
