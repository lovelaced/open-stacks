import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { SAMPLE_PER_COLLECTION, chooseDocs, chosenDocs, dayNumber, pickDistinct } from '../src/choose.ts';
import type { Choice, ChooseOptions, SegmentInfo } from '../src/choose.ts';

const IDS = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];

const segmentArb: fc.Arbitrary<SegmentInfo> = fc
  .uniqueArray(fc.record({ id: fc.constantFrom(...IDS), count: fc.integer({ min: 0, max: 60 }) }), { selector: (c) => c.id, minLength: 1, maxLength: 4 })
  .map((collections) => ({ docCount: collections.reduce((sum, c) => sum + c.count, 0), collections }));

const optionsArb: fc.Arbitrary<ChooseOptions> = fc
  .record({
    segments: fc.array(segmentArb, { minLength: 1, maxLength: 4 }),
    budgetShare: fc.double({ min: 0, max: 1.2, noNaN: true }),
    top: fc.option(fc.integer({ min: 0, max: 300 }), { nil: undefined }),
    day: fc.integer({ min: -10, max: 30_000 }),
    perCollection: fc.option(fc.integer({ min: 0, max: 12 }), { nil: undefined }),
  })
  .map(({ segments, budgetShare, top, day, perCollection }) => {
    const total = segments.reduce((sum, s) => sum + s.docCount, 0);
    const options: ChooseOptions = { segments, budget: Math.floor(total * budgetShare), day };
    if (top !== undefined) options.top = top;
    if (perCollection !== undefined) options.perCollection = perCollection;
    return options;
  });

/**
 * Where each collection's docs sit in a segment, for turning sample positions
 * into docs without an index: collections take turns, so they interleave the
 * way they do in a real segment.
 */
function layout(segment: SegmentInfo): Map<string, number[]> {
  const docs = new Map<string, number[]>(segment.collections.map((c) => [c.id, []]));
  const left = segment.collections.map((c) => c.count);
  let doc = 0;
  while (doc < segment.docCount) {
    segment.collections.forEach((c, i) => {
      if (left[i]! > 0) {
        left[i]!--;
        docs.get(c.id)!.push(doc++);
      }
    });
  }
  return docs;
}

/** The docs a choice comes to in each segment, in the order they would be checked. */
function realize(options: ChooseOptions, choice: Choice): number[][] {
  return options.segments.map((segment, s) => {
    const where = layout(segment);
    const sampled = new Set<number>();
    for (const { collection, positions } of choice.segments[s]!.samples) for (const p of positions) sampled.add(where.get(collection)![p]!);
    return [...chosenDocs(choice.segments[s]!, [...sampled].sort((a, b) => a - b))].map((c) => c.doc);
  });
}

function totalOf(options: ChooseOptions): number {
  return options.segments.reduce((sum, s) => sum + s.docCount, 0);
}

describe('choosing docs', () => {
  it('never chooses more than the budget, and never the same doc twice', () => {
    fc.assert(
      fc.property(optionsArb, (options) => {
        const choice = chooseDocs(options);
        const docs = realize(options, choice);
        const chosen = docs.reduce((sum, list) => sum + list.length, 0);
        expect(chosen).toBeLessThanOrEqual(options.budget);
        expect(chosen).toBeLessThanOrEqual(choice.count);
        expect(choice.count).toBeLessThanOrEqual(options.budget);
        docs.forEach((list, s) => {
          for (let i = 0; i < list.length; i++) {
            expect(list[i]).toBeGreaterThanOrEqual(0);
            expect(list[i]).toBeLessThan(options.segments[s]!.docCount);
            if (i > 0) expect(list[i]).toBeGreaterThan(list[i - 1]!);
          }
        });
      }),
      { numRuns: 500 },
    );
  });

  it('always includes the top docs, shared between segments by size', () => {
    fc.assert(
      fc.property(optionsArb, (options) => {
        const total = totalOf(options);
        const choice = chooseDocs(options);
        const want = choice.all ? total : Math.min(options.top ?? Math.floor(options.budget / 2), options.budget);
        expect(choice.segments.reduce((sum, s) => sum + s.top, 0)).toBe(want);
        const docs = realize(options, choice);
        choice.segments.forEach((segment, s) => {
          const size = options.segments[s]!.docCount;
          expect(segment.top).toBeLessThanOrEqual(size);
          if (total > 0) expect(Math.abs(segment.top - (want * size) / total)).toBeLessThan(1);
          // The first `top` docs of the segment come first, in order.
          expect(docs[s]!.slice(0, segment.top)).toEqual(Array.from({ length: segment.top }, (_, i) => i));
        });
      }),
      { numRuns: 500 },
    );
  });

  it('passes every doc within the number of days it says the walk takes, starting on any day', () => {
    fc.assert(
      fc.property(optionsArb, (options) => {
        const first = chooseDocs(options);
        fc.pre(Number.isFinite(first.cycleDays));
        const seen = options.segments.map((s) => new Uint8Array(s.docCount));
        for (let d = 0; d < first.cycleDays; d++) {
          const choice = chooseDocs({ ...options, day: options.day + d });
          expect(choice.cycleDays).toBe(first.cycleDays);
          choice.segments.forEach((segment, s) => {
            // The top is the same every day, so the walk always covers the same ground.
            expect(segment.top).toBe(first.segments[s]!.top);
            expect(segment.slice[0]).toBeGreaterThanOrEqual(segment.top);
            for (let doc = 0; doc < segment.top; doc++) seen[s]![doc] = 1;
            for (let doc = segment.slice[0]; doc < segment.slice[1]; doc++) seen[s]![doc] = 1;
          });
        }
        for (const flags of seen) expect(flags.every((f) => f === 1)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it('says the walk never finishes only when the top takes the whole budget', () => {
    fc.assert(
      fc.property(optionsArb, (options) => {
        const choice = chooseDocs(options);
        const top = Math.min(options.top ?? Math.floor(options.budget / 2), options.budget);
        expect(Number.isFinite(choice.cycleDays)).toBe(choice.all || options.budget > top);
      }),
      { numRuns: 300 },
    );
  });

  it('samples every collection when half of what the top leaves is enough to go around', () => {
    fc.assert(
      fc.property(optionsArb, (options) => {
        const choice = chooseDocs(options);
        fc.pre(!choice.all);
        const sizes = new Map<string, number>();
        for (const segment of options.segments) for (const c of segment.collections) if (c.count > 0) sizes.set(c.id, (sizes.get(c.id) ?? 0) + c.count);
        const sampled = new Map<string, number>();
        choice.segments.forEach((segment, s) => {
          for (const { collection, positions } of segment.samples) {
            const here = options.segments[s]!.collections.find((c) => c.id === collection)!.count;
            expect(positions.length).toBeGreaterThan(0);
            positions.forEach((p, i) => {
              expect(Number.isInteger(p)).toBe(true);
              expect(p).toBeGreaterThanOrEqual(0);
              expect(p).toBeLessThan(here);
              if (i > 0) expect(p).toBeGreaterThan(positions[i - 1]!);
            });
            sampled.set(collection, (sampled.get(collection) ?? 0) + positions.length);
          }
        });
        const perCollection = options.perCollection ?? SAMPLE_PER_COLLECTION;
        for (const [id, n] of sampled) {
          expect(n).toBeLessThanOrEqual(perCollection);
          expect(n).toBeLessThanOrEqual(sizes.get(id)!);
        }
        const top = Math.min(options.top ?? Math.floor(options.budget / 2), options.budget);
        const forSample = Math.floor((options.budget - top) / 2);
        if (perCollection >= 1 && forSample >= sizes.size) {
          for (const id of sizes.keys()) expect(sampled.get(id) ?? 0).toBeGreaterThanOrEqual(1);
        }
        // The sample never takes more than half of what the top leaves, so the walk always moves.
        const walked = choice.segments.reduce((sum, s) => sum + s.slice[1] - s.slice[0], 0);
        const sampleTotal = [...sampled.values()].reduce((a, b) => a + b, 0);
        expect(sampleTotal).toBeLessThanOrEqual(forSample);
        if (sampleTotal > 0) expect(walked).toBeGreaterThan(0);
      }),
      { numRuns: 500 },
    );
  });

  it('is every doc when the budget covers the index', () => {
    fc.assert(
      fc.property(optionsArb, fc.integer({ min: 0, max: 5 }), (options, extra) => {
        const total = totalOf(options);
        const choice = chooseDocs({ ...options, budget: total + extra });
        expect(choice.all).toBe(true);
        expect(choice.count).toBe(total);
        expect(choice.cycleDays).toBe(1);
        realize(options, choice).forEach((docs, s) => expect(docs.length).toBe(options.segments[s]!.docCount));
      }),
      { numRuns: 100 },
    );
  });

  it('gives the same choice for the same day and a different sample on another day', () => {
    const options: ChooseOptions = {
      segments: [{ docCount: 50_000, collections: [{ id: 'alpha', count: 30_000 }, { id: 'beta', count: 20_000 }] }],
      budget: 1000,
      day: 20_800,
    };
    expect(chooseDocs(options)).toEqual(chooseDocs(options));
    const today = chooseDocs(options).segments[0]!.samples;
    const tomorrow = chooseDocs({ ...options, day: 20_801 }).segments[0]!.samples;
    expect(today.map((s) => s.collection)).toEqual(['alpha', 'beta']);
    expect(today[0]!.positions).not.toEqual(tomorrow[0]!.positions);
    // Collections draw from separate sequences: one's sample says nothing about the other's.
    expect(today[0]!.positions.slice(0, 20)).not.toEqual(today[1]!.positions.slice(0, 20));
  });

  it('splits a budget of 1,000 over 50,000 docs as documented', () => {
    const choice = chooseDocs({
      segments: [{ docCount: 50_000, collections: [{ id: 'alpha', count: 49_900 }, { id: 'beta', count: 100 }] }],
      budget: 1000,
      day: 3,
    });
    const [segment] = choice.segments;
    expect(segment!.top).toBe(500);
    // Half of what is left may go on samples. The small collection is sampled in full and the large one gets the rest.
    expect(segment!.samples.map((s) => [s.collection, s.positions.length])).toEqual([['alpha', 150], ['beta', 100]]);
    // The other 250 walk the 49,500 docs after the top: 198 days, and day 3 is the fourth slice.
    expect(choice.cycleDays).toBe(198);
    expect(segment!.slice).toEqual([500 + 3 * 250, 500 + 4 * 250]);
    expect(choice.count).toBe(1000);
  });

  it('picks each entry of a collection about equally often', () => {
    const hits = new Array<number>(40).fill(0);
    const days = 4000;
    for (let day = 0; day < days; day++) {
      const choice = chooseDocs({ segments: [{ docCount: 1040, collections: [{ id: 'small', count: 40 }, { id: 'large', count: 1000 }] }], budget: 60, top: 20, perCollection: 10, day });
      const sample = choice.segments[0]!.samples.find((s) => s.collection === 'small')!;
      expect(sample.positions.length).toBe(10);
      for (const p of sample.positions) hits[p]!++;
    }
    // Each of the 40 entries is expected 1,000 times. The spread of a fair draw is about 27.
    for (const n of hits) expect(Math.abs(n - (days * 10) / 40)).toBeLessThan(150);
  });

  it('stays small and quick for a billion docs', () => {
    const collections = Array.from({ length: 50 }, (_, i) => ({ id: `c${i}`, count: 20_000_000 }));
    const segments: SegmentInfo[] = [
      { docCount: 600_000_000, collections: collections.slice(0, 30) },
      { docCount: 300_000_000, collections: collections.slice(30, 45) },
      { docCount: 100_000_000, collections: collections.slice(45) },
    ];
    const choice = chooseDocs({ segments, budget: 1_000_000, day: 20_804 });
    expect(choice.segments.map((s) => s.top)).toEqual([300_000, 150_000, 50_000]);
    const sampled = choice.segments.reduce((sum, s) => sum + s.samples.reduce((n, c) => n + c.positions.length, 0), 0);
    expect(sampled).toBe(50 * SAMPLE_PER_COLLECTION);
    const walked = choice.segments.reduce((sum, s) => sum + s.slice[1] - s.slice[0], 0);
    expect(walked + sampled + 500_000).toBeLessThanOrEqual(1_000_000);
    expect(walked).toBeGreaterThan(480_000 - 2100);
    expect(choice.cycleDays).toBe(Math.ceil(999_500_000 / 480_800));
  });

  it('refuses a budget or a day that makes no sense', () => {
    const segments = [{ docCount: 10, collections: [{ id: 'alpha', count: 10 }] }];
    expect(() => chooseDocs({ segments, budget: -1, day: 0 })).toThrow();
    expect(() => chooseDocs({ segments, budget: Number.NaN, day: 0 })).toThrow();
    expect(() => chooseDocs({ segments, budget: 5, day: 0.5 })).toThrow();
  });
});

describe('picking distinct numbers', () => {
  it('returns exactly the count asked for, ascending, all in range', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 5000 }), fc.integer({ min: 0, max: 5000 }), fc.integer(), (a, b, seed) => {
        const n = Math.max(a, b);
        const k = Math.min(a, b);
        let x = seed >>> 0;
        const next = (): number => {
          x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
          return x / 4294967296;
        };
        const picked = pickDistinct(n, k, next);
        expect(picked.length).toBe(k);
        picked.forEach((p, i) => {
          expect(p).toBeGreaterThanOrEqual(0);
          expect(p).toBeLessThan(n);
          if (i > 0) expect(p).toBeGreaterThan(picked[i - 1]!);
        });
      }),
    );
  });
});

describe('day numbers', () => {
  it('counts whole UTC days', () => {
    expect(dayNumber('1970-01-01T00:00:00Z')).toBe(0);
    expect(dayNumber('2026-12-17T00:00:00Z')).toBe(dayNumber('2026-12-17T23:59:59Z'));
    expect(dayNumber('2026-12-18T00:00:00Z')).toBe(dayNumber('2026-12-17T00:00:00Z') + 1);
    expect(() => dayNumber('yesterday')).toThrow();
  });
});

describe('the docs of a choice', () => {
  it('merges the top, the slice and the sample in order and marks the sampled ones', () => {
    const got = [...chosenDocs({ top: 3, slice: [6, 9], samples: [] }, [1, 4, 7, 12])];
    expect(got.map((c) => c.doc)).toEqual([0, 1, 2, 4, 6, 7, 8, 12]);
    expect(got.filter((c) => c.sampled).map((c) => c.doc)).toEqual([1, 4, 7, 12]);
  });
});
