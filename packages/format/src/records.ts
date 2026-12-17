// Record pages: a run of consecutive docs, stored column by column.

import { ByteReader, ByteWriter } from './bytes.ts';
import { cidBytes, cidFromBytes } from './cid.ts';
import { KINDS } from './types.ts';
import type { IndexRecord, Kind, SourceRecord } from './types.ts';

/** Normalize an ingest record into the stored form. Throws on anything the index cannot hold. */
export function toIndexRecord(source: SourceRecord): IndexRecord {
  if (!source.collection || !source.id) throw new Error('record needs a collection and an id');
  if (!KINDS.includes(source.kind)) throw new Error(`unknown kind "${String(source.kind)}" in ${source.collection}/${source.id}`);
  const cid = source.address.cid ? cidFromBytes(cidBytes(source.address.cid)).toString() : '';
  const path = source.address.path ?? '';
  if (cid === '' && path === '') throw new Error(`record ${source.collection}/${source.id} has no address`);
  const year = source.year ?? 0;
  if (!Number.isSafeInteger(year) || year < 0) {
    throw new Error(`year must be a whole number above zero, or left out (${source.collection}/${source.id} has ${String(source.year)})`);
  }
  const size = source.size ?? -1;
  if (!Number.isSafeInteger(size) || size < -1) {
    throw new Error(`size must be a whole number of bytes, or left out (${source.collection}/${source.id} has ${String(source.size)})`);
  }
  return {
    collection: source.collection,
    id: source.id,
    title: source.title,
    creators: source.creators ?? [],
    language: source.language ?? '',
    year,
    kind: source.kind,
    mediaType: source.mediaType ?? '',
    size,
    cid,
    path,
    subjects: source.subjects ?? [],
    extra: Object.entries(source.extra ?? {}),
  };
}

class Table {
  readonly values: string[] = [];
  private readonly index = new Map<string, number>();

  add(value: string): number {
    let i = this.index.get(value);
    if (i === undefined) {
      i = this.values.length;
      this.values.push(value);
      this.index.set(value, i);
    }
    return i;
  }

  write(w: ByteWriter): void {
    w.varint(this.values.length);
    for (const v of this.values) w.string(v);
  }

  static read(r: ByteReader): string[] {
    const n = r.varint();
    const out: string[] = [];
    for (let i = 0; i < n; i++) out.push(r.string());
    return out;
  }
}

function writeList(w: ByteWriter, list: string[]): void {
  w.varint(list.length);
  for (const item of list) w.string(item);
}

function readList(r: ByteReader): string[] {
  const n = r.varint();
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(r.string());
  return out;
}

export function encodeRecordPage(records: IndexRecord[]): Uint8Array {
  const collections = new Table();
  const languages = new Table();
  const mediaTypes = new Table();
  const coll = records.map((r) => collections.add(r.collection));
  const lang = records.map((r) => languages.add(r.language));
  const media = records.map((r) => mediaTypes.add(r.mediaType));

  const w = new ByteWriter(4096);
  w.varint(records.length);
  collections.write(w);
  languages.write(w);
  mediaTypes.write(w);
  for (const v of coll) w.varint(v);
  for (const r of records) w.string(r.id);
  for (const r of records) w.string(r.title);
  for (const r of records) writeList(w, r.creators);
  for (const v of lang) w.varint(v);
  for (const r of records) w.varint(r.year);
  for (const r of records) w.u8(KINDS.indexOf(r.kind));
  for (const v of media) w.varint(v);
  for (const r of records) w.varint(r.size + 1);
  for (const r of records) w.lp(r.cid === '' ? new Uint8Array() : cidBytes(r.cid));
  for (const r of records) w.string(r.path);
  for (const r of records) writeList(w, r.subjects);
  for (const r of records) {
    w.varint(r.extra.length);
    for (const [k, v] of r.extra) w.string(k).string(v);
  }
  return w.finish();
}

export function decodeRecordPage(raw: Uint8Array): IndexRecord[] {
  const r = new ByteReader(raw);
  const n = r.varint();
  const collections = Table.read(r);
  const languages = Table.read(r);
  const mediaTypes = Table.read(r);
  const pick = (table: string[], i: number): string => {
    const v = table[i];
    if (v === undefined) throw new Error('record page table index out of range');
    return v;
  };
  const out: IndexRecord[] = Array.from({ length: n }, () => ({
    collection: '',
    id: '',
    title: '',
    creators: [],
    language: '',
    year: 0,
    kind: 'other' as Kind,
    mediaType: '',
    size: -1,
    cid: '',
    path: '',
    subjects: [],
    extra: [],
  }));
  for (const rec of out) rec.collection = pick(collections, r.varint());
  for (const rec of out) rec.id = r.string();
  for (const rec of out) rec.title = r.string();
  for (const rec of out) rec.creators = readList(r);
  for (const rec of out) rec.language = pick(languages, r.varint());
  for (const rec of out) rec.year = r.varint();
  for (const rec of out) {
    const kind = KINDS[r.u8()];
    if (kind === undefined) throw new Error('unknown kind in record page');
    rec.kind = kind;
  }
  for (const rec of out) rec.mediaType = pick(mediaTypes, r.varint());
  for (const rec of out) rec.size = r.varint() - 1;
  for (const rec of out) {
    const bytes = r.lp();
    rec.cid = bytes.length === 0 ? '' : cidFromBytes(bytes).toString();
  }
  for (const rec of out) rec.path = r.string();
  for (const rec of out) rec.subjects = readList(r);
  for (const rec of out) {
    const count = r.varint();
    for (let i = 0; i < count; i++) rec.extra.push([r.string(), r.string()]);
  }
  return out;
}

/** Rough raw size of a record, used by the builder to decide when a page is full. */
export function recordSize(rec: IndexRecord): number {
  let size = 60 + rec.id.length + rec.title.length + rec.path.length;
  for (const c of rec.creators) size += c.length + 1;
  for (const s of rec.subjects) size += s.length + 1;
  for (const [k, v] of rec.extra) size += k.length + v.length + 2;
  return size;
}
