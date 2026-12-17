// A posting list: the docs a term appears in, ascending, with one optional
// payload byte per doc. Stored column by column so DEFLATE can squeeze each
// column on its own.

import { ByteReader, ByteWriter } from './bytes.ts';

export interface Postings {
  docs: Uint32Array;
  /** One byte per doc (fields matched and title length), or null for filter terms. */
  payload: Uint8Array | null;
}

export function encodePostings(
  docs: ArrayLike<number>,
  payload: ArrayLike<number> | null,
  start = 0,
  end = docs.length,
): Uint8Array {
  const count = end - start;
  const w = new ByteWriter(8 + count * 3);
  w.u8(payload ? 1 : 0).varint(count);
  let previous = 0;
  for (let i = start; i < end; i++) {
    const doc = docs[i]!;
    if (i > start && doc <= previous) throw new Error('postings must ascend');
    w.varint(doc - previous);
    previous = doc;
  }
  if (payload) for (let i = start; i < end; i++) w.u8(payload[i]!);
  return w.finish();
}

export function decodePostings(raw: Uint8Array): Postings {
  const r = new ByteReader(raw);
  const hasPayload = (r.u8() & 1) === 1;
  const count = r.varint();
  const docs = new Uint32Array(count);
  let doc = 0;
  for (let i = 0; i < count; i++) {
    doc += r.varint();
    docs[i] = doc;
  }
  return { docs, payload: hasPayload ? r.bytes(count).slice() : null };
}

/** The first doc in an encoded block, without decoding the rest. */
export function firstDocOf(raw: Uint8Array): number {
  const r = new ByteReader(raw, 1);
  if (r.varint() === 0) throw new Error('empty posting block');
  return r.varint();
}
