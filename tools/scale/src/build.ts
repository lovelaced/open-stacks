// Build a synthetic index of a given size into a folder and report what it is made of.
//
//   node tools/scale/src/build.ts <count> <out-dir> [--pack-kib 512] [--fanout 512]

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DirSink, SegmentBuilder } from '@open-stacks/builder';
import { emptyRoot, encodeRoot } from '@open-stacks/format';
import type { RootManifest } from '@open-stacks/format';
import { synth } from './synth.ts';

const args = process.argv.slice(2);
const count = Number(args[0]);
const outDir = args[1];
if (!Number.isSafeInteger(count) || count <= 0 || !outDir) {
  console.error('usage: node tools/scale/src/build.ts <count> <out-dir> [--pack-kib N] [--fanout N]');
  process.exit(2);
}
const option = (name: string, fallback: number): number => {
  const at = args.indexOf(name);
  return at >= 0 ? Number(args[at + 1]) : fallback;
};
const packTarget = option('--pack-kib', 512) * 1024;
const fanout = option('--fanout', 256);
const wideFanout = option('--wide-fanout', 512);
const leafTarget = option('--leaf-kib', 16) * 1024;
const recordPageBytes = option('--record-kib', 4) * 1024;

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
const started = Date.now();
const builder = new SegmentBuilder({ sink: new DirSink(join(outDir, 'packs')), workDir: join(outDir, 'work'), packTarget, fanout, wideFanout, leafTarget, recordPageBytes });

let lastLog = started;
for (const record of synth({ count })) {
  builder.add(record);
  if (builder.docCount % 250_000 === 0 && Date.now() - lastLog > 15_000) {
    lastLog = Date.now();
    const rate = builder.docCount / ((lastLog - started) / 1000);
    console.error(`  added ${builder.docCount.toLocaleString('en-US')} (${Math.round(rate).toLocaleString('en-US')}/s, heap ${Math.round(process.memoryUsage().heapUsed / 2 ** 20)} MiB)`);
  }
}
const added = Date.now();
console.error(`  all records added in ${((added - started) / 1000).toFixed(0)} s, merging`);
const header = builder.finish();
const finished = Date.now();

const root: RootManifest = { ...emptyRoot('2026-01-01T00:00:00Z'), sequence: 1, docCount: header.docCount, segments: [header] };
const rootBytes = encodeRoot(root);
writeFileSync(join(outDir, 'root.json'), rootBytes);

const streams = Object.fromEntries(
  [...builder.writer.byStream].map(([name, t]) => [name, { pages: t.pages, bytes: t.bytes, bytesPerRecord: +(t.bytes / count).toFixed(2) }]),
);
const report = {
  records: count,
  packTarget,
  fanout,
  wideFanout,
  leafTarget,
  recordPageBytes,
  seconds: { add: (added - started) / 1000, merge: (finished - added) / 1000, total: (finished - started) / 1000 },
  recordsPerSecond: Math.round(count / ((finished - started) / 1000)),
  peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024),
  bytes: header.packs.bytes,
  bytesPerRecord: +(header.packs.bytes / count).toFixed(2),
  packs: header.packs.count,
  pages: header.stats.pages,
  terms: header.stats.terms,
  postings: header.stats.postings,
  postingsPerRecord: +(header.stats.postings / count).toFixed(2),
  depth: { terms: header.terms.depth, records: header.records.depth, keys: header.keys.tree.depth, packList: header.packs.list.depth },
  leaves: { terms: header.terms.count, records: header.records.count, keyShards: header.keys.tree.count },
  rootBytes: rootBytes.length,
  streams,
};
writeFileSync(join(outDir, 'build-report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
