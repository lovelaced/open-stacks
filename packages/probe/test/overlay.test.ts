// `overlay` from end to end on a small built index: what goes into
// liveness.ndjson is what the reader reports afterwards.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LIVE_GONE, LIVE_OK, LIVE_UNKNOWN, LIVE_UNREACHABLE, packCid, packDigest } from '@open-stacks/format';
import type { LiveCounts, LiveStatus } from '@open-stacks/format';
import { listPacks } from '@open-stacks/reader';
import { openDir } from '@open-stacks/reader/node';
import type { Finding } from '../src/decide.ts';
import { LIVENESS_FILE, SUMMARY_FILE, decodeLine, encodeLine } from '../src/files.ts';
import type { Summary } from '../src/files.ts';
import { writeOverlay } from '../src/overlay.ts';
import { buildFolder, record, removeTempDirs } from './helpers.ts';

afterEach(removeTempDirs);

const A = 'https://a.example';
const B = 'https://b.example';
const AS_OF = '2026-12-17T03:00:00Z';

/** A result for most docs, in every mix of status, places and last sighting. Docs divisible by 7 get none. */
function findingFor(doc: number): Finding | null {
  if (doc % 7 === 0) return null;
  const status = ([LIVE_OK, LIVE_GONE, LIVE_UNREACHABLE, LIVE_OK, LIVE_UNKNOWN] as LiveStatus[])[doc % 5]!;
  const finding: Finding = { status, providers: status === LIVE_OK ? (doc % 2 === 0 ? [A] : [A, B]) : [] };
  if (status !== LIVE_UNKNOWN || doc % 3 === 0) finding.lastSeenDays = status === LIVE_GONE ? doc : 0;
  if (status === LIVE_GONE && doc % 4 === 1) delete finding.lastSeenDays;
  return finding;
}

async function folder(docs = 40): Promise<string> {
  return buildFolder([
    { id: 'books', records: Array.from({ length: Math.floor(docs / 4) }, (_, i) => record('books', `b${i}`)) },
    { id: 'photos', records: Array.from({ length: docs - Math.floor(docs / 4) }, (_, i) => record('photos', `p${i}`)) },
  ]);
}

function writeResults(dir: string, findings: (doc: number) => Finding | null = findingFor, change: (summary: Summary) => void = () => undefined): Map<number, Finding> {
  const index = openDir(dir);
  const written = new Map<number, Finding>();
  const out: string[] = [];
  for (let doc = 0; doc < index.docCount; doc++) {
    const finding = findings(doc);
    if (!finding) continue;
    written.set(doc, finding);
    out.push(encodeLine(doc, finding));
  }
  writeFileSync(join(dir, LIVENESS_FILE), out.join('\n') + '\n');
  const counts = (ok: number, gone: number): LiveCounts => ({ ok, unreachable: 0, gone, unknown: 0 });
  const summary: Summary = {
    asOf: AS_OF,
    segments: index.root.segments.map((s) => ({ id: s.id, docCount: s.docCount })),
    budget: index.docCount,
    chosen: index.docCount,
    checked: index.docCount,
    skipped: 0,
    failed: 0,
    counts: counts(30, 10),
    lines: out.length,
    carried: 0,
    cycleDays: 1,
    hosts: {},
    dropped: [],
    collections: { books: { checked: 10, counts: counts(9, 1) }, photos: { checked: 30, counts: counts(21, 9) } },
    sampled: false,
    seconds: 1,
  };
  change(summary);
  writeFileSync(join(dir, SUMMARY_FILE), JSON.stringify(summary));
  return written;
}

function rootCid(dir: string): string {
  return packCid(packDigest(new Uint8Array(readFileSync(join(dir, 'root.json')))));
}

function packList(dir: string): string[] {
  return readFileSync(join(dir, 'packs.txt'), 'utf8').split('\n').filter((line) => line !== '');
}

describe('overlay', () => {
  it('puts every line of liveness.ndjson where the reader finds it', async () => {
    const dir = await folder();
    const before = rootCid(dir);
    const packsBefore = packList(dir);
    const rootBefore = openDir(dir).root;
    const written = writeResults(dir);
    const report = writeOverlay({ dir });

    const index = openDir(dir);
    expect(report).toMatchObject({ before, after: rootCid(dir), changed: true, sequence: 2 });
    expect(report.after).not.toBe(before);
    expect(readFileSync(join(dir, 'root.cid'), 'utf8')).toBe(`${report.after}\n`);
    expect(index.root).toMatchObject({ sequence: 2, previous: before, builtAt: AS_OF, docCount: 40 });
    expect(index.root.overlay!.asOf).toBe(AS_OF);
    expect(index.root.overlay!.availability).toEqual({
      books: { checked: 10, counts: { ok: 9, unreachable: 0, gone: 1, unknown: 0 } },
      photos: { checked: 30, counts: { ok: 21, unreachable: 0, gone: 9, unknown: 0 } },
    });

    const tally = { ok: 0, unreachable: 0, gone: 0, unknown: 0 };
    for (let doc = 0; doc < 40; doc++) {
      const got = await index.liveness(0, doc);
      const want = written.get(doc);
      expect(got.asOf).toBe(AS_OF);
      expect(got.status).toBe(want?.status ?? LIVE_UNKNOWN);
      expect(got.providers).toEqual(want?.providers ?? []);
      expect(got.lastSeenDays).toBe(want?.lastSeenDays ?? null);
      tally[(['unknown', 'gone', 'unreachable', 'ok'] as const)[got.status]]++;
    }
    expect(report.counts).toEqual(tally);

    // The segments are as they were, and the folder lists every pack the new root needs, each once.
    expect(index.root.segments).toEqual(rootBefore.segments);
    expect(index.root.collections).toEqual(rootBefore.collections);
    const listed = packList(dir);
    expect(listed.slice(0, packsBefore.length)).toEqual(packsBefore);
    expect(new Set(listed).size).toBe(listed.length);
    expect(listed.length - packsBefore.length).toBe(report.added);
    expect(report.added).toBe(report.packs);
    for (const digest of listed) expect(existsSync(join(dir, 'packs', digest))).toBe(true);
    expect([...(await listPacks(index.store, index.root))].sort()).toEqual([...listed].sort());
  });

  it('gives the same root when run again on the same files', async () => {
    const dir = await folder();
    writeResults(dir);
    const first = writeOverlay({ dir });
    const rootBytes = readFileSync(join(dir, 'root.json'));
    const packs = packList(dir);

    const second = writeOverlay({ dir });
    expect(second).toMatchObject({ before: first.after, after: first.after, changed: false, sequence: 2, added: 0 });
    expect(readFileSync(join(dir, 'root.json')).equals(rootBytes)).toBe(true);
    expect(readFileSync(join(dir, 'root.cid'), 'utf8')).toBe(`${first.after}\n`);
    expect(packList(dir)).toEqual(packs);
    // A different build time alone is no reason for a new root either.
    expect(writeOverlay({ dir, builtAt: '2027-01-01T00:00:00Z' }).after).toBe(first.after);
  });

  it('gives the same root for the same index and results in another folder', async () => {
    const one = await folder();
    const two = await folder();
    writeResults(one);
    writeResults(two);
    expect(writeOverlay({ dir: one }).after).toBe(writeOverlay({ dir: two }).after);
  });

  it('makes the next root in the chain when the results change', async () => {
    const dir = await folder();
    writeResults(dir);
    const first = writeOverlay({ dir });
    writeResults(dir, (doc) => (doc === 3 ? { status: LIVE_GONE, providers: [], lastSeenDays: 1 } : findingFor(doc)));
    const second = writeOverlay({ dir, builtAt: '2026-12-18T05:00:00Z' });
    expect(second).toMatchObject({ before: first.after, changed: true, sequence: 3 });
    const index = openDir(dir);
    expect(index.root).toMatchObject({ sequence: 3, previous: first.after, builtAt: '2026-12-18T05:00:00Z' });
    expect(await index.liveness(0, 3)).toMatchObject({ status: LIVE_GONE, providers: [], lastSeenDays: 1 });
    expect(await index.liveness(0, 4)).toMatchObject({ status: LIVE_UNKNOWN, lastSeenDays: null });
    // Packs of the overlay that was replaced stay listed. Nothing is listed twice.
    const listed = packList(dir);
    expect(new Set(listed).size).toBe(listed.length);
    for (const digest of await listPacks(index.store, index.root)) expect(listed).toContain(digest);
  });

  it('takes a new time of check as a change, even with the same findings', async () => {
    const dir = await folder();
    writeResults(dir);
    const first = writeOverlay({ dir });
    writeResults(dir, findingFor, (summary) => (summary.asOf = '2026-12-18T03:00:00Z'));
    const second = writeOverlay({ dir });
    expect(second.changed).toBe(true);
    expect(openDir(dir).root).toMatchObject({ sequence: 3, previous: first.after, builtAt: '2026-12-18T03:00:00Z' });
  });

  it('spreads doc numbers over the segments in the root\'s order', async () => {
    const dir = await buildFolder(
      [
        { id: 'small', records: Array.from({ length: 6 }, (_, i) => record('small', `s${i}`)) },
        { id: 'big', records: Array.from({ length: 11 }, (_, i) => record('big', `b${i}`)) },
      ],
      [['small'], ['big']],
    );
    const written = writeResults(dir, (doc) => (doc === 10 || doc === 11 || doc === 16 ? { status: LIVE_OK, providers: [A], lastSeenDays: 0 } : doc === 0 ? { status: LIVE_GONE, providers: [] } : null), (summary) => (summary.collections = {}));
    expect(written.size).toBe(4);
    const report = writeOverlay({ dir });
    const index = openDir(dir);
    expect(index.root.segments.map((s) => s.docCount)).toEqual([11, 6]);
    expect((await index.liveness(0, 0)).status).toBe(LIVE_GONE);
    expect((await index.liveness(0, 10)).status).toBe(LIVE_OK);
    expect((await index.liveness(1, 0)).status).toBe(LIVE_OK);
    expect((await index.liveness(1, 5)).status).toBe(LIVE_OK);
    expect((await index.liveness(1, 1)).status).toBe(LIVE_UNKNOWN);
    expect(report.counts).toEqual({ ok: 3, unreachable: 0, gone: 1, unknown: 13 });
    expect(index.root.overlay!.availability).toEqual({});
  });

  it('refuses results made for another index', async () => {
    const dir = await folder();
    const before = rootCid(dir);
    writeResults(dir, findingFor, (summary) => (summary.segments[0]!.id = 'something-else'));
    expect(() => writeOverlay({ dir })).toThrow(/different index/);
    writeResults(dir, findingFor, (summary) => (summary.segments[0]!.docCount = 39));
    expect(() => writeOverlay({ dir })).toThrow(/different index/);
    expect(rootCid(dir)).toBe(before);
  });

  it('refuses lines that are out of order, out of range or not readable, naming the line', async () => {
    const dir = await folder();
    const before = rootCid(dir);
    writeResults(dir);
    const good = readFileSync(join(dir, LIVENESS_FILE), 'utf8');
    const ok = encodeLine(5, { status: LIVE_OK, providers: [A], lastSeenDays: 0 });
    for (const [bad, message] of [
      [`${encodeLine(6, { status: LIVE_OK, providers: [] })}\n${ok}\n`, /ascend/],
      [`${ok}\n${ok}\n`, /ascend/],
      [`${encodeLine(40, { status: LIVE_OK, providers: [] })}\n`, /line 1: doc 40 is past the end/],
      [`${ok}\n{"doc":6,"status":4}\n`, /line 2: status/],
      [`${ok}\n{"doc":"6","status":3}\n`, /line 2: doc/],
      [`${ok}\nnot json\n`, /line 2/],
    ] as [string, RegExp][]) {
      writeFileSync(join(dir, LIVENESS_FILE), bad);
      expect(() => writeOverlay({ dir })).toThrow(message);
      expect(rootCid(dir)).toBe(before);
    }
    writeFileSync(join(dir, LIVENESS_FILE), good);
    expect(writeOverlay({ dir }).changed).toBe(true);
  });
});

describe('liveness lines', () => {
  it('read back as written', () => {
    for (let doc = 0; doc < 60; doc++) {
      const finding = findingFor(doc);
      if (!finding) continue;
      expect(decodeLine(encodeLine(doc, finding))).toEqual({ doc, finding });
    }
    expect(encodeLine(0, { status: LIVE_OK, providers: ['https://a.example'], lastSeenDays: 0 })).toBe('{"doc":0,"status":3,"providers":["https://a.example"],"lastSeenDays":0}');
    expect(encodeLine(7, { status: LIVE_GONE, providers: [] })).toBe('{"doc":7,"status":1}');
  });
});
