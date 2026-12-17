import { createHash } from 'node:crypto';
import * as dagPb from '@ipld/dag-pb';
import { UnixFS } from 'ipfs-unixfs';
import { CID } from 'multiformats/cid';
import * as Digest from 'multiformats/hashes/digest';
import { describe, expect, it } from 'vitest';
import type { DirEntry } from '../src/blocks.ts';
import {
  blockMatches,
  decodeDirectory,
  decodeSingleBlockFile,
  encodeSingleBlockFile,
  locateMainHtml,
  parseDagPbCid,
  pickMainHtml,
} from '../src/blocks.ts';

function cidOf(bytes: Uint8Array, version: 0 | 1 = 1): CID {
  const digest = Digest.create(0x12, createHash('sha256').update(bytes).digest());
  return version === 0 ? CID.createV0(digest) : CID.createV1(0x70, digest);
}

function directory(entries: { name: string; target: CID; tsize: number }[]): Uint8Array {
  return dagPb.encode(
    dagPb.prepare({
      Data: new UnixFS({ type: 'directory' }).marshal(),
      Links: entries.map((e) => ({ Name: e.name, Hash: e.target, Tsize: e.tsize })),
    }),
  );
}

const page = cidOf(new TextEncoder().encode('made-up page'));
const other = cidOf(new TextEncoder().encode('made-up folder'));

describe('CIDs and hashes', () => {
  it('accepts a block whose hash is in the CID and rejects a changed one', () => {
    const block = encodeSingleBlockFile(new TextEncoder().encode('<rsp stat="ok"/>'));
    const cid = cidOf(block, 0);
    expect(blockMatches(cid, block)).toBe(true);
    const changed = Uint8Array.from(block);
    changed[changed.length - 1]! ^= 1;
    expect(blockMatches(cid, changed)).toBe(false);
  });

  it('parses dag-pb CIDs of both versions and refuses other codecs', () => {
    const block = directory([]);
    expect(parseDagPbCid(cidOf(block, 0).toString()).version).toBe(0);
    expect(parseDagPbCid(cidOf(block, 1).toString()).version).toBe(1);
    const raw = CID.createV1(0x55, cidOf(block).multihash);
    expect(() => parseDagPbCid(raw.toString())).toThrow(/dag-pb/);
    expect(() => parseDagPbCid('not-a-cid')).toThrow();
  });
});

describe('directories', () => {
  it('lists names, CIDs and sizes', () => {
    const block = directory([
      { name: 'images', target: other, tsize: 5000 },
      { name: 'index.html', target: page, tsize: 1234 },
    ]);
    expect(decodeDirectory(block)).toEqual([
      { name: 'images', cid: other.toString(), tsize: 5000 },
      { name: 'index.html', cid: page.toString(), tsize: 1234 },
    ]);
  });

  it('refuses a block that is a file', () => {
    expect(() => decodeDirectory(encodeSingleBlockFile(new Uint8Array(3)))).toThrow(/not a directory/);
  });

  const entry = (name: string): DirEntry => ({ name, cid: page.toString(), tsize: 10 });

  it('prefers index.html, then a lone .html or .htm file', () => {
    expect(pickMainHtml([entry('a.html'), entry('index.html'), entry('images')])?.name).toBe('index.html');
    expect(pickMainHtml([entry('images'), entry('900-h.htm')])?.name).toBe('900-h.htm');
    expect(pickMainHtml([entry('i.html'), entry('ii.html')])).toBeUndefined();
    expect(pickMainHtml([entry('images')])).toBeUndefined();
  });

  it('looks inside a directory that only wraps another', async () => {
    const tree: Record<string, DirEntry[]> = {
      '9 - Ruiz, Ana': [entry('index.html'), entry('images')],
      deep: [entry('deeper')],
      deeper: [entry('deepest')],
    };
    const open = async (e: DirEntry): Promise<DirEntry[] | undefined> => tree[e.name];

    expect(await locateMainHtml([entry('index.html')], open)).toEqual({ path: 'index.html', size: 10 });
    expect(await locateMainHtml([entry('9 - Ruiz, Ana')], open)).toEqual({ path: '9 - Ruiz, Ana/index.html', size: 10 });
    expect(await locateMainHtml([entry('images'), entry('music')], open)).toBeUndefined();
    expect(await locateMainHtml([entry('a-file')], open)).toBeUndefined();
    expect(await locateMainHtml([entry('deep')], open)).toBeUndefined();
    expect(await locateMainHtml([entry('..')], open)).toBeUndefined();
  });
});

describe('single-block files', () => {
  it('gives back the content and can rebuild the block', () => {
    const content = new TextEncoder().encode('<rsp stat="ok"><photo id="1"/></rsp>');
    const block = encodeSingleBlockFile(content);
    expect(Buffer.from(decodeSingleBlockFile(block)).toString()).toBe('<rsp stat="ok"><photo id="1"/></rsp>');
    expect(blockMatches(cidOf(block, 0), encodeSingleBlockFile(decodeSingleBlockFile(block)))).toBe(true);
  });

  it('refuses a directory and a file split over several blocks', () => {
    expect(() => decodeSingleBlockFile(directory([]))).toThrow(/not a file/);
    const split = dagPb.encode(
      dagPb.prepare({
        Data: new UnixFS({ type: 'file', blockSizes: [5n] }).marshal(),
        Links: [{ Name: '', Hash: page, Tsize: 5 }],
      }),
    );
    expect(() => decodeSingleBlockFile(split)).toThrow(/several blocks/);
  });
});
