// Builds one segment. Records are added in their final order (most prominent
// first); nothing that grows with the size of the corpus is kept in memory
// except one small ref per page.

import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import {
  CHUNK_POSTINGS_MAX,
  DEFAULT_FANOUT,
  WIDE_FANOUT,
  DIGESTS_PER_PAGE,
  FENCE_NONE,
  FENCE_NUMBER,
  FENCE_TERM,
  INLINE_CHUNKS_MAX,
  INLINE_POSTINGS_MAX_BYTES,
  KEY_BITS,
  PAGE_RAW_MAX,
  PAGE_RAW_TARGET,
  PageTooLarge,
  RECORDS_PER_PAGE_MAX,
  RECORD_PAGE_RAW_TARGET,
  TERM_LEAF_RAW_TARGET,
  analyze,
  cidKey,
  encodeDigestPage,
  encodeKeyShard,
  encodePostings,
  encodeRecordPage,
  encodeTermLeaf,
  idKey,
  parseCid,
  recordSize,
  segmentId,
  shardBits,
  shardOf,
  termEntrySize,
} from '@open-stacks/format';
import type { IndexRecord, Ref, SegmentHeader, TermEntry, TermPostings } from '@open-stacks/format';
import { PackWriter } from './packs.ts';
import type { PackSink } from './packs.ts';
import { PostingRuns } from './runs.ts';
import { TreeBuilder } from './tree.ts';

export interface SegmentOptions {
  sink: PackSink;
  /** Scratch folder for sorted runs and key buckets. Emptied when the build finishes. */
  workDir: string;
  /** Directory fanout for the term and record trees. */
  fanout?: number;
  /** Directory fanout for key shards, pack lists and chunk lists. */
  wideFanout?: number;
  packTarget?: number;
  /** Postings held in memory before a run is written to disk. */
  runPostings?: number;
  /** Raw size a term leaf is filled to. */
  leafTarget?: number;
  /** The next four default to the format's constants. Tests shrink them to get deep structures from small inputs. */
  chunkPostings?: number;
  inlineBytes?: number;
  inlineChunks?: number;
  recordsPerPage?: number;
  /** Raw bytes a record page is filled to. */
  recordPageBytes?: number;
}

const KEY_BUCKET_BITS = 8;
const KEY_BUCKETS = 1 << KEY_BUCKET_BITS;
const KEY_PAIR_BYTES = 9;
const KEYS_HELD_MAX = 4_000_000;

/** Collects (key, doc) pairs into 256 buckets by the key's top bits, spilling to disk. */
class KeyBuckets {
  count = 0;
  private readonly dir: string;
  private readonly held: number[][] = Array.from({ length: KEY_BUCKETS }, () => []);
  private heldCount = 0;
  private readonly onDisk = new Set<number>();

  constructor(dir: string) {
    this.dir = dir;
  }

  add(key: number, doc: number): void {
    const bucket = Math.floor(key / 2 ** (KEY_BITS - KEY_BUCKET_BITS));
    this.held[bucket]!.push(key, doc);
    this.count++;
    if (++this.heldCount >= KEYS_HELD_MAX) this.spill();
  }

  private path(bucket: number): string {
    return join(this.dir, `keys-${bucket}.bin`);
  }

  private spill(): void {
    for (let b = 0; b < KEY_BUCKETS; b++) {
      const pairs = this.held[b]!;
      if (pairs.length === 0) continue;
      const buf = new Uint8Array((pairs.length / 2) * KEY_PAIR_BYTES);
      const view = new DataView(buf.buffer);
      for (let i = 0, o = 0; i < pairs.length; i += 2, o += KEY_PAIR_BYTES) {
        const key = pairs[i]!;
        view.setUint8(o, Math.floor(key / 2 ** 32));
        view.setUint32(o + 1, key % 2 ** 32);
        view.setUint32(o + 5, pairs[i + 1]!);
      }
      const fd = openSync(this.path(b), 'a');
      writeSync(fd, buf);
      closeSync(fd);
      this.onDisk.add(b);
      this.held[b] = [];
    }
    this.heldCount = 0;
  }

  /** The bucket's pairs sorted by key, then doc. */
  load(bucket: number): { keys: Float64Array; docs: Uint32Array } {
    const pairs = this.held[bucket]!;
    this.held[bucket] = [];
    let disk: Uint8Array = new Uint8Array();
    if (this.onDisk.has(bucket)) {
      disk = readFileSync(this.path(bucket));
      rmSync(this.path(bucket), { force: true });
    }
    const n = disk.length / KEY_PAIR_BYTES + pairs.length / 2;
    const keys = new Float64Array(n);
    const docs = new Uint32Array(n);
    const view = new DataView(disk.buffer, disk.byteOffset, disk.byteLength);
    let at = 0;
    for (let o = 0; o < disk.length; o += KEY_PAIR_BYTES, at++) {
      keys[at] = view.getUint8(o) * 2 ** 32 + view.getUint32(o + 1);
      docs[at] = view.getUint32(o + 5);
    }
    for (let i = 0; i < pairs.length; i += 2, at++) {
      keys[at] = pairs[i]!;
      docs[at] = pairs[i + 1]!;
    }
    const order = new Uint32Array(n);
    for (let i = 0; i < n; i++) order[i] = i;
    order.sort((a, b) => keys[a]! - keys[b]! || docs[a]! - docs[b]!);
    const sortedKeys = new Float64Array(n);
    const sortedDocs = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      sortedKeys[i] = keys[order[i]!]!;
      sortedDocs[i] = docs[order[i]!]!;
    }
    return { keys: sortedKeys, docs: sortedDocs };
  }
}

export class SegmentBuilder {
  docCount = 0;
  /** Exposed so a build can report bytes per kind of page. */
  readonly writer: PackWriter;
  private readonly fanout: number;
  private readonly wideFanout: number;
  private readonly leafTarget: number;
  private readonly chunkPostings: number;
  private readonly inlineBytes: number;
  private readonly inlineChunks: number;
  private readonly recordsPerPage: number;
  private readonly recordPageBytes: number;
  private readonly workDir: string;
  private readonly runs: PostingRuns;
  private readonly keys: KeyBuckets;
  private readonly recordsTree: TreeBuilder;
  private readonly collections = new Map<string, number>();
  private pending: IndexRecord[] = [];
  private pendingSize = 0;
  private pendingFirst = 0;
  private finished = false;

  constructor(options: SegmentOptions) {
    this.fanout = options.fanout ?? DEFAULT_FANOUT;
    this.wideFanout = options.wideFanout ?? WIDE_FANOUT;
    this.leafTarget = options.leafTarget ?? TERM_LEAF_RAW_TARGET;
    this.chunkPostings = options.chunkPostings ?? CHUNK_POSTINGS_MAX;
    this.inlineBytes = options.inlineBytes ?? INLINE_POSTINGS_MAX_BYTES;
    this.inlineChunks = options.inlineChunks ?? INLINE_CHUNKS_MAX;
    this.recordsPerPage = options.recordsPerPage ?? RECORDS_PER_PAGE_MAX;
    this.recordPageBytes = options.recordPageBytes ?? RECORD_PAGE_RAW_TARGET;
    this.workDir = options.workDir;
    mkdirSync(this.workDir, { recursive: true });
    this.writer = new PackWriter(options.sink, options.packTarget);
    this.runs = new PostingRuns(this.workDir, options.runPostings);
    this.keys = new KeyBuckets(this.workDir);
    this.recordsTree = new TreeBuilder(this.writer, 'dir', FENCE_NUMBER, this.fanout);
  }

  /** Add the next record. Its doc number is its position: call in order of prominence. */
  add(record: IndexRecord): void {
    if (this.finished) throw new Error('segment is already finished');
    const doc = this.docCount++;
    this.collections.set(record.collection, (this.collections.get(record.collection) ?? 0) + 1);

    const terms = analyze(record);
    for (const [term, payload] of terms.words) this.runs.add(term, doc, payload);
    for (const term of terms.filters) this.runs.add(term, doc, -1);

    this.keys.add(idKey(record.collection, record.id), doc);
    if (record.cid !== '') this.keys.add(cidKey(parseCid(record.cid)), doc);

    const size = recordSize(record);
    if (this.pending.length > 0 && this.pendingSize + size > this.recordPageBytes) this.flushRecords();
    if (this.pending.length === 0) this.pendingFirst = doc;
    this.pending.push(record);
    this.pendingSize += size;
    if (this.pending.length >= this.recordsPerPage) this.flushRecords();
  }

  private flushRecords(): void {
    if (this.pending.length === 0) return;
    this.writeRecords(this.pendingFirst, this.pending);
    this.pending = [];
    this.pendingSize = 0;
  }

  /** Store a run of records as one page, or as two halves when a page of large records misses the limit. */
  private writeRecords(first: number, records: IndexRecord[]): void {
    const raw = encodeRecordPage(records);
    try {
      if (raw.length > PAGE_RAW_MAX) throw new PageTooLarge(raw.length);
      this.recordsTree.add(this.writer.append('records', () => raw), first);
    } catch (error) {
      if (!(error instanceof PageTooLarge) || records.length === 1) throw error;
      const half = records.length >>> 1;
      this.writeRecords(first, records.slice(0, half));
      this.writeRecords(first + half, records.slice(half));
    }
  }

  private writeTerms(): { tree: ReturnType<TreeBuilder['finish']>; terms: number } {
    const tree = new TreeBuilder(this.writer, 'dir', FENCE_TERM, this.fanout);
    let leaf: TermEntry[] = [];
    let leafSize = 0;
    let termCount = 0;

    const flushLeaf = (): void => {
      if (leaf.length === 0) return;
      const entries = leaf;
      const ref = this.writer.append('terms', (self) => encodeTermLeaf(entries, self));
      tree.add(ref, entries[0]!.term);
      leaf = [];
      leafSize = 0;
    };

    // State for the term being merged.
    let term = '';
    let hasPayload = false;
    let docs: number[] = [];
    let payload: number[] = [];
    let start = 0;
    let df = 0;
    let chunkFirst: number[] = [];
    let chunkRefs: Ref[] = [];
    // How many postings fit a page for this term, learned from the first chunk that had to shrink.
    let fits = this.chunkPostings;

    /** Write one chunk from the front of the buffer, as many postings as will fit a page. */
    const emitChunk = (): void => {
      const available = docs.length - start;
      let take = Math.min(available, fits);
      for (;;) {
        const raw = encodePostings(docs, hasPayload ? payload : null, start, start + take);
        try {
          if (raw.length > PAGE_RAW_MAX) throw new PageTooLarge(raw.length);
          const ref = this.writer.append('terms', () => raw);
          chunkFirst.push(docs[start]!);
          chunkRefs.push(ref);
          break;
        } catch (error) {
          if (!(error instanceof PageTooLarge) || take <= 1) throw error;
          take = take >>> 1;
          fits = take;
        }
      }
      start += take;
      if (start > 1 << 20) {
        docs = docs.slice(start);
        if (hasPayload) payload = payload.slice(start);
        start = 0;
      }
    };

    this.runs.merge(
      (nextTerm, nextHasPayload) => {
        term = nextTerm;
        hasPayload = nextHasPayload;
        docs = [];
        payload = [];
        start = 0;
        df = 0;
        chunkFirst = [];
        chunkRefs = [];
        fits = this.chunkPostings;
      },
      (piece) => {
        const n = piece.docs.length;
        df += n;
        for (let i = 0; i < n; i++) docs.push(piece.docs[i]!);
        if (hasPayload && piece.payload) for (let i = 0; i < n; i++) payload.push(piece.payload[i]!);
        while (docs.length - start >= fits) emitChunk();
      },
      () => {
        let postings: TermPostings | null = null;
        if (chunkRefs.length === 0 && docs.length <= this.inlineBytes) {
          const block = encodePostings(docs, hasPayload ? payload : null);
          if (block.length <= this.inlineBytes) postings = { mode: 'inline', block };
        }
        if (!postings) {
          while (docs.length - start > 0) emitChunk();
          postings = { mode: 'chunks', firstDocs: chunkFirst, refs: chunkRefs };
        }
        if (postings.mode === 'chunks' && postings.refs.length > this.inlineChunks) {
          // Chunk pages and their directory share the stream, so no pack has to close early.
          const chunkTree = new TreeBuilder(this.writer, 'terms', FENCE_NUMBER, this.wideFanout);
          for (let i = 0; i < postings.refs.length; i++) chunkTree.add(postings.refs[i]!, postings.firstDocs[i]!);
          postings = { mode: 'tree', tree: chunkTree.finish() };
        }
        const entry: TermEntry = { term, df, postings };
        const size = termEntrySize(entry);
        if (leaf.length > 0 && leafSize + size > this.leafTarget) flushLeaf();
        leaf.push(entry);
        leafSize += size;
        termCount++;
      },
    );
    flushLeaf();
    return { tree: tree.finish(['terms']), terms: termCount };
  }

  private writeKeys(): SegmentHeader['keys'] {
    const tree = new TreeBuilder(this.writer, 'dir', FENCE_NONE, this.wideFanout);
    const bits = shardBits(this.keys.count);
    const shards = 2 ** bits;
    let shard = 0;
    let keys: number[] = [];
    let docs: number[] = [];
    const flush = (): void => {
      const k = keys;
      const d = docs;
      tree.add(this.writer.append('keys', () => encodeKeyShard(k, d, bits)));
      keys = [];
      docs = [];
      shard++;
    };
    for (let bucket = 0; bucket < KEY_BUCKETS; bucket++) {
      const loaded = this.keys.load(bucket);
      for (let i = 0; i < loaded.keys.length; i++) {
        const key = loaded.keys[i]!;
        const target = shardOf(key, bits);
        while (shard < target) flush();
        keys.push(key);
        docs.push(loaded.docs[i]!);
      }
    }
    while (shard < shards) flush();
    return { bits, count: this.keys.count, tree: tree.finish(['keys']) };
  }

  finish(): SegmentHeader {
    if (this.finished) throw new Error('segment is already finished');
    this.finished = true;
    this.flushRecords();
    const records = this.recordsTree.finish(['records']);
    const { tree: terms, terms: termCount } = this.writeTerms();
    const keys = this.writeKeys();
    this.writer.closeAll();

    // The list of every pack so far, for whoever has to store or renew them.
    const listed = this.writer.digests.length;
    const list = new TreeBuilder(this.writer, 'packlist', FENCE_NONE, this.wideFanout);
    for (let i = 0; i < listed; i += DIGESTS_PER_PAGE) {
      const page = this.writer.digests.slice(i, i + DIGESTS_PER_PAGE);
      list.add(this.writer.append('packlist', () => encodeDigestPage(page)));
    }
    const listTree = list.finish();
    this.writer.closeAll();
    const tail = this.writer.digests.slice(listed);

    rmSync(this.workDir, { recursive: true, force: true });

    const header: Omit<SegmentHeader, 'id'> = {
      docCount: this.docCount,
      collections: [...this.collections.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([id, count]) => ({ id, count })),
      terms,
      records,
      keys,
      packs: { count: this.writer.digests.length, bytes: this.writer.bytes, list: listTree, tail },
      stats: { terms: termCount, postings: this.runs.postings, pages: this.writer.pages },
    };
    return { id: segmentId(header), ...header };
  }
}
