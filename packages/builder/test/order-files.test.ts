import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import type { SourceRecord } from '@open-stacks/format';
import { orderRecordFiles, orderRecords } from '../src/order.ts';

const dir = mkdtempSync(join(tmpdir(), 'open-stacks-order-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function record(collection: string, n: number, rank: number, words: number): SourceRecord {
  return {
    collection,
    id: `id-${n}`,
    title: Array.from({ length: words }, (_, i) => `word${(n * 7 + i) % 23}`).join(' '),
    creators: [],
    kind: 'book',
    address: { cid: 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy' },
    rank,
  } as SourceRecord;
}

async function fromDisk(records: SourceRecord[], runBytes: number, fanIn: number): Promise<string[]> {
  const byCollection = new Map<string, SourceRecord[]>();
  for (const r of records) byCollection.set(r.collection, [...(byCollection.get(r.collection) ?? []), r]);
  const inputs = [...byCollection].map(([collection, list]) => {
    const path = join(dir, `${collection}.ndjson`);
    writeFileSync(path, list.map((r) => JSON.stringify(r)).join('\n') + '\n\n');
    return { path, collection };
  });
  const out: string[] = [];
  for await (const r of orderRecordFiles(inputs, { workDir: dir, runBytes, fanIn })) out.push(`${r.collection}/${r.id}`);
  return out;
}

describe('ordering catalogs on disk', () => {
  it('gives the same order as sorting in memory, whatever the run size and merge width', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.tuple(fc.constantFrom('a', 'b', 'c'), fc.integer({ min: 0, max: 5 }), fc.integer({ min: 1, max: 4 })), { maxLength: 300 }),
        fc.constantFrom(1, 400, 5_000, 1e9),
        fc.constantFrom(2, 3, 64),
        async (rows, runBytes, fanIn) => {
          const records = rows.map(([collection, rank, words], n) => record(collection, n, rank, words));
          const expected = orderRecords(records).map((r) => `${r.collection}/${r.id}`);
          expect(await fromDisk(records, runBytes, fanIn)).toEqual(expected);
        },
      ),
      { numRuns: 40 },
    );
  });

  it('counts records per collection and leaves no temporary files behind', async () => {
    const records = Array.from({ length: 500 }, (_, n) => record(n % 3 === 0 ? 'a' : 'b', n, n % 11, 2));
    const counts = new Map<string, number>();
    const path = join(dir, 'counted');
    const inputs = ['a', 'b'].map((collection) => {
      const file = join(dir, `counted-${collection}.ndjson`);
      writeFileSync(file, records.filter((r) => r.collection === collection).map((r) => JSON.stringify(r)).join('\n'));
      return { path: file, collection };
    });
    let seen = 0;
    for await (const _ of orderRecordFiles(inputs, { workDir: path, runBytes: 2_000, fanIn: 4, onRecord: (c) => counts.set(c, (counts.get(c) ?? 0) + 1) })) seen++;
    expect(seen).toBe(500);
    expect(counts.get('a')).toBe(167);
    expect(counts.get('b')).toBe(333);
    expect(readdirSync(path)).toEqual([]);
  });

  it('refuses a repeated id, a record filed under the wrong collection, and a bad rank', async () => {
    const twice = [record('a', 1, 3, 2), record('a', 2, 3, 2), record('a', 1, 3, 2)];
    await expect(fromDisk(twice, 1e9, 64)).rejects.toThrow('duplicate record a/id-1');
    // The same repeat split across runs is caught when the runs are merged.
    await expect(fromDisk(twice, 1, 64)).rejects.toThrow('duplicate record a/id-1');

    const misfiled = join(dir, 'misfiled.ndjson');
    writeFileSync(misfiled, JSON.stringify(record('b', 1, 0, 1)));
    const run = async (): Promise<void> => {
      for await (const _ of orderRecordFiles([{ path: misfiled, collection: 'a' }], { workDir: dir })) void _;
    };
    await expect(run()).rejects.toThrow('belongs to "b", not "a"');

    await expect(fromDisk([record('a', 1, -1, 1)], 1e9, 64)).rejects.toThrow('rank must be a whole number');
  });
});
