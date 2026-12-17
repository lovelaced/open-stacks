// The `overlay` command: turns liveness.ndjson and liveness-summary.json into
// the index's overlay, and rewrites the root to carry it. Segment packs are
// not touched. Running it again on the same files changes nothing.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DirSink, OverlayBuilder, assembleRoot } from '@open-stacks/builder';
import type { LiveEntry, PackSink } from '@open-stacks/builder';
import { decodeRoot, encodeRoot, packCid, packDigest } from '@open-stacks/format';
import type { LiveCounts } from '@open-stacks/format';
import type { Finding } from './decide.ts';
import { LIVENESS_FILE, SUMMARY_FILE, decodeLine, emptyCounts, readLines } from './files.ts';
import type { Summary } from './files.ts';

export interface OverlayOptions {
  /** Build folder holding root.json, packs/, packs.txt and the two liveness files. */
  dir: string;
  /** Build time for the new root, ISO 8601. Default: the time of the check, so the same check always gives the same root. */
  builtAt?: string;
  log?: (line: string) => void;
}

export interface OverlayReport {
  /** CID of the root that was in the folder. */
  before: string;
  /** CID of the root that is in the folder now. The same as `before` when nothing changed. */
  after: string;
  changed: boolean;
  sequence: number;
  /** How the index stands, over every doc: results and docs with none. */
  counts: LiveCounts;
  /** Packs the overlay is made of. */
  packs: number;
  /** Their size in bytes. */
  bytes: number;
  /** Packs added to packs.txt by this run. */
  added: number;
}

function toEntry(finding: Finding): LiveEntry {
  const entry: LiveEntry = { status: finding.status };
  if (finding.providers.length > 0) entry.providers = finding.providers;
  if (finding.lastSeenDays !== undefined) entry.lastSeenDays = finding.lastSeenDays;
  return entry;
}

export function writeOverlay(options: OverlayOptions): OverlayReport {
  const log = options.log ?? (() => undefined);
  const dir = options.dir;
  const rootBytes = new Uint8Array(readFileSync(join(dir, 'root.json')));
  const root = decodeRoot(rootBytes);
  const before = packCid(packDigest(rootBytes));
  const summary = JSON.parse(readFileSync(join(dir, SUMMARY_FILE), 'utf8')) as Summary;

  // Doc numbers in the file count through the segments the check saw. If the
  // index was rebuilt since, they would land on the wrong entries.
  const sameIndex =
    Array.isArray(summary.segments) &&
    summary.segments.length === root.segments.length &&
    summary.segments.every((s, i) => s.id === root.segments[i]!.id && s.docCount === root.segments[i]!.docCount);
  if (!sameIndex) throw new Error(`${LIVENESS_FILE} was made for a different index than the one in ${dir}. Run check again.`);

  const written: string[] = [];
  const packs = new DirSink(join(dir, 'packs'));
  const sink: PackSink = {
    put(digest, bytes) {
      packs.put(digest, bytes);
      written.push(digest);
    },
  };
  const builder = new OverlayBuilder({ sink, asOf: summary.asOf });

  // One pass over the file feeds the segments in turn.
  const lines = readLines(join(dir, LIVENESS_FILE));
  let lineNumber = 0;
  const read = (): { doc: number; finding: Finding } | null => {
    const step = lines.next();
    if (step.done) return null;
    lineNumber++;
    try {
      return decodeLine(step.value);
    } catch (error) {
      throw new Error(`${LIVENESS_FILE} line ${lineNumber}: ${(error as Error).message}`);
    }
  };
  let pending = read();
  let offset = 0;
  const counts = emptyCounts();
  for (const segment of root.segments) {
    const start = offset;
    const end = offset + segment.docCount;
    function* entries(): Generator<[number, LiveEntry]> {
      while (pending && pending.doc < end) {
        yield [pending.doc - start, toEntry(pending.finding)];
        pending = read();
      }
    }
    const here = builder.segment(segment, entries());
    counts.ok += here.ok;
    counts.unreachable += here.unreachable;
    counts.gone += here.gone;
    counts.unknown += here.unknown;
    offset = end;
  }
  if (pending) throw new Error(`${LIVENESS_FILE} line ${lineNumber}: doc ${pending.doc} is past the end of the index`);

  for (const collection of root.collections) {
    const tally = summary.collections?.[collection.id];
    if (tally) builder.collection(collection.id, tally.checked, tally.counts);
  }
  const overlay = builder.finish();

  // Every pack the root names has to be listed for whoever stores the index.
  const listPath = join(dir, 'packs.txt');
  const listed = readFileSync(listPath, 'utf8').split('\n').filter((line) => line !== '');
  const known = new Set(listed);
  const added: string[] = [];
  for (const digest of written) {
    if (known.has(digest)) continue;
    known.add(digest);
    added.push(digest);
  }
  if (added.length > 0) writeFileSync(listPath, [...listed, ...added].join('\n') + '\n');

  const report = { before, counts, packs: overlay.packs.count, bytes: overlay.packs.bytes, added: added.length };
  if (root.overlay && JSON.stringify(root.overlay) === JSON.stringify(overlay)) {
    log(`the overlay is unchanged, so the root stays ${before} (sequence ${root.sequence})`);
    return { ...report, after: before, changed: false, sequence: root.sequence };
  }

  const next = assembleRoot({
    collections: root.collections,
    segments: root.segments,
    overlay,
    builtAt: options.builtAt ?? summary.asOf,
    sequence: root.sequence + 1,
    previous: before,
  });
  const nextBytes = encodeRoot(next);
  const after = packCid(packDigest(nextBytes));
  writeFileSync(join(dir, 'root.json'), nextBytes);
  writeFileSync(join(dir, 'root.cid'), `${after}\n`);
  log(`overlay as of ${summary.asOf}: ${counts.ok} fetchable, ${counts.unreachable} out of a web page's reach, ${counts.gone} gone, ${counts.unknown} unknown`);
  log(`${overlay.packs.count} packs, ${overlay.packs.bytes} bytes; root ${after} (sequence ${next.sequence}) replaces ${before}`);
  return { ...report, after, changed: true, sequence: next.sequence };
}
