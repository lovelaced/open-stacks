// Builds the whole index from the catalog files under data/: one segment per
// group named in data/index.json, then the root that lists them.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ENCODER_ID, FORMAT_VERSION, encodeRoot, packCid, packDigest } from '@open-stacks/format';
import type { CollectionInfo, OverlayHeader, RootManifest, SegmentHeader } from '@open-stacks/format';
import { orderRecordFiles } from './order.ts';
import { DirSink } from './packs.ts';
import { SegmentBuilder } from './segment.ts';
import type { SegmentOptions } from './segment.ts';

export interface CatalogConfig {
  collections: (Omit<CollectionInfo, 'count'> & { file: string })[];
  /** Collection ids grouped into segments. */
  segments: string[][];
}

export interface BuiltIndex {
  root: RootManifest;
  rootBytes: Uint8Array;
  /** The CID the root block has on Bulletin. */
  rootCid: string;
  segments: SegmentHeader[];
}

export function readConfig(dataDir: string): CatalogConfig {
  const config = JSON.parse(readFileSync(join(dataDir, 'index.json'), 'utf8')) as CatalogConfig;
  const ids = new Set(config.collections.map((c) => c.id));
  for (const id of config.segments.flat()) if (!ids.has(id)) throw new Error(`segment names an unknown collection "${id}"`);
  const placed = config.segments.flat();
  if (new Set(placed).size !== placed.length) throw new Error('a collection is in more than one segment');
  for (const id of ids) if (!placed.includes(id)) throw new Error(`collection "${id}" is not in any segment`);
  return config;
}

/** Put a root together. The result depends only on its inputs, so an unchanged index gives an unchanged root. */
export function assembleRoot(parts: {
  collections: CollectionInfo[];
  segments: SegmentHeader[];
  overlay: OverlayHeader | null;
  builtAt: string;
  sequence: number;
  previous?: string;
}): RootManifest {
  const segments = [...parts.segments].sort((a, b) => b.docCount - a.docCount || (a.id < b.id ? -1 : 1));
  return {
    type: 'open-stacks-root',
    format: FORMAT_VERSION,
    encoder: ENCODER_ID,
    sequence: parts.sequence,
    builtAt: parts.builtAt,
    ...(parts.previous ? { previous: parts.previous } : {}),
    docCount: segments.reduce((sum, s) => sum + s.docCount, 0),
    collections: parts.collections,
    segments,
    overlay: parts.overlay,
  };
}

export interface BuildOptions {
  dataDir: string;
  outDir: string;
  builtAt: string;
  sequence?: number;
  previous?: string;
  overlay?: OverlayHeader | null;
  /** About how many bytes of catalog are sorted in memory at a time. The result does not depend on it. */
  sortRunBytes?: number;
  /** Page sizes and fan-out, for experiments. Leave out to get the format's defaults. */
  segment?: Partial<Omit<SegmentOptions, 'sink' | 'workDir'>>;
  log?: (line: string) => void;
}

/**
 * Build every segment into `<outDir>/packs` and write the root next to them:
 * `root.json` (the root block's exact bytes), `root.cid`, and `packs.txt` with
 * one pack digest per line, in the order they were written, for whoever stores them.
 */
export async function buildCatalog(options: BuildOptions): Promise<BuiltIndex> {
  const log = options.log ?? (() => undefined);
  const config = readConfig(options.dataDir);
  const packsDir = join(options.outDir, 'packs');
  rmSync(packsDir, { recursive: true, force: true });
  mkdirSync(packsDir, { recursive: true });
  const sink = new DirSink(packsDir);
  const counts = new Map<string, number>();
  const segments: SegmentHeader[] = [];
  const packs: string[] = [];

  for (const [i, group] of config.segments.entries()) {
    const workDir = join(options.outDir, `work-${i}`);
    const inputs = group.map((id) => ({ path: join(options.dataDir, config.collections.find((c) => c.id === id)!.file), collection: id }));
    for (const id of group) counts.set(id, 0);
    const builder = new SegmentBuilder({ sink, workDir, ...options.segment });
    const ordered = orderRecordFiles(inputs, {
      workDir,
      ...(options.sortRunBytes === undefined ? {} : { runBytes: options.sortRunBytes }),
      onRecord: (id) => counts.set(id, counts.get(id)! + 1),
    });
    for await (const record of ordered) builder.add(record);
    const header = builder.finish();
    segments.push(header);
    packs.push(...builder.writer.digests);
    log(`segment ${header.id}: ${header.docCount} entries from ${group.join(', ')}, ${header.packs.count} packs, ${header.packs.bytes} bytes`);
    const parts = [...builder.writer.byStream].map(([stream, t]) => `${stream} ${(t.bytes / header.docCount).toFixed(1)}`);
    log(`  bytes per entry by kind of page: ${parts.join(', ')}`);
  }

  const collections: CollectionInfo[] = config.collections.map(({ file: _file, ...info }) => ({ ...info, count: counts.get(info.id) ?? 0 }));
  const root = assembleRoot({
    collections,
    segments,
    overlay: options.overlay ?? null,
    builtAt: options.builtAt,
    sequence: options.sequence ?? 1,
    ...(options.previous ? { previous: options.previous } : {}),
  });
  const rootBytes = encodeRoot(root);
  const rootCid = packCid(packDigest(rootBytes));
  writeFileSync(join(options.outDir, 'root.json'), rootBytes);
  writeFileSync(join(options.outDir, 'root.cid'), `${rootCid}\n`);
  writeFileSync(join(options.outDir, 'packs.txt'), packs.join('\n') + '\n');
  log(`root ${rootCid}: ${root.docCount} entries, ${rootBytes.length} bytes`);
  return { root, rootBytes, rootCid, segments };
}
