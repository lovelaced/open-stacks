import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PACK_MAX_BYTES, PACK_TARGET_BYTES, PAGE_MAX_BYTES, PAGE_RAW_TARGET, PageTooLarge, bytesEqual, loadPage, packDigest, pageHash, storePage, utf8 } from '@open-stacks/format';
import type { Ref } from '@open-stacks/format';
import { MemorySink, PackWriter } from '../src/index.ts';
import type { PackSink } from '../src/index.ts';
import { noise, rng } from './helpers.ts';

/** Keeps every pack it is handed, in order. Two packs with the same bytes are kept as two. */
class Recorder implements PackSink {
  readonly puts: { digest: string; bytes: Uint8Array }[] = [];
  put(digest: string, bytes: Uint8Array): void {
    this.puts.push({ digest, bytes });
  }
  find(digest: string): Uint8Array {
    const hit = this.puts.find((p) => p.digest === digest);
    if (!hit) throw new Error(`no pack ${digest}`);
    return hit.bytes;
  }
}

const STREAMS = ['records', 'terms', 'dir'];

/** Pages for a few streams, some that compress and some that do not, some larger than a small pack. */
const appends = fc.array(
  fc.record({
    stream: fc.constantFrom(...STREAMS),
    raw: fc.oneof(fc.uint8Array({ maxLength: 120 }), fc.uint8Array({ minLength: 200, maxLength: 500 }), fc.nat(2000).map((n) => new Uint8Array(n))),
  }),
  { maxLength: 80 },
);

function write(pages: { stream: string; raw: Uint8Array }[], target: number): { sink: Recorder; writer: PackWriter; refs: Ref[] } {
  const sink = new Recorder();
  const writer = new PackWriter(sink, target);
  const refs = pages.map((page) => writer.append(page.stream, () => page.raw));
  writer.closeAll();
  return { sink, writer, refs };
}

describe('pack writer', () => {
  it('gives every page a ref that leads back to the bytes that were appended', () => {
    fc.assert(
      fc.property(appends, fc.integer({ min: 16, max: 1200 }), (pages, target) => {
        const { sink, refs } = write(pages, target);
        refs.forEach(([pack, offset, length, hash], i) => {
          const stored = sink.find(pack).subarray(offset, offset + length);
          expect(stored.length).toBe(length);
          expect(hash).toBe(pageHash(stored));
          expect(loadPage(stored, hash)).toEqual(pages[i]!.raw);
        });
      }),
      { numRuns: 60 },
    );
  });

  it('names every pack by the digest of its bytes, and reports them in the order they were finished', () => {
    fc.assert(
      fc.property(appends, fc.integer({ min: 16, max: 1200 }), (pages, target) => {
        const { sink, writer } = write(pages, target);
        for (const { digest, bytes } of sink.puts) expect(digest).toBe(packDigest(bytes));
        expect(writer.digests).toEqual(sink.puts.map((p) => p.digest));
        expect(writer.bytes).toBe(sink.puts.reduce((sum, p) => sum + p.bytes.length, 0));
        expect(writer.pages).toBe(pages.length);
        for (const stream of STREAMS) {
          const mine = pages.filter((p) => p.stream === stream);
          expect(writer.byStream.get(stream)).toEqual(mine.length === 0 ? undefined : { pages: mine.length, bytes: mine.reduce((sum, p) => sum + storePage(p.raw).bytes.length, 0) });
        }
      }),
      { numRuns: 60 },
    );
  });

  it('fills each stream\'s packs in order, and closes one only when the next page would take it past the target', () => {
    fc.assert(
      fc.property(appends, fc.integer({ min: 16, max: 1200 }), (pages, target) => {
        const { sink, refs } = write(pages, target);
        for (const stream of STREAMS) {
          const mine = refs.filter((_, i) => pages[i]!.stream === stream);
          // The pages of one pack, in the order they were appended.
          const packs: Ref[][] = [];
          for (const ref of mine) {
            if (ref[1] === 0) packs.push([]);
            packs.at(-1)!.push(ref);
          }
          packs.forEach((pack, n) => {
            const size = pack.reduce((sum, ref) => sum + ref[2], 0);
            // Back to back from the start of the pack, with nothing else in it.
            let offset = 0;
            for (const ref of pack) {
              expect(ref[0]).toBe(pack[0]![0]);
              expect(ref[1]).toBe(offset);
              offset += ref[2];
            }
            expect(sink.find(pack[0]![0]).length).toBe(size);
            // Over the target only when it is one page on its own.
            if (pack.length > 1) expect(size).toBeLessThanOrEqual(target);
            expect(size).toBeLessThanOrEqual(PACK_MAX_BYTES);
            // And it was not closed early: the page that opened the next pack did not fit.
            const next = packs[n + 1];
            if (next) expect(size + next[0]![2]).toBeGreaterThan(target);
          });
        }
      }),
      { numRuns: 60 },
    );
  });

  it('writes the same packs when given the same pages again', () => {
    fc.assert(
      fc.property(appends, fc.integer({ min: 16, max: 1200 }), (pages, target) => {
        const first = write(pages, target);
        const second = write(pages, target);
        expect(second.refs).toEqual(first.refs);
        expect(second.sink.puts.map((p) => p.digest)).toEqual(first.sink.puts.map((p) => p.digest));
        second.sink.puts.forEach((p, i) => expect(bytesEqual(p.bytes, first.sink.puts[i]!.bytes)).toBe(true));
      }),
      { numRuns: 40 },
    );
  });

  it('keeps streams apart, so pages read together sit together', () => {
    const sink = new MemorySink();
    const writer = new PackWriter(sink, 4096);
    const a = [0, 1, 2].map((i) => writer.append('records', () => utf8(`record page ${i}`)));
    const b = [0, 1, 2].map((i) => writer.append('terms', () => utf8(`term page ${i}`)));
    writer.closeAll();
    expect(new Set(a.map((ref) => ref[0])).size).toBe(1);
    expect(new Set(b.map((ref) => ref[0])).size).toBe(1);
    expect(a[0]![0]).not.toBe(b[0]![0]);
    expect(sink.packs.size).toBe(2);
  });

  it('gives a pack a stand-in name while it is open, and its digest once it is closed', () => {
    const sink = new MemorySink();
    const writer = new PackWriter(sink, 4096);
    expect(writer.openName('terms')).toBeNull();
    const ref = writer.append('terms', () => utf8('a page'));
    const name = writer.openName('terms')!;
    expect(name.startsWith('open:')).toBe(true);
    expect(ref[0]).toBe(name);
    expect(sink.packs.size).toBe(0);
    writer.close('terms');
    // The ref that was handed out earlier is the one that changes, so pages built later can use it.
    expect(ref[0]).toBe(packDigest(sink.packs.get(ref[0])!));
    expect(writer.openName('terms')).toBeNull();
    // Closing a stream with nothing open is not an error and writes nothing.
    writer.close('terms');
    writer.close('never used');
    expect(sink.packs.size).toBe(1);
  });

  it('tells a page which pack it is going into, and asks again when the page has to start a new pack', () => {
    const sink = new MemorySink();
    const writer = new PackWriter(sink, 120);
    const rand = rng(3);
    const first = writer.append('dir', () => noise(rand, 80));
    const told: string[] = [];
    const page = noise(rand, 80);
    const second = writer.append('dir', (self) => {
      told.push(self);
      return page;
    });
    // Asked once for the pack that turned out to be full, and once for the new one.
    expect(told.length).toBe(2);
    expect(told[0]).not.toBe(told[1]);
    expect(told[1]).toBe(writer.openName('dir'));
    expect(second).toEqual([told[1], 0, storePage(page).bytes.length, storePage(page).hash]);
    // The full pack was finished on the way, so its page already has a digest to be named by.
    expect(first[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(sink.packs.has(first[0])).toBe(true);
  });

  it('puts a page larger than the target in a pack of its own', () => {
    const rand = rng(5);
    const { sink, refs } = write(
      [
        { stream: 's', raw: utf8('small') },
        { stream: 's', raw: noise(rand, 900) },
        { stream: 's', raw: utf8('small again') },
      ],
      200,
    );
    expect(refs.map((ref) => ref[1])).toEqual([0, 0, 0]);
    expect(sink.puts.map((p) => p.bytes.length)).toEqual(refs.map((ref) => ref[2]));
    expect(sink.puts[1]!.bytes.length).toBeGreaterThan(200);
  });

  it('passes on PageTooLarge and carries on as if the page had never been offered', () => {
    const rand = rng(7);
    const pages = [utf8('before'), utf8('after')];
    const sink = new Recorder();
    const writer = new PackWriter(sink, 4096);
    const before = writer.append('s', () => pages[0]!);
    expect(() => writer.append('s', () => noise(rand, PAGE_MAX_BYTES + 2048))).toThrow(PageTooLarge);
    expect(() => writer.append('fresh', () => noise(rand, PAGE_MAX_BYTES + 2048))).toThrow(PageTooLarge);
    const after = writer.append('s', () => pages[1]!);
    writer.closeAll();
    expect(writer.pages).toBe(2);
    expect(sink.puts.length).toBe(1);
    expect(after).toEqual([before[0], before[2], storePage(pages[1]!).bytes.length, storePage(pages[1]!).hash]);
    expect(sink.puts[0]!.bytes.length).toBe(before[2] + after[2]);
  });

  it('fills a pack up to the storage limit and no further', () => {
    // The largest target allowed, and more pages of incompressible data than one pack can take.
    const rand = rng(11);
    const sink = new Recorder();
    const writer = new PackWriter(sink, PACK_MAX_BYTES);
    const count = Math.ceil(PACK_MAX_BYTES / PAGE_RAW_TARGET) + 2;
    for (let i = 0; i < count; i++) writer.append('s', () => noise(rand, PAGE_RAW_TARGET));
    writer.closeAll();
    expect(sink.puts.length).toBe(2);
    for (const { bytes } of sink.puts) expect(bytes.length).toBeLessThanOrEqual(PACK_MAX_BYTES);
    // The first was filled to within a page of the limit.
    expect(sink.puts[0]!.bytes.length).toBeGreaterThan(PACK_MAX_BYTES - PAGE_MAX_BYTES);
  });

  it('refuses a target over the storage limit, and aims for the format\'s target when given none', () => {
    expect(() => new PackWriter(new MemorySink(), PACK_MAX_BYTES + 1)).toThrow('pack target is over the storage limit');
    expect(PACK_TARGET_BYTES).toBeLessThanOrEqual(PACK_MAX_BYTES);
    const rand = rng(13);
    const sink = new Recorder();
    const writer = new PackWriter(sink);
    const count = Math.ceil(PACK_TARGET_BYTES / PAGE_RAW_TARGET) + 1;
    for (let i = 0; i < count; i++) writer.append('s', () => noise(rand, PAGE_RAW_TARGET));
    writer.closeAll();
    expect(sink.puts.length).toBe(2);
    expect(sink.puts[0]!.bytes.length).toBeLessThanOrEqual(PACK_TARGET_BYTES);
  });
});
