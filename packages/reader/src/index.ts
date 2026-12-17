// The index as a browser sees it: open a root, search, look things up.

import {
  LIVE_DOCS_PER_PAGE,
  LIVE_UNKNOWN,
  blake2b256,
  cidKey,
  decodeDirPage,
  decodeDocList,
  decodeLivePage,
  decodeRoot,
  idKey,
  lookupKeyShard,
  packDigestOf,
  parseCid,
  sameContent,
  shardOf,
  toHex,
} from '@open-stacks/format';
import type { IndexRecord, LivePage, LiveStatus, RootManifest, SegmentHeader } from '@open-stacks/format';
import { PageStore } from './pages.ts';
import type { PageStats } from './pages.ts';
import { DEFAULT_LIMITS, matchRecord, parseQuery, recordAt, searchSegment } from './search.ts';
import type { ParsedQuery, QueryFilters, SearchLimits } from './search.ts';
import type { BlockSource } from './source.ts';
import { leafAt, leavesBetween } from './tree.ts';

export * from './source.ts';
export * from './pages.ts';
export * from './search.ts';
export * from './lists.ts';
export * from './tree.ts';
export * from './pointer.ts';
export * from './packs.ts';

export interface SearchOptions extends QueryFilters {
  limit?: number;
  offset?: number;
  /** Treat the last word as still being typed. */
  asYouType?: boolean;
  limits?: Partial<SearchLimits>;
  signal?: AbortSignal;
}

export interface Hit {
  /** Position of the segment in the root. */
  segment: number;
  doc: number;
  score: number;
  record: IndexRecord;
}

export interface SearchResult {
  hits: Hit[];
  /** Matches found. When `complete` is false there are more than this. */
  found: number;
  complete: boolean;
  /** No more than this many entries can match. */
  atMost: number;
  /** What answering cost, in pages downloaded and bytes. */
  cost: PageStats;
}

export interface Liveness {
  status: LiveStatus;
  /** Places that had the file at the last check. */
  providers: string[];
  /** Days between the last sighting and the check, or null when unknown. */
  lastSeenDays: number | null;
  /** When the check ran, or null when there has been none. */
  asOf: string | null;
}

interface Merged {
  segment: number;
  doc: number;
  score: number;
}

/** When the finished words of an as-you-type query match this few entries, read them to complete the last word. */
const READ_TO_COMPLETE = 24;

export class StacksIndex {
  readonly root: RootManifest;
  readonly store: PageStore;
  private readonly removed = new Map<string, Promise<Set<number>>>();

  constructor(source: BlockSource, root: RootManifest, cacheBytes?: number) {
    this.root = root;
    this.store = new PageStore(source, cacheBytes);
  }

  /** Fetch the root block by CID, check it against the CID, and open the index. */
  static async open(source: BlockSource, rootCid: string, signal?: AbortSignal): Promise<StacksIndex> {
    const bytes = await source.block(rootCid, signal);
    if (toHex(blake2b256(bytes)) !== packDigestOf(rootCid)) throw new Error('index root does not match its CID');
    return new StacksIndex(source, decodeRoot(bytes));
  }

  get docCount(): number {
    return this.root.docCount;
  }

  /**
   * Fetch the top of every tree ahead of the first query: each tree's root
   * directory page, and the level under it when that is only a few pages.
   * Worth calling as soon as the page loads, while the visitor is still typing.
   */
  async warmup(signal?: AbortSignal): Promise<void> {
    const trees = this.root.segments.flatMap((s) => [s.terms, s.records, s.keys.tree]);
    await Promise.all(
      trees.map(async (tree) => {
        if (!tree.root || tree.depth === 0) return;
        const top = await this.store.get(tree.root, decodeDirPage, signal);
        if (tree.depth >= 2 && top.refs.length <= 16) {
          await Promise.all(top.refs.map((ref) => this.store.get(ref, decodeDirPage, signal)));
        }
      }),
    );
  }

  private segmentAt(index: number): SegmentHeader {
    const segment = this.root.segments[index];
    if (!segment) throw new Error(`no segment ${index}`);
    return segment;
  }

  /** Docs withdrawn from a segment. Small, so read once and kept. */
  private removedFrom(segment: SegmentHeader, signal?: AbortSignal): Promise<Set<number>> {
    const overlay = this.root.overlay?.segments[segment.id];
    if (!overlay || overlay.removedCount === 0) return Promise.resolve(new Set());
    let known = this.removed.get(segment.id);
    if (!known) {
      known = leavesBetween(this.store, overlay.removed, 0, overlay.removed.count, signal).then(async ({ refs }) => {
        const pages = await Promise.all(refs.map((ref) => this.store.get(ref, decodeDocList, signal)));
        const set = new Set<number>();
        for (const page of pages) for (const doc of page) set.add(doc);
        return set;
      });
      this.removed.set(segment.id, known);
      known.catch(() => this.removed.delete(segment.id));
    }
    return known;
  }

  /** Run a parsed query in every segment that can hold a match, and merge. */
  private async everySegment(
    query: ParsedQuery,
    limits: SearchLimits,
    collection: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ merged: Merged[]; complete: boolean; atMost: number }> {
    const segments = this.root.segments
      .map((segment, index) => ({ segment, index }))
      .filter(({ segment }) => !collection || segment.collections.some((c) => c.id === collection));
    const results = await Promise.all(
      segments.map(async ({ segment, index }) => {
        const [result, removed] = await Promise.all([
          searchSegment(this.store, segment, query, limits, signal),
          this.removedFrom(segment, signal),
        ]);
        return { index, result, removed };
      }),
    );
    const merged: Merged[] = [];
    let complete = true;
    let atMost = 0;
    for (const { index, result, removed } of results) {
      for (const hit of result.hits) if (!removed.has(hit.doc)) merged.push({ segment: index, doc: hit.doc, score: hit.score });
      if (!result.complete) complete = false;
      atMost += result.atMost;
    }
    return { merged, complete, atMost };
  }

  /**
   * For a query whose last word is still being typed and whose other words
   * already narrow things to a handful: read those few entries and keep the ones
   * with a word that starts the right way. This finds rare completions that
   * expanding the prefix by popularity would miss.
   */
  private async completeByReading(query: ParsedQuery, options: SearchOptions, have: Merged[]): Promise<Merged[]> {
    const narrow = await this.everySegment(
      { words: query.words, prefix: null, filters: query.filters },
      { ...DEFAULT_LIMITS, want: READ_TO_COMPLETE + 1 },
      options.collection,
      options.signal,
    );
    if (!narrow.complete || narrow.merged.length > READ_TO_COMPLETE) return [];
    const known = new Set(have.map((m) => `${m.segment}:${m.doc}`));
    const fresh = narrow.merged.filter((m) => !known.has(`${m.segment}:${m.doc}`));
    const records = await Promise.all(fresh.map((m) => this.record(m.segment, m.doc, options.signal)));
    const out: Merged[] = [];
    fresh.forEach((m, i) => {
      const record = records[i];
      const match = record ? matchRecord(record, query) : null;
      if (match) out.push({ ...m, score: match.score });
    });
    return out;
  }

  async search(text: string, options: SearchOptions = {}): Promise<SearchResult> {
    const limit = options.limit ?? 10;
    const offset = options.offset ?? 0;
    const limits: SearchLimits = { ...DEFAULT_LIMITS, ...options.limits };
    limits.want = Math.max(limits.want, offset + limit);
    // Enough title matches to fill the page a few times over, unless the caller says otherwise.
    if (options.limits?.enough === undefined) limits.enough = Math.max(limits.enough, 3 * (offset + limit));
    // Asking for more results is also permission to look further for them.
    const depth = Math.ceil((offset + limit) / 20);
    if (options.limits?.readMax === undefined) limits.readMax *= depth;
    if (options.limits?.chunkBudget === undefined) limits.chunkBudget *= depth;
    const before = { ...this.store.stats };
    const query = parseQuery(text, options, options.asYouType ?? false);

    let merged: Merged[] = [];
    let complete = true;
    let atMost = 0;

    if (query.words.length === 0 && query.prefix === null && query.filters.length === 0) {
      // Nothing asked for: the most prominent entries of each segment.
      const removedSets = await Promise.all(this.root.segments.map((segment) => this.removedFrom(segment, options.signal)));
      this.root.segments.forEach((segment, index) => {
        const removed = removedSets[index]!;
        let doc = 0;
        for (let taken = 0; doc < segment.docCount && taken < offset + limit; doc++) {
          if (removed.has(doc)) continue;
          merged.push({ segment: index, doc, score: 0 });
          taken++;
        }
        atMost += segment.docCount - removed.size;
        if (doc < segment.docCount) complete = false;
      });
    } else {
      ({ merged, complete, atMost } = await this.everySegment(query, limits, options.collection, options.signal));
      if (query.prefix !== null && query.words.length > 0 && merged.length < offset + limit) {
        merged.push(...(await this.completeByReading(query, options, merged)));
      }
    }

    merged.sort((a, b) => b.score - a.score || a.doc - b.doc || a.segment - b.segment);
    const found = merged.length;
    merged = merged.slice(offset, offset + limit);
    const records = await Promise.all(merged.map((m) => this.record(m.segment, m.doc, options.signal)));
    const hits: Hit[] = [];
    merged.forEach((m, i) => {
      const record = records[i];
      if (record) hits.push({ ...m, record });
    });
    const after = this.store.stats;
    return {
      hits,
      found,
      complete,
      atMost: Math.max(atMost, found),
      cost: { fetches: after.fetches - before.fetches, bytes: after.bytes - before.bytes, hits: after.hits - before.hits },
    };
  }

  async record(segmentIndex: number, doc: number, signal?: AbortSignal): Promise<IndexRecord | null> {
    return recordAt(this.store, this.segmentAt(segmentIndex), doc, signal);
  }

  private async byKey(key: number, signal?: AbortSignal): Promise<{ segment: number; doc: number; record: IndexRecord }[]> {
    const found = await Promise.all(
      this.root.segments.map(async (segment, index) => {
        const shard = await leafAt(this.store, segment.keys.tree, shardOf(key, segment.keys.bits), signal);
        if (!shard) return [];
        const raw = await this.store.get(shard, keepRaw, signal);
        const docs = lookupKeyShard(raw, key, segment.keys.bits);
        if (docs.length === 0) return [];
        const removed = await this.removedFrom(segment, signal);
        const kept = docs.filter((doc) => !removed.has(doc));
        const records = await Promise.all(kept.map((doc) => this.record(index, doc, signal)));
        return records.flatMap((record, i) => (record ? [{ segment: index, doc: kept[i]!, record }] : []));
      }),
    );
    return found.flat();
  }

  /** Entries whose file has this content hash. Accepts a CID in any form. */
  async byCid(cidText: string, signal?: AbortSignal): Promise<Hit[]> {
    const cid = parseCid(cidText);
    const found = await this.byKey(cidKey(cid), signal);
    return found
      .filter((f) => f.record.cid !== '' && sameContent(parseCid(f.record.cid), cid))
      .map((f) => ({ ...f, score: 0 }));
  }

  /** The entry with this collection and id, if there is one. */
  async byId(collection: string, id: string, signal?: AbortSignal): Promise<Hit | null> {
    const found = await this.byKey(idKey(collection, id), signal);
    const match = found.find((f) => f.record.collection === collection && f.record.id === id);
    return match ? { ...match, score: 0 } : null;
  }

  /**
   * A whole page of the last check's results, for tools that walk every entry.
   * Page `n` covers docs from `n * LIVE_DOCS_PER_PAGE`. Null when there is none.
   */
  async livenessPage(segmentIndex: number, page: number, signal?: AbortSignal): Promise<LivePage | null> {
    const entry = this.root.overlay?.segments[this.segmentAt(segmentIndex).id];
    if (!entry) return null;
    const ref = await leafAt(this.store, entry.live, page, signal);
    return ref ? this.store.get(ref, decodeLivePage, signal) : null;
  }

  /** What the last check found for an entry's file. */
  async liveness(segmentIndex: number, doc: number, signal?: AbortSignal): Promise<Liveness> {
    const overlay = this.root.overlay;
    const unknown: Liveness = { status: LIVE_UNKNOWN, providers: [], lastSeenDays: null, asOf: overlay?.asOf ?? null };
    const segment = this.segmentAt(segmentIndex);
    const entry = overlay?.segments[segment.id];
    if (!overlay || !entry) return unknown;
    const ref = await leafAt(this.store, entry.live, Math.floor(doc / LIVE_DOCS_PER_PAGE), signal);
    if (!ref) return unknown;
    const page = await this.store.get(ref, decodeLivePage, signal);
    const i = doc % LIVE_DOCS_PER_PAGE;
    if (i >= page.status.length) return unknown;
    const set = overlay.providerSets[page.providerSet[i]!] ?? [];
    const days = page.lastSeenDays[i]!;
    return {
      status: page.status[i] as LiveStatus,
      providers: set.map((p) => overlay.providers[p]).filter((p): p is string => typeof p === 'string'),
      lastSeenDays: days === 255 ? null : days,
      asOf: overlay.asOf,
    };
  }
}

/** Key shards are searched as stored, so the kept value is the raw page. */
function keepRaw(raw: Uint8Array): Uint8Array {
  return raw;
}
