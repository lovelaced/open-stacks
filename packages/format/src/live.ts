// Overlay pages: liveness (which files could be fetched at the last check) and
// the list of withdrawn docs.

import { ByteReader, ByteWriter } from './bytes.ts';
import type { LiveStatus } from './types.ts';

export interface LivePage {
  /** One status per doc. */
  status: Uint8Array;
  /** Index into the overlay's provider sets, per doc. */
  providerSet: Uint16Array;
  /** Days between the last time the file was seen and the overlay's date. 255 means never or unknown. */
  lastSeenDays: Uint8Array;
}

export function emptyLivePage(count: number): LivePage {
  return { status: new Uint8Array(count), providerSet: new Uint16Array(count), lastSeenDays: new Uint8Array(count).fill(255) };
}

export function encodeLivePage(page: LivePage): Uint8Array {
  const n = page.status.length;
  const w = new ByteWriter(16 + n * 2);
  w.varint(n);
  for (let i = 0; i < n; i += 4) {
    w.u8(
      (page.status[i]! & 3) |
        (((page.status[i + 1] ?? 0) & 3) << 2) |
        (((page.status[i + 2] ?? 0) & 3) << 4) |
        (((page.status[i + 3] ?? 0) & 3) << 6),
    );
  }
  for (let i = 0; i < n; i++) w.varint(page.providerSet[i]!);
  w.bytes(page.lastSeenDays);
  return w.finish();
}

export function decodeLivePage(raw: Uint8Array): LivePage {
  const r = new ByteReader(raw);
  const n = r.varint();
  const page = emptyLivePage(n);
  for (let i = 0; i < n; i += 4) {
    const b = r.u8();
    for (let k = 0; k < 4 && i + k < n; k++) page.status[i + k] = (b >> (k * 2)) & 3;
  }
  for (let i = 0; i < n; i++) page.providerSet[i] = r.varint();
  page.lastSeenDays.set(r.bytes(n));
  return page;
}

export function liveStatus(page: LivePage, index: number): LiveStatus {
  return (page.status[index] ?? 0) as LiveStatus;
}

/** Ascending doc numbers. */
export function encodeDocList(docs: ArrayLike<number>): Uint8Array {
  const w = new ByteWriter(8 + docs.length * 2);
  w.varint(docs.length);
  let previous = 0;
  for (let i = 0; i < docs.length; i++) {
    if (i > 0 && docs[i]! <= previous) throw new Error('doc list must ascend');
    w.varint(docs[i]! - previous);
    previous = docs[i]!;
  }
  return w.finish();
}

export function decodeDocList(raw: Uint8Array): Uint32Array {
  const r = new ByteReader(raw);
  const n = r.varint();
  const out = new Uint32Array(n);
  let doc = 0;
  for (let i = 0; i < n; i++) {
    doc += r.varint();
    out[i] = doc;
  }
  return out;
}
