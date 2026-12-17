// Answers a query inside one segment.
//
// Docs are numbered from most to least prominent, so the work goes front to
// back: take the rarest term's postings, keep the docs that are also in every
// other list, and stop once there are enough or the fetch budget is spent. What
// that costs depends on how common the words are, not on how big the index is.
//
// Checking a candidate against a long list means downloading a chunk of that
// list. When only a few candidates are left it is cheaper to read their entries
// and check the words there, and those entries are about to be shown anyway.
//
// A narrow query reads everything and its answer is complete. A broad one
// returns the most prominent matches and says the count is a lower bound.

import { FIELD_TITLE, RECORD_PAGE_RAW_TARGET, analyze, decodeRecordPage, decodeTermLeaf, filterTerm, findTerm, lowerBound, tokenize } from '@open-stacks/format';
import type { IndexRecord, Postings, SegmentHeader, TermEntry, TermLeaf } from '@open-stacks/format';
import { StoredList, unionOfFirstChunks } from './lists.ts';
import type { ChunkInfo, PostingList } from './lists.ts';
import type { PageStore } from './pages.ts';
import { leafFor, leavesBetween } from './tree.ts';

export interface QueryFilters {
  collection?: string;
  kind?: string;
  language?: string;
}

export interface ParsedQuery {
  /** Whole words, each of which must match. */
  words: string[];
  /** A last word still being typed: matches any term that starts with it. */
  prefix: string | null;
  /** Filter terms, each of which must match. */
  filters: string[];
}

export function parseQuery(text: string, filters: QueryFilters = {}, asYouType = false): ParsedQuery {
  const tokens = tokenize(text);
  let prefix: string | null = null;
  if (asYouType && tokens.length > 0 && !/\s$/.test(text)) prefix = tokens.pop()!;
  const words = [...new Set(tokens)].filter((w) => w !== prefix);
  const filterTerms: string[] = [];
  if (filters.collection) filterTerms.push(filterTerm('collection', filters.collection));
  if (filters.kind) filterTerms.push(filterTerm('kind', filters.kind));
  if (filters.language) filterTerms.push(filterTerm('language', filters.language));
  return { words, prefix, filters: filterTerms };
}

export interface SegmentHit {
  doc: number;
  /** 3: the title is exactly the query. 2: every word is in the title. 1: some are. 0: none. */
  score: number;
}

export interface SegmentResult {
  hits: SegmentHit[];
  /** True when every match in the segment is in `hits`. */
  complete: boolean;
  /** No more than this many docs can match. */
  atMost: number;
}

export interface SearchLimits {
  /** Stop looking once this many matches are in hand. */
  want: number;
  /** Also stop once this many matches have every word in the title. */
  enough: number;
  /** Most posting chunk pages to download for one query in one segment. */
  chunkBudget: number;
  /** Most terms a word being typed is expanded to. */
  prefixTerms: number;
  /** Most entries to read in order to check words against them. */
  readMax: number;
  /**
   * About how many stored bytes of one list a step may download. Candidates
   * are settled in runs sized to this, most prominent first, and the search
   * stops between runs once it has enough.
   */
  stepBytes: number;
}

export const DEFAULT_LIMITS: SearchLimits = { want: 100, enough: 30, chunkBudget: 32, prefixTerms: 16, readMax: 64, stepBytes: 128 * 1024 };

/** Candidates this few are always checked by reading their entries: it saves a round trip. */
const READ_SMALL = 4;
/**
 * What reading one entry costs when candidates are far apart: its page, and
 * the directory page that says where that page is.
 */
const READ_BYTES = 2 * RECORD_PAGE_RAW_TARGET;
/** Stored size assumed for a chunk whose real size is not known yet. */
const CHUNK_BYTES_GUESS = 24 * 1024;

/** Most driver chunks fetched in one go. */
const BATCH_MAX = 8;
/** Most chunks of the next list asked for ahead of knowing they are needed. */
const PREFETCH_MAX = 12;
/** With the download budget spent, this many leftover candidates are still worth reading one by one. */
const READ_LAST = 8;
/** A word being typed is always checked by reading when the candidates left are within this share of the reading limit. */
const READ_TYPED_SHARE = 4;

/** The entry for a doc, or null when the segment has no such doc. */
export async function recordAt(store: PageStore, segment: SegmentHeader, doc: number, signal?: AbortSignal): Promise<IndexRecord | null> {
  if (doc < 0 || doc >= segment.docCount) return null;
  const at = await leafFor(store, segment.records, doc, signal);
  if (!at) return null;
  const page = await store.get(at.ref, decodeRecordPage, signal);
  return page[doc - (at.fence as number)] ?? null;
}

/** Whether an entry matches a query, and how well. The same rules the index applies, read off the entry itself. */
export function matchRecord(record: IndexRecord, query: ParsedQuery): { score: number } | null {
  const terms = analyze(record);
  let titleHits = 0;
  for (const word of query.words) {
    const payload = terms.words.get(word);
    if (payload === undefined) return null;
    if (payload & FIELD_TITLE) titleHits++;
  }
  if (query.prefix !== null) {
    let any = false;
    let inTitle = false;
    for (const [term, payload] of terms.words) {
      if (!term.startsWith(query.prefix)) continue;
      any = true;
      if (payload & FIELD_TITLE) inTitle = true;
    }
    if (!any) return null;
    if (inTitle) titleHits++;
  }
  for (const filter of query.filters) if (!terms.filters.includes(filter)) return null;
  const wordCount = query.words.length + (query.prefix === null ? 0 : 1);
  if (wordCount > 0 && titleHits >= wordCount) return { score: terms.titleTerms === wordCount ? 3 : 2 };
  return { score: titleHits > 0 ? 1 : 0 };
}

function termLeaf(store: PageStore, segment: SegmentHeader, term: string, signal?: AbortSignal): Promise<TermLeaf | null> {
  return leafFor(store, segment.terms, term, signal).then((at) =>
    at ? store.get(at.ref, decodeTermLeaf, signal) : null,
  );
}

export async function findEntry(store: PageStore, segment: SegmentHeader, term: string, signal?: AbortSignal): Promise<TermEntry | null> {
  const leaf = await termLeaf(store, segment, term, signal);
  return leaf ? findTerm(leaf, term) : null;
}

export interface PrefixTerms {
  entries: TermEntry[];
  /** False when more terms start with the prefix than were taken. */
  all: boolean;
}

/** How many term leaves a word being typed is followed through. */
const PREFIX_LEAVES = 4;
/** Most rare terms a word being typed is expanded to. Their lists come with the leaf, so they cost no download. */
const PREFIX_RARE_MAX = 256;

/**
 * Terms that start with `prefix`. Rare terms carry their list in the leaf, so
 * all of them that were seen take part. Frequent terms each need a download, so
 * only the `max` most frequent do. The word itself, when it is a term, always
 * takes part.
 */
export async function expandPrefix(
  store: PageStore,
  segment: SegmentHeader,
  prefix: string,
  max: number,
  signal?: AbortSignal,
): Promise<PrefixTerms> {
  const at = await leafFor(store, segment.terms, prefix, signal);
  if (!at) return { entries: [], all: true };
  const found: TermEntry[] = [];
  /** True when the leaf ended while its terms still matched. */
  const scan = (leaf: TermLeaf): boolean => {
    for (let i = lowerBound(leaf.terms, prefix); i < leaf.terms.length; i++) {
      if (!leaf.terms[i]!.startsWith(prefix)) return false;
      found.push(leaf.entries[i]!);
    }
    return true;
  };
  let all = true;
  if (scan(await store.get(at.ref, decodeTermLeaf, signal))) {
    // The prefix may run on into the leaves that follow. Take the next few in one go.
    const end = Math.min(segment.terms.count, at.index + PREFIX_LEAVES);
    const span = await leavesBetween(store, segment.terms, at.index + 1, end, signal);
    const wanted = span.refs.filter((_, i) => String(span.fences[i]).startsWith(prefix));
    const leaves = await Promise.all(wanted.map((ref) => store.get(ref, decodeTermLeaf, signal)));
    let ranOn = false;
    for (const leaf of leaves) ranOn = scan(leaf);
    // Still matching at the end of the last leaf looked at, with more leaves after it.
    if (ranOn && wanted.length === span.refs.length && end < segment.terms.count) all = false;
  }
  const byFrequency = (a: TermEntry, b: TermEntry): number => b.df - a.df || (a.term < b.term ? -1 : 1);
  const rare = found.filter((e) => e.postings.mode === 'inline').sort(byFrequency);
  const frequent = found.filter((e) => e.postings.mode !== 'inline').sort(byFrequency);
  if (rare.length > PREFIX_RARE_MAX || frequent.length > max) all = false;
  const entries = [...frequent.slice(0, max), ...rare.slice(0, PREFIX_RARE_MAX)];
  const exact = found.find((e) => e.term === prefix);
  if (exact && !entries.includes(exact)) entries.push(exact);
  return { entries, all };
}

/** Candidates that have survived so far, as parallel columns. */
interface Candidates {
  docs: Uint32Array;
  titleHits: Uint8Array;
  titleTerms: Uint8Array;
  length: number;
}

/** Candidates from consecutive chunks of one list, keeping docs under `below`. */
function gather(chunks: Postings[], below: number): { cand: Candidates; cut: boolean } {
  let total = 0;
  for (const p of chunks) total += p.docs.length;
  const c: Candidates = { docs: new Uint32Array(total), titleHits: new Uint8Array(total), titleTerms: new Uint8Array(total), length: 0 };
  let cut = false;
  for (const p of chunks) {
    for (let i = 0; i < p.docs.length; i++) {
      const doc = p.docs[i]!;
      if (doc >= below) {
        cut = true;
        break;
      }
      const n = c.length++;
      c.docs[n] = doc;
      if (p.payload) {
        c.titleHits[n] = p.payload[i]! & FIELD_TITLE ? 1 : 0;
        c.titleTerms[n] = p.payload[i]! >>> 3;
      }
    }
    if (cut) break;
  }
  return { cand: c, cut };
}

/** Candidates from position `from` up to `to`, sharing the same memory. */
function slice(c: Candidates, from: number, to: number): Candidates {
  return { docs: c.docs.subarray(from, to), titleHits: c.titleHits.subarray(from, to), titleTerms: c.titleTerms.subarray(from, to), length: to - from };
}

/** Of the chunks covering a doc range, the ones that hold at least one candidate's doc number. */
function touched(covering: ChunkInfo[], c: Candidates): ChunkInfo[] {
  const chunks: ChunkInfo[] = [];
  let i = 0;
  for (let k = 0; k < covering.length && i < c.length; k++) {
    const end = k + 1 < covering.length ? covering[k + 1]!.first : Infinity;
    if (c.docs[i]! < end) chunks.push(covering[k]!);
    while (i < c.length && c.docs[i]! < end) i++;
  }
  return chunks;
}

const chunkBytes = (chunk: ChunkInfo): number => (chunk.ref ? chunk.ref[2] : CHUNK_BYTES_GUESS);

/** Keep the candidates that are in `chunks` (ascending, non-overlapping). */
function intersect(c: Candidates, chunks: Postings[]): void {
  let out = 0;
  let i = 0;
  for (const p of chunks) {
    const docs = p.docs;
    let k = 0;
    while (i < c.length && k < docs.length) {
      const a = c.docs[i]!;
      const b = docs[k]!;
      if (a < b) i++;
      else if (a > b) k++;
      else {
        c.docs[out] = a;
        c.titleHits[out] = c.titleHits[i]! + (p.payload && p.payload[k]! & FIELD_TITLE ? 1 : 0);
        c.titleTerms[out] = p.payload ? p.payload[k]! >>> 3 : c.titleTerms[i]!;
        out++;
        i++;
        k++;
      }
    }
  }
  c.length = out;
}

export async function searchSegment(
  store: PageStore,
  segment: SegmentHeader,
  query: ParsedQuery,
  limits: SearchLimits = DEFAULT_LIMITS,
  signal?: AbortSignal,
): Promise<SegmentResult> {
  const none: SegmentResult = { hits: [], complete: true, atMost: 0 };
  let budget = limits.chunkBudget;

  // Find every term's entry at once.
  const [wordEntries, filterEntries, prefixTerms] = await Promise.all([
    Promise.all(query.words.map((w) => findEntry(store, segment, w, signal))),
    Promise.all(query.filters.map((f) => findEntry(store, segment, f, signal))),
    query.prefix === null ? Promise.resolve(null) : expandPrefix(store, segment, query.prefix, limits.prefixTerms, signal),
  ]);
  if (wordEntries.some((e) => e === null) || filterEntries.some((e) => e === null)) return none;
  const prefixEntries = prefixTerms?.entries ?? null;
  if (prefixEntries !== null && prefixEntries.length === 0) return none;

  const lists: PostingList[] = [...wordEntries, ...filterEntries].map((e) => new StoredList(store, e!));

  // The word being typed stands for every term that starts with it. When those
  // are few and their lists are at hand, they are merged and used like any
  // other word. Otherwise the merged list is only a sample (the most frequent
  // terms, the most prominent docs), so it is kept for last: if the other words
  // leave few enough candidates, their entries are read instead, which finds
  // every completion and not just the popular ones.
  const parts = prefixEntries?.map((e) => new StoredList(store, e)) ?? null;
  let typedLoading: Promise<{ list: PostingList; exact: boolean }> | null = null;
  const typed = (): Promise<{ list: PostingList; exact: boolean }> =>
    (typedLoading ??= (async () => {
      budget -= parts!.filter((p) => !p.inMemory).length;
      const merged = await unionOfFirstChunks(parts!, signal);
      return { list: merged.list, exact: prefixTerms!.all && merged.certainBelow === Infinity };
    })());
  /** True while the word being typed still has to be applied to the candidates. */
  let late = false;
  /** True when the word being typed was the only thing to go on and its merged list is a sample. */
  let sampled = false;
  if (parts !== null) {
    if (prefixTerms!.all && parts.length === 1) lists.push(parts[0]!);
    else if (lists.length === 0 || (prefixTerms!.all && parts.every((p) => p.inMemory))) {
      const merged = await typed();
      lists.push(merged.list);
      sampled = !merged.exact;
    } else late = true;
  }
  if (lists.length === 0) return none;

  lists.sort((a, b) => a.df - b.df);
  const driver = lists[0]!;
  // Lists already in memory cost nothing to check against. The rest cost a download per chunk.
  const free = lists.slice(1).filter((l) => l.inMemory);
  const stored = lists.slice(1).filter((l) => !l.inMemory);
  const wordCount = query.words.length + (query.prefix === null ? 0 : 1);
  const coversUpTo = lists.reduce((min, l) => Math.min(min, l.coversUpTo), Infinity);
  const freeLoaded = await Promise.all(free.map(async (l) => l.load((await l.chunkAt(0, signal))!, signal)));

  // A long driver means a scan from the front, which will want the start of every other long list too.
  if (driver.chunkCount > 1) {
    for (const l of stored) {
      l.chunkAt(0, signal)
        .then((c) => (c ? l.load(c, signal) : undefined))
        .catch(() => undefined);
    }
    if (late) typed().catch(() => undefined);
  }

  const hits: SegmentHit[] = [];
  let complete = coversUpTo === Infinity && !sampled;
  let reads = limits.readMax;
  let good = 0;
  let ci = 0;
  let batch = 1;
  // How many bytes of one list a run of candidates may cost. It starts small,
  // so a query with plenty of matches stops early, and grows with how little
  // each run turns up, so a query with few does not take many round trips.
  let allowance = limits.stepBytes;

  while (ci < driver.chunkCount) {
    let take = Math.min(batch, driver.chunkCount - ci);
    if (!driver.inMemory) {
      if (budget <= 0) {
        complete = false;
        break;
      }
      take = Math.min(take, budget);
      budget -= take;
    }
    const infos = await Promise.all(Array.from({ length: take }, (_, i) => driver.chunkAt(ci + i, signal)));
    // The next rarest list will be checked over the same stretch of docs whatever happens, so ask for it in the same round trip.
    const alongside = stored[0];
    if (alongside && driver.chunkCount > 1 && infos[0] && infos[0].first >= 0) {
      const after = ci + take < driver.chunkCount ? await driver.chunkAt(ci + take, signal) : null;
      const upTo = after && after.first > 0 ? after.first - 1 : segment.docCount - 1;
      alongside
        .chunksCovering(infos[0].first, upTo, signal)
        .then((chunks) => {
          // Only as much as the first run of candidates is allowed to use.
          let sum = 0;
          for (const [k, chunk] of chunks.entries()) {
            sum += chunkBytes(chunk);
            if (k >= PREFETCH_MAX || (k > 0 && sum > allowance)) break;
            alongside.load(chunk, signal).catch(() => undefined);
          }
        })
        .catch(() => undefined);
    }
    const loaded = await Promise.all(infos.filter((c): c is ChunkInfo => c !== null).map((c) => driver.load(c, signal)));
    ci += take;
    const { cand, cut: pastCover } = gather(loaded, coversUpTo);
    // Past the point the lists cover, nothing further can be decided.
    let stop = pastCover;
    for (const p of freeLoaded) intersect(cand, [p]);

    // Candidates wait in runs, most prominent first. Each run remembers the
    // lists it has not been checked against yet. A run is narrowed by the
    // cheapest list first. When even that list is too much to download for the
    // whole run, the run is split: the candidates its first chunks cover go on,
    // the rest wait their turn. So a rare word met with a very common one costs
    // what the answer needs and not what the whole common list weighs, and the
    // search can stop between runs once it has enough.
    const queue: { cand: Candidates; remaining: PostingList[] }[] = [{ cand, remaining: stored }];

    const read = async (c: Candidates, n: number): Promise<void> => {
      const docs = Array.from(c.docs.subarray(0, n));
      const records = await Promise.all(docs.map((doc) => recordAt(store, segment, doc, signal)));
      reads -= n;
      records.forEach((record, i) => {
        const match = record ? matchRecord(record, query) : null;
        if (match) hits.push({ doc: docs[i]!, score: match.score });
      });
      // Candidates past the ones read are left undecided.
      if (n < c.length) stop = true;
    };

    while (queue.length > 0 && !stop) {
      const run = queue.shift()!;
      const before = hits.length;
      let byReading = false;
      while (run.cand.length > 0 && run.remaining.length > 0) {
        const c = run.cand;
        const readable = Math.min(c.length, reads);
        const canReadAll = readable === c.length;
        if (canReadAll && c.length <= READ_SMALL) {
          await read(c, readable);
          byReading = true;
          break;
        }
        // For every list still to check: which of its chunks hold a surviving candidate?
        const coverings = await Promise.all(run.remaining.map((l) => l.chunksCovering(c.docs[0]!, c.docs[c.length - 1]!, signal)));
        const steps = coverings.map((covering, li) => {
          const chunks = touched(covering, c);
          return { list: run.remaining[li]!, chunks, bytes: chunks.reduce((sum, chunk) => sum + chunkBytes(chunk), 0) };
        });
        steps.sort((x, y) => x.bytes - y.bytes);
        const cheapest = steps[0]!;
        // Reading every candidate settles the whole query for them, so it wins whenever it costs no more than the next list.
        const readingIsCheaper = canReadAll && readable * READ_BYTES <= cheapest.bytes;
        if (readingIsCheaper || budget <= 0) {
          // Out of budget with many candidates left: reading them one by one would cost more than it finds.
          await read(c, readingIsCheaper ? readable : Math.min(readable, READ_LAST));
          byReading = true;
          break;
        }
        if ((cheapest.bytes > allowance || cheapest.chunks.length > budget) && cheapest.chunks.length > 1) {
          // Too much for one step. Keep the candidates under the chunks that fit, and let the rest wait.
          const most = Math.min(budget, cheapest.chunks.length - 1);
          let keep = 1;
          let sum = chunkBytes(cheapest.chunks[0]!);
          while (keep < most && sum + chunkBytes(cheapest.chunks[keep]!) <= allowance) sum += chunkBytes(cheapest.chunks[keep++]!);
          const boundary = cheapest.chunks[keep]!.first;
          let end = 0;
          while (end < c.length && c.docs[end]! < boundary) end++;
          queue.unshift({ cand: slice(c, end, c.length), remaining: run.remaining });
          run.cand = slice(c, 0, end);
          continue;
        }
        // Take the cheapest list, and with it any others that cost about as little, in one round trip.
        const ceiling = Math.max(2 * cheapest.bytes, 2 * CHUNK_BYTES_GUESS);
        const now: typeof steps = [];
        let spend = 0;
        for (const step of steps) {
          if (step.bytes > ceiling || spend + step.chunks.length > budget) break;
          now.push(step);
          spend += step.chunks.length;
        }
        budget -= spend;
        const fetched = await Promise.all(now.map((step) => Promise.all(step.chunks.map((chunk) => step.list.load(chunk, signal)))));
        for (const chunks of fetched) intersect(c, chunks);
        const done = new Set(now.map((step) => step.list));
        run.remaining = run.remaining.filter((l) => !done.has(l));
      }

      const left = run.cand;
      if (late && !byReading && left.length > 0) {
        // Reading finds every completion of the word being typed. The merged list only knows the popular ones, so read when that costs no more.
        const mergedBytes = typedLoading ? 0 : parts!.filter((part) => !part.inMemory).length * CHUNK_BYTES_GUESS;
        if (left.length <= reads && left.length <= Math.max(limits.readMax / READ_TYPED_SHARE, Math.floor(mergedBytes / READ_BYTES))) {
          await read(left, left.length);
          byReading = true;
        } else {
          const merged = await typed();
          intersect(left, [await merged.list.load((await merged.list.chunkAt(0, signal))!, signal)]);
          if (!merged.exact) complete = false;
        }
      }
      if (!byReading) {
        for (let i = 0; i < left.length; i++) {
          const titleHits = left.titleHits[i]!;
          let score = 0;
          if (wordCount > 0 && titleHits >= wordCount) score = left.titleTerms[i] === wordCount ? 3 : 2;
          else if (titleHits > 0) score = 1;
          hits.push({ doc: left.docs[i]!, score });
        }
      }

      if (stop || queue.length === 0) break;
      good = 0;
      for (const hit of hits) if (hit.score >= 2) good++;
      if (hits.length >= limits.want || good >= limits.enough) {
        stop = true;
        break;
      }
      const gained = hits.length - before;
      allowance = gained === 0 ? 4 * allowance : Math.max(allowance, Math.ceil((1.25 * allowance * (limits.want - hits.length)) / gained));
    }

    if (stop) {
      complete = false;
      break;
    }
    if (ci >= driver.chunkCount) break;
    good = 0;
    for (const hit of hits) if (hit.score >= 2) good++;
    if (hits.length >= limits.want || good >= limits.enough) {
      complete = false;
      break;
    }
    // Size the next fetch by what the chunks so far have yielded.
    const perChunk = hits.length / ci;
    batch = Math.max(1, Math.min(BATCH_MAX, Math.ceil((limits.want - hits.length) / Math.max(perChunk, 0.25))));
  }

  hits.sort((a, b) => b.score - a.score || a.doc - b.doc);
  return { hits, complete, atMost: complete ? hits.length : Math.max(driver.df, hits.length) };
}
