import * as dagPB from '@ipld/dag-pb';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createFetcher } from '../src/index.ts';
import type { BuildOptions, Dag } from './helpers.ts';
import {
  HINT,
  MockNet,
  buildDag,
  buildFile,
  bytesOf,
  digestOf,
  failure,
  openDirectory,
  openFile,
  readAll,
  sameBytes,
  world,
} from './helpers.ts';

/** Serves the DAG from the hint origin and reads the file back through the fetcher. */
async function roundTrip(content: Uint8Array, options: BuildOptions = {}) {
  const dag = await buildFile(content, options);
  const { net, fetcher } = world();
  net.gateway(HINT, dag);
  const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT] });
  const bytes = await readAll(file.stream());
  return { dag, net, file, bytes };
}

function linkCount(dag: Dag, cid: string): number {
  return dagPB.decode(dag.blocks.get(digestOf(cid))!).Links.length;
}

describe('file layouts', () => {
  it('reads a single raw block (CIDv1, bafkrei)', async () => {
    const content = bytesOf(5000, 1);
    const { dag, file, bytes, net } = await roundTrip(content);
    expect(dag.root.startsWith('bafkrei')).toBe(true);
    expect(dag.blocks.size).toBe(1);
    expect(file.cid).toBe(dag.root);
    expect(file.size).toBe(5000);
    expect(file.blocks).toBe(1);
    expect(sameBytes(bytes, content)).toBe(true);
    expect(net.calls).toHaveLength(1);
    expect(net.calls[0]!.accept).toBe('application/vnd.ipld.raw');
  });

  it('reads a dag-pb root over raw leaves (CIDv1, bafybei)', async () => {
    const content = bytesOf(5500, 2);
    const { dag, file, bytes } = await roundTrip(content, { chunkSize: 1000 });
    expect(dag.root.startsWith('bafybei')).toBe(true);
    expect(dag.blocks.size).toBe(7);
    expect(linkCount(dag, dag.root)).toBe(6);
    expect(dag.cids.filter((c) => c.startsWith('bafkrei'))).toHaveLength(6);
    expect(file.size).toBe(5500);
    expect(file.blocks).toBeUndefined();
    expect(sameBytes(bytes, content)).toBe(true);
  });

  it('reads a CIDv0 file with dag-pb leaves at the real chunk size', async () => {
    const content = bytesOf(600_000, 3);
    const { dag, file, bytes } = await roundTrip(content, { cidVersion: 0, rawLeaves: false, chunkSize: 262_144 });
    expect(dag.root.startsWith('Qm')).toBe(true);
    expect(dag.cids.every((c) => c.startsWith('Qm'))).toBe(true);
    expect(dag.blocks.size).toBe(4);
    // A full 262,144 byte chunk wrapped in dag-pb, as seen in the wild.
    expect(Math.max(...[...dag.blocks.values()].map((b) => b.length))).toBe(262_158);
    expect(file.size).toBe(600_000);
    expect(sameBytes(bytes, content)).toBe(true);
  });

  it('reads a CIDv0 file small enough to sit inside its root block', async () => {
    const content = bytesOf(300, 4);
    const { dag, file, bytes } = await roundTrip(content, { cidVersion: 0, rawLeaves: false });
    expect(dag.root.startsWith('Qm')).toBe(true);
    expect(dag.blocks.size).toBe(1);
    expect(file.size).toBe(300);
    expect(file.blocks).toBe(1);
    expect(sameBytes(bytes, content)).toBe(true);
  });

  it('reads leaves written with the older UnixFS "raw" node type', async () => {
    const content = bytesOf(4000, 5);
    const { file, bytes } = await roundTrip(content, { cidVersion: 0, rawLeaves: false, leafType: 'raw', chunkSize: 512 });
    expect(file.size).toBe(4000);
    expect(sameBytes(bytes, content)).toBe(true);
  });

  it('reads a file with more than 174 links, which adds a level of inner nodes', async () => {
    const content = bytesOf(200 * 256, 6);
    const { dag, file, bytes } = await roundTrip(content, { chunkSize: 256 });
    // 200 leaves do not fit under one node at the default width of 174.
    expect(linkCount(dag, dag.root)).toBe(2);
    expect(dag.blocks.size).toBe(200 + 2 + 1);
    expect(file.size).toBe(200 * 256);
    expect(sameBytes(bytes, content)).toBe(true);
  });

  it('reads the same layout as CIDv0 with dag-pb leaves', async () => {
    const content = bytesOf(180 * 128 + 5, 7);
    const { dag, bytes } = await roundTrip(content, { chunkSize: 128, cidVersion: 0, rawLeaves: false });
    expect(linkCount(dag, dag.root)).toBe(2);
    expect(sameBytes(bytes, content)).toBe(true);
  });

  it('reads a deep tree (four levels of inner nodes)', async () => {
    const content = bytesOf(100 * 64 + 17, 8);
    const { dag, file, bytes } = await roundTrip(content, { chunkSize: 64, maxChildren: 3 });
    expect(dag.blocks.size).toBeGreaterThan(140);
    expect(file.size).toBe(content.length);
    expect(sameBytes(bytes, content)).toBe(true);
  });

  it('reads an empty file', async () => {
    const { file, bytes } = await roundTrip(new Uint8Array(0));
    expect(file.size).toBe(0);
    expect(bytes).toHaveLength(0);
  });

  it('collects to a Blob with the given type', async () => {
    const content = bytesOf(3333, 9);
    const { file } = await roundTrip(content, { chunkSize: 500 });
    const blob = await file.blob('text/html');
    expect(blob.type).toBe('text/html');
    expect(blob.size).toBe(3333);
    expect(sameBytes(new Uint8Array(await blob.arrayBuffer()), content)).toBe(true);
    expect((await file.blob()).type).toBe('');
  });

  it('can be streamed more than once', async () => {
    const content = bytesOf(2500, 10);
    const { file } = await roundTrip(content, { chunkSize: 400 });
    expect(sameBytes(await readAll(file.stream()), content)).toBe(true);
    expect(sameBytes(await readAll(file.stream()), content)).toBe(true);
  });
});

describe('plain directories', () => {
  const files = [
    { path: 'a/b/c.html', content: bytesOf(3000, 11) },
    { path: 'a/b/d.txt', content: bytesOf(10, 12) },
    { path: 'a/e.bin', content: bytesOf(5000, 13) },
    { path: 'top.txt', content: bytesOf(64, 14) },
  ];

  async function served(options: BuildOptions = {}) {
    const dag = await buildDag(files, { wrapWithDirectory: true, chunkSize: 1024, ...options });
    const { net, fetcher } = world();
    net.gateway(HINT, dag);
    return { dag, net, fetcher };
  }

  for (const [label, options] of [
    ['CIDv1', {}],
    ['CIDv0', { cidVersion: 0, rawLeaves: false }],
  ] as const) {
    it(`follows a nested path to a file (${label})`, async () => {
      const { dag, fetcher, net } = await served(options);
      const file = await openFile(fetcher, { cid: dag.root, path: 'a/b/c.html' }, { hints: [HINT] });
      expect(file.cid).toBe(dag.paths.get('a/b/c.html'));
      expect(file.size).toBe(3000);
      // Root, a, b and the file's own root. Nothing of the file body yet.
      expect(net.calls).toHaveLength(4);
      expect(sameBytes(await readAll(file.stream()), files[0]!.content)).toBe(true);
    });
  }

  it('ignores leading, trailing and doubled slashes', async () => {
    const { dag, fetcher } = await served();
    const file = await openFile(fetcher, { cid: dag.root, path: '/a//e.bin/' }, { hints: [HINT] });
    expect(sameBytes(await readAll(file.stream()), files[2]!.content)).toBe(true);
  });

  it('returns a listing when the path ends at a directory, without fetching the entries', async () => {
    const { dag, fetcher, net } = await served();
    const dir = await openDirectory(fetcher, { cid: dag.root, path: 'a/b' }, { hints: [HINT] });
    expect(dir.cid).toBe(dag.paths.get('a/b'));
    expect(dir.sharded).toBe(false);
    expect(dir.complete).toBe(true);
    expect(dir.sources).toEqual([HINT]);
    expect(dir.entries.map((e) => e.name)).toEqual(['c.html', 'd.txt']);
    expect(dir.entries.map((e) => e.cid)).toEqual([dag.paths.get('a/b/c.html'), dag.paths.get('a/b/d.txt')]);
    // d.txt is one raw block, so the size the directory records is exactly the file size.
    expect(dir.entries[1]!.size).toBe(10);
    expect(dir.entries[0]!.size).toBeGreaterThanOrEqual(3000);
    expect(net.calls).toHaveLength(3);

    const listed = [];
    for await (const e of dir.list()) listed.push(e);
    expect(listed).toEqual(dir.entries);
    expect(net.calls).toHaveLength(3);
  });

  it('lists the root when there is no path', async () => {
    const { dag, fetcher } = await served();
    const dir = await openDirectory(fetcher, { cid: dag.root }, { hints: [HINT] });
    expect(dir.entries.map((e) => e.name)).toEqual(['a', 'top.txt']);
  });

  it('reports a missing name as not-found', async () => {
    const { dag, fetcher } = await served();
    const err = await failure(fetcher.open({ cid: dag.root, path: 'a/nope.txt' }, { hints: [HINT] }));
    expect(err.code).toBe('not-found');
    expect(err.message).toContain('nope.txt');
  });

  it('reports a path that goes through a file as not-found', async () => {
    const { dag, fetcher } = await served();
    const err = await failure(fetcher.open({ cid: dag.root, path: 'top.txt/more' }, { hints: [HINT] }));
    expect(err.code).toBe('not-found');
  });
});

describe('HAMT-sharded directories', () => {
  const names = Array.from({ length: 700 }, (_, i) => `book-${i}.html`);
  const contentOf = (i: number): Uint8Array => bytesOf(20 + (i % 9), i + 1);
  const files = names.map((name, i) => ({ path: name, content: contentOf(i) }));

  async function served(options: BuildOptions = {}, prefix = '') {
    const input = files.map((f) => ({ ...f, path: prefix + f.path }));
    const dag = await buildDag(input, { wrapWithDirectory: true, shardSplitThresholdBytes: 1024, ...options });
    const { net, fetcher } = world();
    net.gateway(HINT, dag);
    return { dag, net, fetcher };
  }

  for (const [label, options] of [
    ['fanout 256, CIDv1', {}],
    ['fanout 256, CIDv0', { cidVersion: 0, rawLeaves: false }],
    ['fanout 16', { shardFanoutBits: 4 }],
    ['fanout 32, bits not aligned to hex digits', { shardFanoutBits: 5 }],
  ] as const) {
    it(`finds every entry by name (${label})`, async () => {
      const { dag, fetcher, net } = await served(options);
      const root = await openDirectory(fetcher, { cid: dag.root }, { hints: [HINT] });
      expect(root.sharded).toBe(true);

      let deepest = 0;
      for (let i = 0; i < names.length; i++) {
        const before = net.calls.length;
        const file = await openFile(fetcher, { cid: dag.root, path: names[i]! }, { hints: [HINT] });
        deepest = Math.max(deepest, net.calls.length - before);
        expect(file.cid).toBe(dag.paths.get(names[i]!));
        if (i % 50 === 0) expect(sameBytes(await readAll(file.stream()), contentOf(i))).toBe(true);
      }
      // Root shard, at least one deeper shard, then the file: the lookup went below the first level.
      expect(deepest).toBeGreaterThanOrEqual(3);
      // And it followed the hash instead of searching: never more blocks than levels.
      expect(deepest).toBeLessThanOrEqual(8);
    });
  }

  it('reports a name that is not in the folder as not-found', async () => {
    const { dag, fetcher } = await served();
    for (const name of ['book-700.html', 'nope', 'BOOK-1.HTML', '00']) {
      const err = await failure(fetcher.open({ cid: dag.root, path: name }, { hints: [HINT] }));
      expect(err.code).toBe('not-found');
    }
  });

  it('follows a path through a plain directory into a sharded one', async () => {
    const { dag, fetcher } = await served({}, 'library/shelf/');
    const top = await openDirectory(fetcher, { cid: dag.root }, { hints: [HINT] });
    expect(top.sharded).toBe(false);
    const file = await openFile(fetcher, { cid: dag.root, path: 'library/shelf/book-321.html' }, { hints: [HINT] });
    expect(sameBytes(await readAll(file.stream()), contentOf(321))).toBe(true);
  });

  it('lists what the root block shows, and everything on request', async () => {
    const { dag, fetcher, net } = await served();
    const dir = await openDirectory(fetcher, { cid: dag.root }, { hints: [HINT] });
    expect(dir.sharded).toBe(true);
    expect(dir.complete).toBe(false);
    expect(dir.entries.length).toBeLessThan(names.length);
    for (const e of dir.entries) expect(e.cid).toBe(dag.paths.get(e.name));
    expect(net.calls).toHaveLength(1);

    const listed = new Map<string, string>();
    for await (const e of dir.list()) listed.set(e.name, e.cid);
    expect(listed.size).toBe(names.length);
    for (const name of names) expect(listed.get(name)).toBe(dag.paths.get(name));
    // Only directory blocks were fetched, none of the 700 files.
    const fileDigests = new Set(names.map((n) => digestOf(dag.paths.get(n)!)));
    expect(net.calls.some((c) => fileDigests.has(c.digest))).toBe(false);
  });
});

describe('round trip', () => {
  it('returns the original bytes for any length, chunk size, tree width and concurrency', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 12_000 }),
        fc.integer({ min: 16, max: 4096 }),
        fc.integer({ min: 2, max: 12 }),
        fc.integer({ min: 1, max: 6 }),
        fc.boolean(),
        fc.integer({ min: 1, max: 1_000_000 }),
        async (length, chunkSize, maxChildren, concurrency, v0, seed) => {
          const content = bytesOf(length, seed);
          const dag = await buildFile(content, { chunkSize, maxChildren, ...(v0 ? { cidVersion: 0, rawLeaves: false } : {}) });
          const net = new MockNet().gateway(HINT, dag);
          const fetcher = createFetcher({ fetch: net.fetch, gateways: [], routers: [], concurrency });
          const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT] });
          const bytes = await readAll(file.stream());
          expect(file.size).toBe(length);
          expect(sameBytes(bytes, content)).toBe(true);
          // Every block was needed exactly once, and never more at a time than asked for.
          expect(net.calls).toHaveLength(dag.blocks.size);
          expect(net.maxInFlight).toBeLessThanOrEqual(concurrency);
        },
      ),
      { numRuns: 60 },
    );
  });
});
