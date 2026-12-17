import * as dagPB from '@ipld/dag-pb';
import fc from 'fast-check';
import { UnixFS } from 'ipfs-unixfs';
import { CID } from 'multiformats/cid';
import { readFile, readdir } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { decodeNode, decodeUnixFs } from '../src/dagpb.ts';
import { FetchError } from '../src/errors.ts';
import { hamtKey, murmur3x64128 } from '../src/hamt.ts';
import type { Dag } from './helpers.ts';
import { buildDag, buildFile, bytesOf, digestOf, sameBytes } from './helpers.ts';

describe('murmur3 x64 128', () => {
  const hash = (text: string): string => {
    const [h1, h2] = murmur3x64128(new TextEncoder().encode(text));
    return h1.toString(16).padStart(16, '0') + h2.toString(16).padStart(16, '0');
  };

  it('matches the published vectors', () => {
    expect(hash('')).toBe('00000000000000000000000000000000');
    expect(hash('hello')).toBe('cbd8a7b341bd9b025b1e906a48ae1d19');
    expect(hash('The quick brown fox jumps over the lazy dog')).toBe('e34bbc7bbc071b6c7a433ca9c49a9347');
  });

  it('reads slot numbers from the top bits down', () => {
    // First 64 bits of the hash of "hello": cb d8 a7 b3 41 bd 9b 02.
    const wide = hamtKey('hello', 256, 0x22);
    expect(wide.prefixLength).toBe(2);
    expect([0, 1, 2, 7].map((d) => wide.prefixAt(d))).toEqual(['CB', 'D8', 'A7', '02']);
    const narrow = hamtKey('hello', 16, 0x22);
    expect(narrow.prefixLength).toBe(1);
    expect([0, 1, 2, 3].map((d) => narrow.prefixAt(d))).toEqual(['C', 'B', 'D', '8']);
    // 5 bits at a time: 11001 01111 01100 ...
    const odd = hamtKey('hello', 32, 0x22);
    expect([0, 1, 2].map((d) => odd.prefixAt(d))).toEqual(['19', '0F', '0C']);
  });

  it('refuses settings it cannot follow', () => {
    const code = (run: () => unknown): string => {
      try {
        run();
      } catch (err) {
        if (err instanceof FetchError) return err.code;
      }
      return 'no error';
    };
    expect(code(() => hamtKey('a', 256, 0x12))).toBe('unsupported');
    expect(code(() => hamtKey('a', 100, 0x22))).toBe('unsupported');
    expect(code(() => hamtKey('a', undefined, 0x22))).toBe('unsupported');
    expect(code(() => hamtKey('a', 256, 0x22).prefixAt(8))).toBe('unsupported');
  });
});

describe('dag-pb and UnixFS decoding', () => {
  const TYPES = ['raw', 'directory', 'file', 'metadata', 'symlink', 'hamt-sharded-directory'];

  /** Checks every dag-pb block in the DAG against the reference decoders. Returns how many were checked. */
  function compare(dag: Dag): number {
    let checked = 0;
    for (const cid of dag.cids) {
      if (CID.parse(cid).code !== 0x70) continue;
      const block = dag.blocks.get(digestOf(cid))!;
      const want = dagPB.decode(block);
      const got = decodeNode(block);
      expect(got.links.map((l) => [l.cid.toString(), l.name, l.tsize])).toEqual(
        want.Links.map((l) => [l.Hash.toString(), l.Name ?? '', l.Tsize]),
      );
      expect(got.data === undefined).toBe(want.Data === undefined);
      if (want.Data && got.data) {
        expect(sameBytes(got.data, want.Data)).toBe(true);
        const wantFs = UnixFS.unmarshal(want.Data);
        const gotFs = decodeUnixFs(got.data);
        expect(TYPES[gotFs.type]).toBe(wantFs.type);
        expect(gotFs.blocksizes).toEqual(wantFs.blockSizes.map(Number));
        expect(gotFs.fanout).toBe(wantFs.fanout === undefined ? undefined : Number(wantFs.fanout));
        // ipfs-unixfs 12 drops hashType when it unmarshals, so this field is checked against the value the spec fixes.
        expect(gotFs.hashType).toBe(wantFs.type === 'hamt-sharded-directory' ? 0x22 : undefined);
        expect(gotFs.data === undefined).toBe(wantFs.data === undefined);
        if (gotFs.data && wantFs.data) expect(sameBytes(gotFs.data, wantFs.data)).toBe(true);
        if (wantFs.type === 'file' || wantFs.type === 'raw') expect(gotFs.filesize ?? 0).toBe(Number(wantFs.fileSize()));
      }
      checked++;
    }
    return checked;
  }

  it('agrees with @ipld/dag-pb and ipfs-unixfs on every block the importer writes', async () => {
    const many = Array.from({ length: 400 }, (_, i) => ({ path: `dir/sub/file-${i}.txt`, content: bytesOf(10 + i, i + 1) }));
    const dags = [
      await buildFile(bytesOf(5000, 1), { chunkSize: 300 }),
      await buildFile(bytesOf(600_000, 2), { cidVersion: 0, rawLeaves: false, chunkSize: 262_144 }),
      await buildFile(bytesOf(9000, 3), { cidVersion: 0, rawLeaves: false, leafType: 'raw', chunkSize: 100, maxChildren: 4 }),
      await buildFile(bytesOf(200 * 64, 4), { chunkSize: 64 }),
      await buildFile(new Uint8Array(0), { cidVersion: 0, rawLeaves: false }),
      await buildDag(many, { wrapWithDirectory: true }),
      await buildDag(many, { wrapWithDirectory: true, shardSplitThresholdBytes: 512 }),
      await buildDag(many, { wrapWithDirectory: true, shardSplitThresholdBytes: 512, cidVersion: 0, rawLeaves: false }),
    ];
    let checked = 0;
    for (const dag of dags) checked += compare(dag);
    expect(checked).toBeGreaterThan(600);
  });

  it('turns any garbage into an "unsupported" error, never anything else', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 300 }), (bytes) => {
        for (const decodeAny of [decodeNode, decodeUnixFs]) {
          try {
            decodeAny(bytes);
          } catch (err) {
            expect(err).toBeInstanceOf(FetchError);
            expect((err as FetchError).code).toBe('unsupported');
          }
        }
      }),
      { numRuns: 2000 },
    );
  });

  it('rejects blocks that are cut short', async () => {
    const dag = await buildFile(bytesOf(5000, 5), { chunkSize: 300 });
    const root = dag.blocks.get(digestOf(dag.root))!;
    for (const cut of [1, 5, 40, root.length - 1]) {
      expect(() => decodeNode(root.subarray(0, cut))).toThrow(FetchError);
    }
  });
});

describe('source files', () => {
  it('use nothing that only exists in Node', async () => {
    const dir = new URL('../src/', import.meta.url);
    const names = (await readdir(dir)).filter((n) => n.endsWith('.ts'));
    expect(names.length).toBeGreaterThan(5);
    for (const name of names) {
      const text = await readFile(new URL(name, dir), 'utf8');
      expect(text, name).not.toMatch(/from 'node:|require\(|\bBuffer\b|\bprocess\.|__dirname/);
      // Relative imports spell out the .ts extension, which Node's type stripping needs.
      for (const [, spec] of text.matchAll(/from '(\.[^']*)'/g)) expect(spec, name).toMatch(/\.ts$/);
    }
  });
});
