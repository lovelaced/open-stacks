// Checks a built index's own list of packs against the files on disk:
//   node tools/scale/src/list-packs.ts <out-dir>

import { closeSync, openSync, readFileSync, readSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { decodeRoot } from '@open-stacks/format';
import { PageStore, listPacks } from '@open-stacks/reader';
import type { BlockSource } from '@open-stacks/reader';

const dir = resolve(process.argv[2] ?? 'out');
const source: BlockSource = {
  name: dir,
  async range(digest, offset, length) {
    const fd = openSync(join(dir, 'packs', digest), 'r');
    try {
      const out = new Uint8Array(length);
      readSync(fd, out, 0, length, offset);
      return out;
    } finally {
      closeSync(fd);
    }
  },
  async block() {
    throw new Error('not used');
  },
};
const root = decodeRoot(new Uint8Array(readFileSync(join(dir, 'root.json'))));
const store = new PageStore(source);
const listed = await listPacks(store, root);
const onDisk = readdirSync(join(dir, 'packs'));
const missing = onDisk.filter((d) => !listed.includes(d));
const extra = listed.filter((d) => !onDisk.includes(d));
console.log(`${listed.length} packs listed, ${onDisk.length} on disk, ${missing.length} not listed, ${extra.length} listed but absent; list depth ${root.segments.map((s) => s.packs.list.depth).join(',')}; read ${store.stats.fetches} pages`);
process.exit(missing.length + extra.length === 0 ? 0 : 1);
