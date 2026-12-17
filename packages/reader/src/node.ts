// For tools that run in Node: read an index straight from a build folder
// (`packs/<digest>` and `root.json`). Kept out of the main entry so nothing
// here ends up in the site.

import { closeSync, openSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { decodeRoot, packCid, packDigest, packDigestOf } from '@open-stacks/format';
import { StacksIndex } from './index.ts';
import type { BlockSource } from './source.ts';

export class DirSource implements BlockSource {
  readonly name: string;
  /** CID of the root block in this folder. */
  readonly rootCid: string;
  private readonly dir: string;
  private readonly rootBytes: Uint8Array;

  constructor(dir: string) {
    this.dir = dir;
    this.name = dir;
    this.rootBytes = new Uint8Array(readFileSync(join(dir, 'root.json')));
    this.rootCid = packCid(packDigest(this.rootBytes));
  }

  async range(digest: string, offset: number, length: number): Promise<Uint8Array> {
    const fd = openSync(join(this.dir, 'packs', digest), 'r');
    try {
      const out = new Uint8Array(length);
      const got = readSync(fd, out, 0, length, offset);
      return got === length ? out : out.subarray(0, got);
    } finally {
      closeSync(fd);
    }
  }

  async block(cid: string): Promise<Uint8Array> {
    if (cid === this.rootCid) return this.rootBytes;
    return new Uint8Array(readFileSync(join(this.dir, 'packs', packDigestOf(cid))));
  }
}

/** Open the index in a build folder. */
export function openDir(dir: string): StacksIndex {
  const source = new DirSource(dir);
  return new StacksIndex(source, decodeRoot(new Uint8Array(readFileSync(join(dir, 'root.json')))));
}
