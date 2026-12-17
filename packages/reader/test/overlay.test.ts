// The overlay carries what the last check found and which entries were withdrawn.
// Built with tiny pages so its trees have several levels.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { MemorySink, OverlayBuilder, assembleRoot } from '@open-stacks/builder';
import type { LiveEntry } from '@open-stacks/builder';
import { LIVE_DOCS_PER_PAGE, LIVE_GONE, LIVE_OK, LIVE_UNKNOWN, LIVE_UNREACHABLE, PROVIDER_SETS_MAX, decodeRoot, encodeRoot } from '@open-stacks/format';
import type { LiveStatus, SegmentHeader } from '@open-stacks/format';
import { MemorySource, StacksIndex, listPacks } from '../src/index.ts';
import { TINY, build, randomCorpus, rng } from './helpers.ts';

const ORIGINS = ['https://one.example', 'https://two.example', 'https://three.example', 'bulletin'];
const STATUSES: LiveStatus[] = [LIVE_UNKNOWN, LIVE_GONE, LIVE_UNREACHABLE, LIVE_OK];

function withOverlay(seed: number, count: number, removedShare: number) {
  const built = build(randomCorpus(seed, count), TINY);
  const rand = rng(seed ^ 0x5bd1e995);
  const entries = new Map<number, LiveEntry>();
  for (let doc = 0; doc < built.records.length; doc++) {
    if (rand() < 0.15) continue; // never checked
    const status = STATUSES[Math.floor(rand() * STATUSES.length)]!;
    const entry: LiveEntry = { status };
    if (status === LIVE_OK || status === LIVE_UNREACHABLE) entry.providers = ORIGINS.filter(() => rand() < 0.4);
    if (rand() < 0.6) entry.lastSeenDays = Math.floor(rand() * 400);
    entries.set(doc, entry);
  }
  const removed: number[] = [];
  for (let doc = 0; doc < built.records.length; doc++) if (rand() < removedShare) removed.push(doc);

  const sink = new MemorySink();
  const overlayBuilder = new OverlayBuilder({ sink, asOf: '2026-12-17T03:00:00Z', packTarget: 4096, fanout: 3 });
  const counts = overlayBuilder.segment(built.header, [...entries], removed);
  overlayBuilder.collection('alpha', 10, { ok: 7, unreachable: 1, gone: 2, unknown: 0 });
  const overlay = overlayBuilder.finish();
  const root = assembleRoot({ collections: [], segments: [built.header], overlay, builtAt: '2026-12-17T03:00:00Z', sequence: 2 });
  // Through the wire form, as a browser would get it.
  const decoded = decodeRoot(encodeRoot(root));
  const packs = new Map([...built.packs, ...sink.packs]);
  const index = new StacksIndex(new MemorySource(packs), decoded);
  return { built, entries, removed, counts, overlay, index, overlayPacks: sink.packs };
}

describe('overlay', () => {
  it('reports the status, places and last sighting recorded for every entry', async () => {
    const { built, entries, index } = withOverlay(11, 700, 0);
    for (let doc = 0; doc < built.records.length; doc++) {
      const got = await index.liveness(0, doc);
      const want = entries.get(doc);
      expect(got.asOf).toBe('2026-12-17T03:00:00Z');
      if (!want) {
        expect(got.status).toBe(LIVE_UNKNOWN);
        expect(got.providers).toEqual([]);
        expect(got.lastSeenDays).toBeNull();
        continue;
      }
      expect(got.status).toBe(want.status);
      expect([...got.providers].sort()).toEqual([...(want.providers ?? [])].sort());
      expect(got.lastSeenDays).toBe(want.lastSeenDays === undefined ? null : Math.min(254, want.lastSeenDays));
    }
  });

  it('counts each status, and counts entries that were never checked as unknown', () => {
    const { built, entries, counts } = withOverlay(12, 500, 0);
    const tally = { ok: 0, unreachable: 0, gone: 0, unknown: built.records.length };
    for (const entry of entries.values()) {
      if (entry.status === LIVE_UNKNOWN) continue;
      tally.unknown--;
      if (entry.status === LIVE_OK) tally.ok++;
      else if (entry.status === LIVE_UNREACHABLE) tally.unreachable++;
      else tally.gone++;
    }
    expect(counts).toEqual(tally);
  });

  it('never returns a withdrawn entry from search or from a lookup', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 1000 }), async (seed) => {
        const { built, removed, index } = withOverlay(seed, 300, 0.2);
        const gone = new Set(removed);
        const everything = await index.search('', { limit: 1000, limits: { want: 1000, chunkBudget: 1000, prefixTerms: 16 } });
        expect(everything.hits.some((h) => gone.has(h.doc))).toBe(false);
        expect(everything.hits.length).toBe(built.records.length - gone.size);
        for (const doc of removed.slice(0, 20)) {
          const record = built.records[doc]!;
          expect(await index.byId(record.collection, record.id)).toBeNull();
          if (record.cid !== '') expect((await index.byCid(record.cid)).some((h) => h.doc === doc)).toBe(false);
        }
      }),
      { numRuns: 12 },
    );
  });

  it('with nothing checked says unknown for everything', async () => {
    const built = build(randomCorpus(5, 60), TINY);
    expect((await built.index.liveness(0, 3)).status).toBe(LIVE_UNKNOWN);
    expect((await built.index.liveness(0, 3)).asOf).toBeNull();
  });

  it('is the same bytes every time and leaves the segment packs alone', () => {
    const a = withOverlay(21, 400, 0.1);
    const b = withOverlay(21, 400, 0.1);
    expect([...a.overlayPacks.keys()]).toEqual([...b.overlayPacks.keys()]);
    expect(a.overlay).toEqual(b.overlay);
    for (const digest of a.overlayPacks.keys()) expect(a.built.packs.has(digest)).toBe(false);
    expect(a.overlay.packs.count).toBe(a.overlayPacks.size);
  });

  it('lists every pack of the segment and the overlay, and nothing else', async () => {
    const { built, index, overlayPacks } = withOverlay(31, 900, 0.1);
    const all = await listPacks(index.store, index.root);
    expect([...all].sort()).toEqual([...built.packs.keys(), ...overlayPacks.keys()].sort());
    expect(all.length).toBe(built.header.packs.count + overlayPacks.size);
  });

  // Liveness needs only a segment's id and size, so large ones can be made up.
  const sized = (docCount: number): SegmentHeader => ({ id: 'made-up', docCount }) as SegmentHeader;

  it('fits its pages when nothing in them compresses and there are more provider combinations than it can number', () => {
    const docCount = LIVE_DOCS_PER_PAGE * 3 + 77;
    const rand = rng(99);
    const origins = Array.from({ length: 40 }, (_, i) => `https://host${i}.example`);
    function* noise(): Generator<[number, LiveEntry]> {
      for (let doc = 0; doc < docCount; doc++) {
        yield [doc, { status: STATUSES[Math.floor(rand() * 4)]!, providers: origins.filter(() => rand() < 0.5), lastSeenDays: Math.floor(rand() * 255) }];
      }
    }
    const sink = new MemorySink();
    const builder = new OverlayBuilder({ sink, asOf: '2026-12-17T03:00:00Z' });
    builder.segment(sized(docCount), noise());
    const overlay = builder.finish();
    expect(overlay.providerSets.length).toBe(PROVIDER_SETS_MAX);
    expect(overlay.segments['made-up']!.live.count).toBe(4);
  });

  it('changes one pack of liveness when one entry changes', () => {
    const docCount = LIVE_DOCS_PER_PAGE * 40;
    const make = (flip: number) => {
      const rand = rng(7);
      function* entries(): Generator<[number, LiveEntry]> {
        for (let doc = 0; doc < docCount; doc++) {
          // Draw the same numbers either way, so only the one entry differs.
          const usual = rand() < 0.9 ? LIVE_OK : LIVE_UNREACHABLE;
          const status = doc === flip ? LIVE_GONE : usual;
          yield [doc, { status, providers: [ORIGINS[Math.floor(rand() * 3)]!], lastSeenDays: Math.floor(rand() * 30) }];
        }
      }
      const sink = new MemorySink();
      const builder = new OverlayBuilder({ sink, asOf: '2026-12-17T03:00:00Z' });
      builder.segment(sized(docCount), entries());
      builder.finish();
      return sink.packs;
    };
    const before = make(-1);
    const after = make(LIVE_DOCS_PER_PAGE * 3 + 5);
    const changed = [...after.keys()].filter((digest) => !before.has(digest));
    // Five packs of liveness pages, one of directory pages, one listing the packs.
    expect(after.size).toBe(7);
    // The pack holding the entry, plus the directory and the list that name it.
    expect(changed.length).toBe(3);
    const changedBytes = changed.reduce((sum, digest) => sum + after.get(digest)!.length, 0);
    const allBytes = [...after.values()].reduce((sum, pack) => sum + pack.length, 0);
    expect(changedBytes / allBytes).toBeLessThan(0.3);
  });

  it('refuses entries out of order or outside the segment', () => {
    const built = build(randomCorpus(6, 40), TINY);
    const make = () => new OverlayBuilder({ sink: new MemorySink(), asOf: '2026-12-17T03:00:00Z' });
    expect(() => make().segment(built.header, [[5, { status: LIVE_OK }], [4, { status: LIVE_OK }]])).toThrow();
    expect(() => make().segment(built.header, [[built.header.docCount, { status: LIVE_OK }]])).toThrow();
  });
});
