import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { titleTermCount, toIndexRecord } from '@open-stacks/format';
import type { SourceRecord } from '@open-stacks/format';
import { orderRecords } from '../src/index.ts';

/** Records with few distinct ranks and title lengths, so most pairs tie on one or both. */
const sources: fc.Arbitrary<SourceRecord[]> = fc
  .uniqueArray(
    fc.record({
      collection: fc.constantFrom('alpha', 'beta'),
      n: fc.nat(60),
      rank: fc.option(fc.nat(3), { nil: undefined }),
      words: fc.array(fc.constantFrom('luna', 'mar', 'sol', 'río'), { maxLength: 4 }),
    }),
    { selector: (r) => `${r.collection}/${r.n}`, maxLength: 40 },
  )
  .map((rows) =>
    rows.map(({ collection, n, rank, words }) => ({
      collection,
      id: `id-${n}`,
      title: words.join(' '),
      creators: [],
      kind: 'book' as const,
      address: { path: `${n}.html` },
      ...(rank === undefined ? {} : { rank }),
    })),
  );

/** The records again, in some other order. */
const shuffled = sources.chain((list) => fc.tuple(fc.constant(list), fc.shuffledSubarray(list, { minLength: list.length })));

const name = (r: { collection: string; id: string }): string => `${r.collection}/${r.id}`;

describe('orderRecords', () => {
  it('puts higher rank first', () => {
    fc.assert(
      fc.property(sources, (list) => {
        const rankOf = new Map(list.map((r) => [name(r), r.rank ?? 0]));
        const ranks = orderRecords(list).map((r) => rankOf.get(name(r))!);
        for (let i = 1; i < ranks.length; i++) expect(ranks[i - 1]).toBeGreaterThanOrEqual(ranks[i]!);
      }),
      { numRuns: 100 },
    );
  });

  it('orders records of equal rank by shorter title, then collection, then id', () => {
    fc.assert(
      fc.property(sources, (list) => {
        const rankOf = new Map(list.map((r) => [name(r), r.rank ?? 0]));
        const ordered = orderRecords(list);
        for (let i = 1; i < ordered.length; i++) {
          const a = ordered[i - 1]!;
          const b = ordered[i]!;
          if (rankOf.get(name(a)) !== rankOf.get(name(b))) continue;
          const [short, long] = [titleTermCount(a.title), titleTermCount(b.title)];
          expect(short).toBeLessThanOrEqual(long);
          if (short !== long) continue;
          expect(a.collection <= b.collection).toBe(true);
          if (a.collection === b.collection) expect(a.id < b.id).toBe(true);
        }
      }),
      { numRuns: 100 },
    );
  });

  it('settles ties the same way whatever order the records arrive in', () => {
    fc.assert(
      fc.property(shuffled, ([list, moved]) => {
        expect(orderRecords(moved)).toEqual(orderRecords(list));
      }),
      { numRuns: 100 },
    );
  });

  it('returns every record once, in the form the index stores', () => {
    fc.assert(
      fc.property(sources, (list) => {
        const ordered = orderRecords(list);
        expect(ordered.length).toBe(list.length);
        const byName = new Map(list.map((r) => [name(r), toIndexRecord(r)]));
        for (const record of ordered) expect(record).toEqual(byName.get(name(record)));
      }),
      { numRuns: 50 },
    );
  });

  it('counts a missing rank as zero', () => {
    const record = (id: string, rank?: number): SourceRecord => ({ collection: 'alpha', id, title: 'luna', creators: [], kind: 'book', address: { path: id }, ...(rank === undefined ? {} : { rank }) });
    expect(orderRecords([record('b'), record('a', 0), record('c', 1)]).map((r) => r.id)).toEqual(['c', 'a', 'b']);
  });

  it('counts a title by its distinct terms, so a repeated word does not push a record back', () => {
    const record = (id: string, title: string): SourceRecord => ({ collection: 'alpha', id, title, creators: [], kind: 'book', address: { path: id } });
    expect(orderRecords([record('a', 'luna y sol'), record('b', 'mar mar mar'), record('c', 'el mar')]).map((r) => r.id)).toEqual(['b', 'c', 'a']);
  });

  it('takes any iterable, not only an array', () => {
    function* two(): Generator<SourceRecord> {
      yield { collection: 'alpha', id: '1', title: 'luna', creators: [], kind: 'book', address: { path: '1' } };
      yield { collection: 'alpha', id: '2', title: 'sol', creators: [], kind: 'book', address: { path: '2' }, rank: 5 };
    }
    expect(orderRecords(two()).map((r) => r.id)).toEqual(['2', '1']);
  });

  it('refuses the same collection and id twice, and a rank that is not a whole number of zero or more', () => {
    const record = (id: string, rank?: number): SourceRecord => ({ collection: 'alpha', id, title: 'luna', creators: [], kind: 'book', address: { path: id }, ...(rank === undefined ? {} : { rank }) });
    expect(() => orderRecords([record('a'), record('b'), record('a', 2)])).toThrow('duplicate record alpha/a');
    expect(() => orderRecords([record('a', -1)])).toThrow('rank must be a whole number of zero or more (alpha/a)');
    expect(() => orderRecords([record('a', 1.5)])).toThrow('rank must be a whole number');
    expect(() => orderRecords([record('a', Number.NaN)])).toThrow('rank must be a whole number');
    // The same id in two collections is two records.
    expect(orderRecords([record('a'), { ...record('a'), collection: 'beta' }])).toHaveLength(2);
  });
});
