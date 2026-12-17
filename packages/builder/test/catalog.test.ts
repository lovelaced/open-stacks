// The whole build, from catalog files on disk to a folder of packs and a root.

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PACK_MAX_BYTES, ROOT_MAX_BYTES, decodeRoot, packCid, packDigest } from '@open-stacks/format';
import type { SourceRecord } from '@open-stacks/format';
import { openDir } from '@open-stacks/reader/node';
import { buildCatalog, orderRecords, readConfig } from '../src/index.ts';
import type { BuildOptions, BuiltIndex, CatalogConfig } from '../src/index.ts';
import { TINY, corpus } from './helpers.ts';

const base = mkdtempSync(join(tmpdir(), 'open-stacks-catalog-test-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const BUILT_AT = '2026-01-01T00:00:00Z';
const records = corpus(51, 240);
const collection = (id: string) => ({ id, name: `The ${id} collection`, description: 'For tests.', licence: 'CC0', source: 'Nowhere', sourceUrl: 'https://example.org', file: `${id}.ndjson` });
const config: CatalogConfig = { collections: [collection('alpha'), collection('beta'), collection('gamma')], segments: [['alpha', 'gamma'], ['beta']] };

function writeData(dir: string, catalog: CatalogConfig, sources: SourceRecord[]): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.json'), JSON.stringify(catalog));
  for (const c of catalog.collections) {
    writeFileSync(join(dir, c.file), sources.filter((r) => r.collection === c.id).map((r) => `${JSON.stringify(r)}\n`).join(''));
  }
  return dir;
}

const dataDir = writeData(join(base, 'data'), config, records);

interface Output {
  dir: string;
  built: BuiltIndex;
  root: Uint8Array;
  cid: string;
  packsTxt: string;
  packs: Map<string, Uint8Array>;
}

async function run(name: string, options: Partial<BuildOptions> = {}): Promise<Output> {
  const dir = join(base, name);
  const built = await buildCatalog({ dataDir, outDir: dir, builtAt: BUILT_AT, segment: TINY, ...options });
  const packs = new Map(readdirSync(join(dir, 'packs')).map((file) => [file, new Uint8Array(readFileSync(join(dir, 'packs', file)))]));
  return { dir, built, root: new Uint8Array(readFileSync(join(dir, 'root.json'))), cid: readFileSync(join(dir, 'root.cid'), 'utf8'), packsTxt: readFileSync(join(dir, 'packs.txt'), 'utf8'), packs };
}

describe('building a catalog', () => {
  let first: Output;
  beforeAll(async () => {
    first = await run('first');
  });

  it('writes the root, its CID, the pack list and the packs, and nothing else', () => {
    expect(readdirSync(first.dir).sort()).toEqual(['packs', 'packs.txt', 'root.cid', 'root.json']);
    expect(first.root).toEqual(first.built.rootBytes);
    expect(first.root.length).toBeLessThanOrEqual(ROOT_MAX_BYTES);
    expect(first.cid).toBe(`${first.built.rootCid}\n`);
    expect(first.built.rootCid).toBe(packCid(packDigest(first.root)));
    expect(decodeRoot(first.root)).toEqual(first.built.root);
  });

  it('names each pack file by the digest of its bytes, and lists them all', () => {
    const listed = first.packsTxt.trimEnd().split('\n');
    expect(first.packsTxt.endsWith('\n')).toBe(true);
    expect(new Set(listed)).toEqual(new Set(first.packs.keys()));
    for (const [file, bytes] of first.packs) {
      expect(packDigest(bytes)).toBe(file);
      expect(bytes.length).toBeLessThanOrEqual(PACK_MAX_BYTES);
    }
    // Segment after segment in the order they were built, each ending with the packs that hold its own pack list.
    let at = 0;
    for (const segment of first.built.segments) {
      const mine = listed.slice(at, at + segment.packs.count);
      expect(mine.slice(mine.length - segment.packs.tail.length)).toEqual(segment.packs.tail);
      at += segment.packs.count;
    }
    expect(at).toBe(listed.length);
  });

  it('makes one segment for each group of collections, largest first, and counts every collection', () => {
    const count = (id: string): number => records.filter((r) => r.collection === id).length;
    const root = first.built.root;
    expect(root.docCount).toBe(records.length);
    expect(root.builtAt).toBe(BUILT_AT);
    expect(root.sequence).toBe(1);
    expect(root.overlay).toBeNull();
    expect(root.collections.map((c) => [c.id, c.count])).toEqual([['alpha', count('alpha')], ['beta', count('beta')], ['gamma', count('gamma')]]);
    expect(root.collections[0]).not.toHaveProperty('file');
    expect(root.segments.map((segment) => segment.docCount)).toEqual([count('alpha') + count('gamma'), count('beta')]);
    expect(root.segments[0]!.collections).toEqual([{ id: 'alpha', count: count('alpha') }, { id: 'gamma', count: count('gamma') }]);
  });

  it('gives the same root and the same packs when built again', async () => {
    const again = await run('again');
    expect(again.root).toEqual(first.root);
    expect(again.cid).toBe(first.cid);
    expect(again.packsTxt).toBe(first.packsTxt);
    expect([...again.packs.keys()].sort()).toEqual([...first.packs.keys()].sort());
  });

  it('gives the same result however little of the catalog is sorted in memory at a time', async () => {
    const small = await run('small-runs', { sortRunBytes: 1 });
    expect(small.cid).toBe(first.cid);
    expect(small.packsTxt).toBe(first.packsTxt);
  });

  it('puts the build time and sequence in the root only, so the packs do not change with them', async () => {
    const later = await run('later', { builtAt: '2026-06-01T00:00:00Z', sequence: 2, previous: first.built.rootCid });
    expect(later.packsTxt).toBe(first.packsTxt);
    expect(later.cid).not.toBe(first.cid);
    expect(later.built.root).toEqual({ ...first.built.root, builtAt: '2026-06-01T00:00:00Z', sequence: 2, previous: first.built.rootCid });
  });

  it('clears out packs left in the folder by an earlier build', async () => {
    const dir = join(base, 'reused');
    mkdirSync(join(dir, 'packs'), { recursive: true });
    writeFileSync(join(dir, 'packs', 'stale'), 'left over');
    const reused = await run('reused');
    expect(reused.packs.has('stale')).toBe(false);
    expect([...reused.packs.keys()].sort()).toEqual([...first.packs.keys()].sort());
  });

  it('can be opened from the folder and finds records by collection and id', async () => {
    const index = openDir(first.dir);
    expect(index.docCount).toBe(records.length);
    const inFirstSegment = orderRecords(records.filter((r) => r.collection !== 'beta'));
    for (let doc = 0; doc < inFirstSegment.length; doc += 17) {
      const record = inFirstSegment[doc]!;
      const hit = await index.byId(record.collection, record.id);
      expect(hit?.record).toEqual(record);
      expect(hit?.doc).toBe(doc);
    }
    const beta = records.find((r) => r.collection === 'beta')!;
    expect((await index.byId('beta', beta.id))?.record.title).toBe(beta.title);
  });
});

describe('catalog config', () => {
  const check = (name: string, catalog: CatalogConfig): (() => CatalogConfig) => {
    const dir = writeData(join(base, name), catalog, []);
    return () => readConfig(dir);
  };

  it('is read back as written when every collection is in exactly one segment', () => {
    expect(readConfig(dataDir)).toEqual(config);
  });

  it('is refused when a segment names a collection that is not listed', () => {
    expect(check('unknown', { ...config, segments: [['alpha', 'gamma'], ['beta', 'delta']] })).toThrow('segment names an unknown collection "delta"');
  });

  it('is refused when a collection is in two segments, or in none', () => {
    expect(check('twice', { ...config, segments: [['alpha', 'gamma'], ['beta', 'alpha']] })).toThrow('a collection is in more than one segment');
    expect(check('unplaced', { ...config, segments: [['alpha'], ['beta']] })).toThrow('collection "gamma" is not in any segment');
  });
});
