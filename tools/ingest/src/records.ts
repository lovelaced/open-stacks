// Turning records into the bytes of an output file. Key order, line endings and
// the dropping of empty optional fields all live here, so both collections
// are written the same way and the same input always gives the same bytes.

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { SourceRecord } from './format.ts';

/** The keys of SourceRecord in the order the interface declares them. */
export const RECORD_KEYS = [
  'collection',
  'id',
  'title',
  'creators',
  'language',
  'year',
  'kind',
  'mediaType',
  'size',
  'address',
  'subjects',
  'extra',
  'rank',
] as const;

export const REQUIRED_KEYS = ['collection', 'id', 'title', 'creators', 'kind', 'address'] as const;
export const OPTIONAL_KEYS = ['language', 'year', 'mediaType', 'size', 'subjects', 'extra', 'rank'] as const;

// Fails to compile when SourceRecord gains or loses a field and the lists above were not updated.
type Listed = (typeof RECORD_KEYS)[number];
type Split = (typeof REQUIRED_KEYS)[number] | (typeof OPTIONAL_KEYS)[number];
const _keysMatch: [Exclude<keyof SourceRecord, Listed>, Exclude<Listed, keyof SourceRecord>, Exclude<Listed, Split>] extends [
  never,
  never,
  never,
]
  ? true
  : false = true;
void _keysMatch;

/** A copy with keys in interface order and without optional fields that are empty. */
export function canonical(record: SourceRecord): SourceRecord {
  const address: SourceRecord['address'] = {};
  if (record.address.cid !== undefined) address.cid = record.address.cid;
  if (record.address.path !== undefined) address.path = record.address.path;
  const subjects = record.subjects ?? [];
  const extra = record.extra ?? {};

  // Spread order is key order, and it follows RECORD_KEYS.
  return {
    collection: record.collection,
    id: record.id,
    title: record.title,
    creators: [...record.creators],
    ...(record.language !== undefined && record.language !== '' ? { language: record.language } : {}),
    ...(record.year !== undefined ? { year: record.year } : {}),
    kind: record.kind,
    ...(record.mediaType !== undefined && record.mediaType !== '' ? { mediaType: record.mediaType } : {}),
    ...(record.size !== undefined ? { size: record.size } : {}),
    address,
    ...(subjects.length > 0 ? { subjects: [...subjects] } : {}),
    ...(Object.keys(extra).length > 0 ? { extra: { ...extra } } : {}),
    ...(record.rank !== undefined ? { rank: record.rank } : {}),
  };
}

/** One JSON object per line, LF after every line including the last. */
export function serialize(records: SourceRecord[]): string {
  return records.map((record) => JSON.stringify(canonical(record)) + '\n').join('');
}

export function writeRecords(path: string, records: SourceRecord[]): number {
  const text = serialize(records);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
  return Buffer.byteLength(text, 'utf8');
}

export function appendRunLog(path: string, entry: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(entry) + '\n', 'utf8');
}

/** Plain code-unit order: the same on every machine, unlike locale-aware comparison. */
export function byString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Order of decimal ids of any length. */
export function byNumber(a: string, b: string): number {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}
