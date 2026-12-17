// Seeded random pages and catalogs, so a failing case can be run again as it was.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KINDS, cidFromBytes, packCid, toHex } from '@open-stacks/format';
import type { SourceRecord } from '@open-stacks/format';
import type { SegmentOptions } from '../src/index.ts';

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

/** Bytes that do not compress. */
export function noise(rand: () => number, length: number): Uint8Array {
  return Uint8Array.from({ length }, () => Math.floor(rand() * 256));
}

const scratchFolders: string[] = [];

/** A fresh scratch folder for a segment build. */
export function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'open-stacks-builder-test-'));
  scratchFolders.push(dir);
  return dir;
}

/** A build removes its own scratch folder when it finishes. This is for the ones that were made to fail. */
export function removeScratch(): void {
  for (const dir of scratchFolders.splice(0)) rmSync(dir, { recursive: true, force: true });
}

const COMMON = ['luna', 'mar', 'sol', 'río', 'casa', 'viaje', 'historia', 'apolo', 'tierra', 'noche', 'día', 'libro', 'AS11-40-5903', '東京都'];
const COLLECTIONS = ['alpha', 'beta', 'gamma'];

function phrase(rand: () => number, min: number, max: number): string {
  const n = min + Math.floor(rand() * (max - min + 1));
  // Mostly a few common words, so some terms are in many records, with a rare word now and then.
  return Array.from({ length: n }, () => (rand() < 0.8 ? COMMON[Math.floor(rand() * rand() * COMMON.length)]! : `w${Math.floor(rand() * 5000).toString(36)}`)).join(' ');
}

function cid(rand: () => number): string {
  const hash = noise(rand, 32);
  // A third in version 0, which is what older catalogs carry.
  return rand() < 0.33 ? cidFromBytes(Uint8Array.of(0x12, 0x20, ...hash)).toString() : packCid(toHex(hash));
}

export function corpus(seed: number, count: number): SourceRecord[] {
  const rand = rng(seed);
  const out: SourceRecord[] = [];
  for (let i = 0; i < count; i++) {
    const record: SourceRecord = {
      collection: COLLECTIONS[Math.floor(rand() * COLLECTIONS.length)]!,
      id: `n${i}`,
      title: phrase(rand, 1, 6),
      creators: Array.from({ length: Math.floor(rand() * 3) }, () => phrase(rand, 2, 2)),
      kind: KINDS[1 + Math.floor(rand() * 3)]!,
      address: rand() < 0.85 ? { cid: cid(rand) } : { path: `wiki/${i}.html` },
    };
    if (rand() < 0.6) record.language = rand() < 0.5 ? 'es' : 'en';
    if (rand() < 0.5) record.year = 1500 + Math.floor(rand() * 500);
    if (rand() < 0.7) record.size = Math.floor(rand() * 1e7);
    if (rand() < 0.5) record.subjects = [phrase(rand, 1, 2)];
    if (rand() < 0.3) record.extra = { note: phrase(rand, 2, 5) };
    if (rand() < 0.3) record.rank = Math.floor(rand() * 4);
    out.push(record);
  }
  return out;
}

/** Page sizes small enough that a few hundred records make every tree several levels deep. */
export const TINY: Partial<Omit<SegmentOptions, 'sink' | 'workDir'>> = {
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
