// A made-up catalog of any size, the same every time for a given seed.
//
// Word frequencies follow a Zipf-Mandelbrot curve like real titles do: a few
// words are in a large share of titles, most are rare, and a slice of tokens
// are one-offs (numbers, names, typos). Records come out already in the order
// the index numbers them: shortest titles first, then collection, then id.

import { CID } from 'multiformats/cid';
import * as Digest from 'multiformats/hashes/digest';
import type { IndexRecord, Kind } from '@open-stacks/format';

export interface SynthOptions {
  count: number;
  seed?: number;
  /** Distinct common words to draw titles from. */
  vocabulary?: number;
  /** Share of title tokens that are one-offs. */
  oneOffShare?: number;
}

function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Draws ranks 0..size-1 with probability proportional to 1 / (rank + 1 + q)^s. */
export function zipf(size: number, s: number, q: number): (u: number) => number {
  const e = 1 - s;
  const lo = (1 + q) ** e;
  const hi = (size + 1 + q) ** e;
  return (u) => Math.min(size - 1, Math.max(0, Math.floor((lo + u * (hi - lo)) ** (1 / e) - q - 1)));
}

const CONSONANTS = 'bcdfghjklmnprstvz';
const VOWELS = 'aeiou';
const SYLLABLES: string[] = [];
for (const c of CONSONANTS) for (const v of VOWELS) SYLLABLES.push(c + v);

/** A pronounceable word for a rank. Frequent words come out short, as in real language. */
export function wordFor(rank: number, tag = ''): string {
  let n = rank;
  let out = '';
  do {
    out += SYLLABLES[n % SYLLABLES.length]!;
    n = Math.floor(n / SYLLABLES.length);
  } while (n > 0);
  return tag + out;
}

const TITLE_LENGTH_WEIGHTS = [3, 9, 14, 16, 14, 12, 9, 7, 5, 4, 4, 3];
const COLLECTIONS: { id: string; share: number; kind: Kind; mediaType: string }[] = [
  { id: 'c0-books', share: 0.45, kind: 'book', mediaType: 'application/epub+zip' },
  { id: 'c1-papers', share: 0.25, kind: 'article', mediaType: 'application/pdf' },
  { id: 'c2-images', share: 0.15, kind: 'image', mediaType: 'image/jpeg' },
  { id: 'c3-audio', share: 0.08, kind: 'audio', mediaType: 'audio/flac' },
  { id: 'c4-data', share: 0.05, kind: 'data', mediaType: 'application/zip' },
  { id: 'c5-video', share: 0.02, kind: 'video', mediaType: 'video/webm' },
];
const LANGUAGES = ['en', 'en', 'en', 'en', 'en', 'en', 'es', 'es', 'de', 'fr', 'zh', ''];

export function* synth(options: SynthOptions): Generator<IndexRecord> {
  const rand = mulberry(options.seed ?? 1);
  const vocabulary = options.vocabulary ?? 5_000_000;
  const oneOffShare = options.oneOffShare ?? 0.03;
  const drawWord = zipf(vocabulary, 1.07, 2.7);
  const drawSurname = zipf(3_000_000, 0.9, 5);
  const drawGiven = zipf(300_000, 0.9, 5);
  const totalWeight = TITLE_LENGTH_WEIGHTS.reduce((a, b) => a + b, 0);
  const digest = new Uint8Array(32);
  let made = 0;
  let oneOffs = 0;

  for (let li = 0; li < TITLE_LENGTH_WEIGHTS.length; li++) {
    const length = li + 1;
    for (let ci = 0; ci < COLLECTIONS.length; ci++) {
      const collection = COLLECTIONS[ci]!;
      const last = li === TITLE_LENGTH_WEIGHTS.length - 1 && ci === COLLECTIONS.length - 1;
      const group = last
        ? options.count - made
        : Math.min(options.count - made, Math.round((options.count * TITLE_LENGTH_WEIGHTS[li]! * collection.share) / totalWeight));
      for (let seq = 0; seq < group; seq++) {
        const words: string[] = [];
        for (let w = 0; w < length; w++) {
          words.push(rand() < oneOffShare ? wordFor(oneOffs++, 'x') : wordFor(drawWord(rand())));
        }
        for (let i = 0; i < 32; i++) digest[i] = (rand() * 256) | 0;
        yield {
          collection: collection.id,
          id: `${String(length).padStart(2, '0')}-${String(seq).padStart(9, '0')}`,
          title: words.join(' '),
          creators: rand() < 0.85 ? [`${wordFor(drawSurname(rand()), 'q')}, ${wordFor(drawGiven(rand()), 'y')}`] : [],
          language: LANGUAGES[(rand() * LANGUAGES.length) | 0]!,
          year: rand() < 0.6 ? 1500 + ((rand() * 526) | 0) : 0,
          kind: collection.kind,
          mediaType: collection.mediaType,
          size: (rand() * 5e7) | 0,
          cid: CID.createV1(0x70, Digest.create(0x12, digest)).toString(),
          path: '',
          subjects: [],
          extra: [],
        };
        made++;
      }
    }
  }
}
