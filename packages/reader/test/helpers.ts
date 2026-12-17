// Small random catalogs and a plain scan to compare the reader against.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CID } from 'multiformats/cid';
import * as Digest from 'multiformats/hashes/digest';
import { MemorySink, SegmentBuilder, orderRecords } from '@open-stacks/builder';
import type { SegmentOptions } from '@open-stacks/builder';
import { FIELD_TITLE, KINDS, analyze, emptyRoot, filterTerm } from '@open-stacks/format';
import type { IndexRecord, RootManifest, SegmentHeader, SourceRecord } from '@open-stacks/format';
import { MemorySource, StacksIndex } from '../src/index.ts';
import type { ParsedQuery } from '../src/index.ts';

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const COMMON = ['luna', 'mar', 'sol', 'rio', 'casa', 'viaje', 'historia', 'apolo', 'tierra', 'noche', 'día', 'libro'];
const COLLECTIONS = ['alpha', 'beta', 'gamma'];
const LANGUAGES = ['es', 'en', ''];

function word(rand: () => number): string {
  // Mostly a few common words, sometimes something rare.
  if (rand() < 0.8) return COMMON[Math.floor(rand() * rand() * COMMON.length)]!;
  return `w${Math.floor(rand() * 5000).toString(36)}`;
}

function phrase(rand: () => number, min: number, max: number): string {
  const n = min + Math.floor(rand() * (max - min + 1));
  return Array.from({ length: n }, () => word(rand)).join(' ');
}

function randomCid(rand: () => number, v0: boolean): string {
  const digest = Uint8Array.from({ length: 32 }, () => Math.floor(rand() * 256));
  const mh = Digest.create(0x12, digest);
  return v0 ? CID.createV0(mh).toString() : CID.createV1(rand() < 0.5 ? 0x70 : 0x55, mh).toString();
}

export function randomCorpus(seed: number, count: number): SourceRecord[] {
  const rand = rng(seed);
  const out: SourceRecord[] = [];
  for (let i = 0; i < count; i++) {
    const collection = COLLECTIONS[Math.floor(rand() * COLLECTIONS.length)]!;
    const record: SourceRecord = {
      collection,
      id: `n${i}`,
      title: phrase(rand, 1, 6),
      creators: Array.from({ length: Math.floor(rand() * 3) }, () => phrase(rand, 2, 2)),
      kind: KINDS[1 + Math.floor(rand() * 3)]!,
      address: rand() < 0.85 ? { cid: randomCid(rand, rand() < 0.3) } : { path: `wiki/${i}.html` },
    };
    const language = LANGUAGES[Math.floor(rand() * LANGUAGES.length)]!;
    if (language !== '') record.language = language;
    if (rand() < 0.5) record.year = 1500 + Math.floor(rand() * 500);
    if (rand() < 0.7) record.size = Math.floor(rand() * 1e7);
    if (rand() < 0.5) record.subjects = [phrase(rand, 1, 2)];
    if (rand() < 0.3) record.extra = { note: phrase(rand, 2, 5) };
    if (rand() < 0.2) record.rank = Math.floor(rand() * 5);
    out.push(record);
  }
  return out;
}

export const TINY: Partial<SegmentOptions> = {
  fanout: 4,
  wideFanout: 3,
  packTarget: 4096,
  leafTarget: 500,
  chunkPostings: 16,
  inlineBytes: 24,
  inlineChunks: 3,
  recordsPerPage: 8,
  runPostings: 700,
};

export interface Built {
  records: IndexRecord[];
  header: SegmentHeader;
  packs: Map<string, Uint8Array>;
  root: RootManifest;
  index: StacksIndex;
}

export function build(sources: SourceRecord[], options: Partial<SegmentOptions> = {}): Built {
  const records = orderRecords(sources);
  const sink = new MemorySink();
  const builder = new SegmentBuilder({ sink, workDir: mkdtempSync(join(tmpdir(), 'open-stacks-test-')), ...options });
  for (const record of records) builder.add(record);
  const header = builder.finish();
  const root: RootManifest = { ...emptyRoot('2026-01-01T00:00:00Z'), docCount: header.docCount, segments: [header] };
  const index = new StacksIndex(new MemorySource(sink.packs), root);
  return { records, header, packs: sink.packs, root, index };
}

/** What a full scan says the answer is: doc and score for every match, best first. */
export function scan(records: IndexRecord[], query: ParsedQuery): { doc: number; score: number }[] {
  const wordCount = query.words.length + (query.prefix === null ? 0 : 1);
  const out: { doc: number; score: number }[] = [];
  records.forEach((record, doc) => {
    const terms = analyze(record);
    let titleHits = 0;
    for (const w of query.words) {
      const payload = terms.words.get(w);
      if (payload === undefined) return;
      if (payload & FIELD_TITLE) titleHits++;
    }
    if (query.prefix !== null) {
      const matching = [...terms.words.entries()].filter(([t]) => t.startsWith(query.prefix!));
      if (matching.length === 0) return;
      if (matching.some(([, payload]) => payload & FIELD_TITLE)) titleHits++;
    }
    for (const f of query.filters) if (!terms.filters.includes(f)) return;
    let score = 0;
    if (wordCount > 0 && titleHits >= wordCount) score = terms.titleTerms === wordCount ? 3 : 2;
    else if (titleHits > 0) score = 1;
    out.push({ doc, score });
  });
  return out.sort((a, b) => b.score - a.score || a.doc - b.doc);
}

export { filterTerm };
