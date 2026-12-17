// Decides which entries a run checks. Nothing here reads the index or the
// network, so it can be tested on its own, and it costs the same whether the
// index holds a thousand entries or a billion: the answer is a few ranges and
// short lists, never a list of every entry.
//
// A run may check `budget` entries. They are spent three ways:
//
//   1. The top: the first entries of each segment, every run. Docs are
//      numbered from most to least prominent, so these are what people see.
//   2. The walk: one slice of everything after the top. The day number picks
//      the slice, so daily runs pass over the whole index in turn and nothing
//      has to remember where the last run stopped.
//   3. A sample: entries picked at random from each collection, so that one
//      run is enough to estimate how much of the collection can be fetched.
//
// When the budget covers every entry, the choice is every entry.

export interface SegmentInfo {
  /** Entries in the segment. */
  docCount: number;
  /** Entries per collection, as the segment's header lists them. */
  collections: { id: string; count: number }[];
}

export interface ChooseOptions {
  /** The index's segments, in the order its root lists them. */
  segments: SegmentInfo[];
  /** Most entries to check in one run. */
  budget: number;
  /** Entries from the front that are checked every run. Default: half the budget. */
  top?: number;
  /** Day of the run, counted from 1970-01-01 UTC. */
  day: number;
  /** Most entries sampled from one collection. Default `SAMPLE_PER_COLLECTION`. */
  perCollection?: number;
}

export interface SegmentChoice {
  /** Docs from 0 up to this number (not included) are checked every run. */
  top: number;
  /** Today's part of the walk: docs from the first number up to the second (not included). */
  slice: [from: number, to: number];
  /**
   * The sample, as positions in each collection's own list of docs in this
   * segment: position 0 is the collection's first doc here. Ascending. Turning
   * a position into a doc number takes the index, see `sample.ts`.
   */
  samples: { collection: string; positions: number[] }[];
}

export interface Choice {
  /** True when the budget covers every entry. */
  all: boolean;
  /** One per segment, in the same order. */
  segments: SegmentChoice[];
  /**
   * How many daily runs the walk takes to pass every entry once. Infinity
   * when the top uses the whole budget and nothing is left for the walk.
   */
  cycleDays: number;
  /** Entries chosen, counting an entry twice when the sample lands on one the top or the walk already has. */
  count: number;
}

/**
 * With 384 entries picked at random, the share that can be fetched is within
 * five points of the true share 19 times out of 20, whatever the collection's size.
 */
export const SAMPLE_PER_COLLECTION = 384;

const MS_PER_DAY = 86_400_000;

/** Days from 1970-01-01 UTC to the day an ISO 8601 time falls on. */
export function dayNumber(iso: string): number {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new Error(`not a time: ${iso}`);
  return Math.floor(ms / MS_PER_DAY);
}

/**
 * Splits `total` across `weights` in proportion: whole numbers that add up to
 * `total`, none above its weight as long as `total` is no more than the sum.
 * What rounding leaves over goes to the largest remainders, earlier ones first.
 */
function proportional(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum === 0 || total <= 0) return weights.map(() => 0);
  // Done in whole numbers: doc counts times budgets can pass what a double holds exactly.
  const products = weights.map((w) => BigInt(total) * BigInt(w));
  const out = products.map((p) => Number(p / BigInt(sum)));
  const remainders = products.map((p, i) => ({ i, r: p % BigInt(sum) }));
  remainders.sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  let left = total - out.reduce((a, b) => a + b, 0);
  for (const { i, r } of remainders) {
    if (left <= 0 || r === 0n) break;
    out[i]!++;
    left--;
  }
  return out;
}

/** A small repeatable random number generator (mulberry32) seeded from a string. */
function seeded(seed: string): () => number {
  // FNV-1a over the seed's characters gives the 32 bits to start from.
  let a = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    a ^= seed.charCodeAt(i);
    a = Math.imul(a, 0x01000193);
  }
  a >>>= 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A whole number from 0 up to `n` (not included). Two draws give 53 random bits, enough for any doc count. */
function below(next: () => number, n: number): number {
  const high = Math.floor(next() * 0x200000);
  const low = Math.floor(next() * 0x100000000);
  return Math.floor(((high * 0x100000000 + low) / 0x20000000000000) * n);
}

/**
 * `k` different numbers from 0 up to `n` (not included), every such set as
 * likely as any other, ascending. Robert Floyd's method: the work grows with
 * `k`, not with `n`.
 */
export function pickDistinct(n: number, k: number, next: () => number): number[] {
  const picked = new Set<number>();
  for (let j = n - k; j < n; j++) {
    const t = below(next, j + 1);
    picked.add(picked.has(t) ? j : t);
  }
  return [...picked].sort((a, b) => a - b);
}

function whole(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be zero or more`);
  return Math.floor(value);
}

export function chooseDocs(options: ChooseOptions): Choice {
  const segments = options.segments;
  const total = segments.reduce((sum, s) => sum + s.docCount, 0);
  const budget = whole(options.budget, 'budget');
  if (!Number.isInteger(options.day)) throw new Error('day must be a whole number');

  if (budget >= total) {
    return {
      all: true,
      segments: segments.map((s) => ({ top: s.docCount, slice: [s.docCount, s.docCount], samples: [] })),
      cycleDays: 1,
      count: total,
    };
  }

  // 1. The top, shared between segments by size.
  const top = Math.min(options.top === undefined ? Math.floor(budget / 2) : whole(options.top, 'top'), budget);
  const tops = proportional(top, segments.map((s) => s.docCount));
  const left = budget - top;

  // 3. The sample, sized before the walk because the walk gets whatever it does
  // not use. It takes at most half of what the top left, so the walk always moves.
  const perCollection = options.perCollection === undefined ? SAMPLE_PER_COLLECTION : whole(options.perCollection, 'perCollection');
  const sizes = new Map<string, number>();
  for (const segment of segments) {
    for (const c of segment.collections) if (c.count > 0) sizes.set(c.id, (sizes.get(c.id) ?? 0) + c.count);
  }
  // Smallest first: a collection too small to use its share leaves the rest to the larger ones.
  const collections = [...sizes].map(([id, count]) => ({ id, count })).sort((a, b) => a.count - b.count || (a.id < b.id ? -1 : 1));
  let sampleLeft = Math.min(collections.length * perCollection, Math.floor(left / 2));
  const samples: SegmentChoice['samples'][] = segments.map(() => []);
  let sampled = 0;
  collections.forEach((collection, i) => {
    const take = Math.min(collection.count, perCollection, Math.floor(sampleLeft / (collections.length - i)));
    sampleLeft -= take;
    sampled += take;
    if (take === 0) return;
    // Positions run through the collection's docs segment by segment, in root order.
    const positions = pickDistinct(collection.count, take, seeded(`${options.day}:${collection.id}`));
    let offset = 0;
    let p = 0;
    segments.forEach((segment, s) => {
      const here = segment.collections.reduce((sum, c) => (c.id === collection.id && c.count > 0 ? sum + c.count : sum), 0);
      const mine: number[] = [];
      while (p < positions.length && positions[p]! < offset + here) mine.push(positions[p++]! - offset);
      if (mine.length > 0) samples[s]!.push({ collection: collection.id, positions: mine });
      offset += here;
    });
  });
  for (const list of samples) list.sort((a, b) => (a.collection < b.collection ? -1 : 1));

  // 2. The walk: everything after each segment's top, laid end to end and cut into equal slices.
  const rest = segments.map((s, i) => s.docCount - tops[i]!);
  const restTotal = rest.reduce((a, b) => a + b, 0);
  const walk = left - sampled;
  const slices: [number, number][] = segments.map((s, i) => [tops[i]!, tops[i]!]);
  let cycleDays = Infinity;
  let walked = 0;
  if (walk > 0 && restTotal > 0) {
    cycleDays = Math.ceil(restTotal / walk);
    const size = Math.ceil(restTotal / cycleDays);
    const turn = ((options.day % cycleDays) + cycleDays) % cycleDays;
    const from = turn * size;
    const to = Math.min(restTotal, from + size);
    walked = to - from;
    let offset = 0;
    segments.forEach((_, i) => {
      const a = Math.max(from, offset);
      const b = Math.min(to, offset + rest[i]!);
      if (a < b) slices[i] = [tops[i]! + a - offset, tops[i]! + b - offset];
      offset += rest[i]!;
    });
  }

  return {
    all: false,
    segments: segments.map((_, i) => ({ top: tops[i]!, slice: slices[i]!, samples: samples[i]! })),
    cycleDays,
    count: tops.reduce((a, b) => a + b, 0) + walked + sampled,
  };
}

export interface ChosenDoc {
  doc: number;
  /** True when the doc is part of the random sample. */
  sampled: boolean;
}

/**
 * The docs of one segment's choice, ascending, each once. `sampleDocs` are the
 * doc numbers the sample positions stand for, ascending and without repeats.
 */
export function* chosenDocs(choice: SegmentChoice, sampleDocs: ArrayLike<number>): Generator<ChosenDoc> {
  let s = 0;
  for (const [from, to] of [[0, choice.top], choice.slice] as const) {
    while (s < sampleDocs.length && sampleDocs[s]! < from) yield { doc: sampleDocs[s++]!, sampled: true };
    for (let doc = from; doc < to; doc++) {
      const sampled = s < sampleDocs.length && sampleDocs[s] === doc;
      if (sampled) s++;
      yield { doc, sampled };
    }
  }
  while (s < sampleDocs.length) yield { doc: sampleDocs[s++]!, sampled: true };
}
