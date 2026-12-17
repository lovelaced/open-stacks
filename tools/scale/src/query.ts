// Ask a built index a question from the command line, reading packs from disk:
//   node tools/scale/src/query.ts <out-dir> "words" [--collection id] [--kind k] [--language l] [--type] [--limit 10]
//   node tools/scale/src/query.ts <out-dir> --cid <cid>

import { closeSync, openSync, readFileSync, readSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { packCid, packDigest, packDigestOf } from '@open-stacks/format';
import { StacksIndex } from '@open-stacks/reader';
import type { BlockSource } from '@open-stacks/reader';

const dir = resolve(process.argv[2] ?? 'out');
const args = process.argv.slice(3);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const valued = new Set(['collection', 'kind', 'language', 'limit', 'cid']);
const words = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1]!.startsWith('--') && valued.has(args[i - 1]!.slice(2)))).join(' ');

const rootBytes = new Uint8Array(readFileSync(join(dir, 'root.json')));
const rootCid = packCid(packDigest(rootBytes));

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
  async block(cid) {
    if (cid === rootCid) return rootBytes;
    return new Uint8Array(readFileSync(join(dir, 'packs', packDigestOf(cid))));
  },
};

const index = await StacksIndex.open(source, rootCid);
await index.warmup();
const cid = flag('cid');
if (cid) {
  for (const hit of await index.byCid(cid)) console.log(JSON.stringify(hit.record));
} else {
  const filters = { collection: flag('collection'), kind: flag('kind'), language: flag('language') };
  const result = await index.search(words, {
    limit: Number(flag('limit') ?? 10),
    asYouType: args.includes('--type'),
    ...Object.fromEntries(Object.entries(filters).filter(([, v]) => v !== undefined)),
  });
  const { hits, ...rest } = result;
  console.log(JSON.stringify(rest));
  for (const hit of hits) {
    const r = hit.record;
    console.log(`${hit.score}  ${r.collection}/${r.id}  ${r.title}  [${r.creators.join('; ')}]  ${r.cid}${r.path ? '/' + r.path : ''}`);
  }
}
