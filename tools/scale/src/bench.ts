// Measure what queries cost against a built index, the way a browser would run
// them: over HTTP with byte-range reads, every page checked, with a fixed delay
// added to each request to stand in for a real network.
//
//   node tools/scale/src/bench.ts <index-dir> [--rtt 60] [--queries 30] [--seed 1]

import { closeSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { decodeRoot, packDigestOf, tokenize } from '@open-stacks/format';
import type { IndexRecord, RootManifest } from '@open-stacks/format';
import { GatewaySource, StacksIndex } from '@open-stacks/reader';
import type { SearchResult } from '@open-stacks/reader';
import { wordFor } from './synth.ts';

const args = process.argv.slice(2);
const dir = args[0];
if (!dir) {
  console.error('usage: node tools/scale/src/bench.ts <index-dir> [--rtt ms] [--queries n] [--seed n]');
  process.exit(2);
}
const option = (name: string, fallback: number): number => {
  const at = args.indexOf(name);
  return at >= 0 ? Number(args[at + 1]) : fallback;
};
const rtt = option('--rtt', 60);
const perClass = option('--queries', 30);
let seed = option('--seed', 1);
const rand = (): number => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// A minimal gateway: /ipfs/<cid> with Range support, answering after `rtt` ms.
let requests = 0;
let delay = 0;
const server = createServer((req, res) => {
  const match = /^\/ipfs\/([a-z0-9]+)/.exec(req.url ?? '');
  const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
  if (!match) {
    res.writeHead(404).end();
    return;
  }
  requests++;
  setTimeout(() => {
    try {
      const path = join(dir, 'packs', packDigestOf(match[1]!));
      const size = statSync(path).size;
      const first = range ? Number(range[1]) : 0;
      const last = range ? Math.min(Number(range[2]), size - 1) : size - 1;
      const buf = Buffer.alloc(last - first + 1);
      const fd = openSync(path, 'r');
      readSync(fd, buf, 0, buf.length, first);
      closeSync(fd);
      res.writeHead(range ? 206 : 200, { 'content-length': buf.length, 'content-range': `bytes ${first}-${last}/${size}` }).end(buf);
    } catch {
      res.writeHead(404).end();
    }
  }, delay);
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const root: RootManifest = decodeRoot(readFileSync(join(dir, 'root.json')));
const segment = root.segments[0]!;
const open = (): StacksIndex => new StacksIndex(new GatewaySource(origin), root);

// Sample real entries to make queries from. Not counted.
const setup = open();
const samples: { doc: number; record: IndexRecord; words: string[] }[] = [];
while (samples.length < perClass * 4) {
  const doc = Math.floor(rand() * segment.docCount);
  const record = await setup.record(0, doc);
  if (!record) continue;
  samples.push({ doc, record, words: [...new Set(tokenize(record.title))] });
}
// In this catalog a word's length tracks how rare it is.
const rarest = (words: string[], n: number): string[] => [...words].sort((a, b) => b.length - a.length || (a < b ? -1 : 1)).slice(0, n);
const commonest = (words: string[]): string => [...words].sort((a, b) => a.length - b.length || (a < b ? -1 : 1))[0]!;
const long = samples.filter((s) => s.words.length >= 3);
const pick = <T>(list: T[], i: number): T => list[i % list.length]!;
const common = (): string => wordFor(Math.floor(rand() * 30));

interface Case {
  run: (index: StacksIndex) => Promise<SearchResult | { hits: { doc: number }[] }>;
  /** The same query asking for many more results, to tell "not on the first page" from "not found". */
  all?: (index: StacksIndex) => Promise<{ doc: number }[]>;
  /** Doc that should be in the answer, when there is one. */
  expect?: number;
}

const classes: Record<string, (i: number) => Case> = {
  'exact title': (i) => {
    const s = pick(long, i);
    return { run: (x) => x.search(s.record.title), all: async (x) => (await x.search(s.record.title, { limit: 5000 })).hits, expect: s.doc };
  },
  'two rare words': (i) => {
    const s = pick(long, i);
    const q = rarest(s.words, 2).join(' ');
    return { run: (x) => x.search(q), all: async (x) => (await x.search(q, { limit: 5000 })).hits, expect: s.doc };
  },
  'title word and author': (i) => {
    const withAuthor = long.filter((s) => s.record.creators.length > 0);
    const s = pick(withAuthor, i);
    const surname = tokenize(s.record.creators[0]!)[0]!;
    const q = `${rarest(s.words, 1)[0]} ${surname}`;
    return { run: (x) => x.search(q), all: async (x) => (await x.search(q, { limit: 5000 })).hits, expect: s.doc };
  },
  'common and rare word': (i) => {
    const s = pick(long, i);
    const q = `${commonest(s.words)} ${rarest(s.words, 1)[0]}`;
    return { run: (x) => x.search(q), all: async (x) => (await x.search(q, { limit: 5000 })).hits, expect: s.doc };
  },
  'two common words': () => {
    const q = `${common()} ${common()}`;
    return { run: (x) => x.search(q) };
  },
  'three common words': () => {
    const q = `${common()} ${common()} ${common()}`;
    return { run: (x) => x.search(q) };
  },
  'one common word': () => {
    const q = common();
    return { run: (x) => x.search(q) };
  },
  'common word in a small collection': () => {
    const q = common();
    return { run: (x) => x.search(q, { collection: 'c5-video' }) };
  },
  'browse by collection and language': () => ({ run: (x) => x.search('', { collection: 'c4-data', language: 'es' }) }),
  'as you type': (i) => {
    const s = pick(long, i);
    const words = rarest(s.words, 2);
    const q = `${words[0]} ${words[1]!.slice(0, 3)}`;
    return { run: (x) => x.search(q, { asYouType: true }), all: async (x) => (await x.search(q, { asYouType: true, limit: 5000 })).hits, expect: s.doc };
  },
  'second page of a common word': () => {
    const q = common();
    return { run: (x) => x.search(q, { offset: 10 }) };
  },
  'look up by CID': (i) => {
    const s = pick(samples, i);
    return { run: async (x) => ({ hits: await x.byCid(s.record.cid) }), expect: s.doc };
  },
  'look up by collection and id': (i) => {
    const s = pick(samples, i);
    return {
      run: async (x) => {
        const hit = await x.byId(s.record.collection, s.record.id);
        return { hits: hit ? [hit] : [] };
      },
      expect: s.doc,
    };
  },
};

const quantile = (values: number[], q: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
};

interface Row {
  class: string;
  queries: number;
  /** Of the queries with a known answer: how many had it on the first page, and how many had it at all. */
  foundAnywhere: string;
  coldFetches: { median: number; p90: number; max: number };
  coldKiB: { median: number; p90: number; max: number };
  coldRounds: { median: number; p90: number };
  warmFetches: { median: number; p90: number };
  warmKiB: { median: number; p90: number };
  found: string;
  complete: string;
}

const rows: Row[] = [];
const session = open();
delay = rtt;

// What a visitor downloads before the first query: the top of each tree.
const startup = open();
const startedAt = performance.now();
await startup.warmup();
const startupCost = { pages: startup.store.stats.fetches, kib: Math.round(startup.store.stats.bytes / 1024), rounds: rtt > 0 ? Math.round((performance.now() - startedAt) / rtt) : 0 };
await session.warmup();

for (const [name, make] of Object.entries(classes)) {
  const cold = { fetches: [] as number[], kib: [] as number[], rounds: [] as number[] };
  const warm = { fetches: [] as number[], kib: [] as number[] };
  let expected = 0;
  let found = 0;
  let foundAnywhere = 0;
  let complete = 0;
  let withCompleteness = 0;
  for (let i = 0; i < perClass; i++) {
    const c = make(i);
    // Cold: a visitor's first query, with only the startup pages in memory.
    const fresh = open();
    await fresh.warmup();
    fresh.store.resetStats();
    const before = requests;
    const t0 = performance.now();
    const result = await c.run(fresh);
    const elapsed = performance.now() - t0;
    cold.fetches.push(requests - before);
    cold.kib.push(fresh.store.stats.bytes / 1024);
    cold.rounds.push(rtt > 0 ? Math.round(elapsed / rtt) : 0);
    if (c.expect !== undefined) {
      expected++;
      if (result.hits.some((h) => h.doc === c.expect)) {
        found++;
        foundAnywhere++;
      } else if (c.all && (await c.all(fresh)).some((h) => h.doc === c.expect)) foundAnywhere++;
    }
    if ('complete' in result) {
      withCompleteness++;
      if (result.complete) complete++;
    }
    // Warm: the same query later in a session that has run the others.
    const b = { ...session.store.stats };
    await c.run(session);
    warm.fetches.push(session.store.stats.fetches - b.fetches);
    warm.kib.push((session.store.stats.bytes - b.bytes) / 1024);
  }
  rows.push({
    class: name,
    queries: perClass,
    coldFetches: { median: quantile(cold.fetches, 0.5), p90: quantile(cold.fetches, 0.9), max: Math.max(...cold.fetches) },
    coldKiB: { median: Math.round(quantile(cold.kib, 0.5)), p90: Math.round(quantile(cold.kib, 0.9)), max: Math.round(Math.max(...cold.kib)) },
    coldRounds: { median: quantile(cold.rounds, 0.5), p90: quantile(cold.rounds, 0.9) },
    warmFetches: { median: quantile(warm.fetches, 0.5), p90: quantile(warm.fetches, 0.9) },
    warmKiB: { median: Math.round(quantile(warm.kib, 0.5)), p90: Math.round(quantile(warm.kib, 0.9)) },
    found: expected > 0 ? `${found}/${expected}` : '',
    foundAnywhere: expected > 0 ? `${foundAnywhere}/${expected}` : '',
    complete: withCompleteness > 0 ? `${complete}/${withCompleteness}` : '',
  });
}
server.close();

const report = { records: segment.docCount, rttMs: rtt, queriesPerClass: perClass, startup: startupCost, rows };
writeFileSync(join(dir, 'bench-report.json'), JSON.stringify(report, null, 2));

const pad = (v: string | number, n: number): string => String(v).padStart(n);
console.log(`${segment.docCount.toLocaleString('en-US')} entries, ${rtt} ms added per request, ${perClass} queries per row`);
console.log(`startup: ${startupCost.pages} pages, ${startupCost.kib} KiB, ${startupCost.rounds} rounds`);
console.log(`${'query'.padEnd(36)}${pad('cold pages', 12)}${pad('cold KiB', 12)}${pad('rounds', 8)}${pad('warm pages', 12)}${pad('warm KiB', 10)}${pad('page 1', 8)}${pad('at all', 8)}${pad('complete', 10)}`);
console.log(`${''.padEnd(36)}${pad('med/p90/max', 12)}${pad('med/p90/max', 12)}${pad('med/p90', 8)}${pad('med/p90', 12)}${pad('med/p90', 10)}`);
for (const r of rows) {
  console.log(
    `${r.class.padEnd(36)}${pad(`${r.coldFetches.median}/${r.coldFetches.p90}/${r.coldFetches.max}`, 12)}${pad(`${r.coldKiB.median}/${r.coldKiB.p90}/${r.coldKiB.max}`, 12)}${pad(`${r.coldRounds.median}/${r.coldRounds.p90}`, 8)}${pad(`${r.warmFetches.median}/${r.warmFetches.p90}`, 12)}${pad(`${r.warmKiB.median}/${r.warmKiB.p90}`, 10)}${pad(r.found, 8)}${pad(r.foundAnywhere, 8)}${pad(r.complete, 10)}`,
  );
}

// Lookups by address or id, and a search for an exact title, must find their
// entry every time. Anything less is a bug in the index, whatever its size.
const mustFind = ['look up by CID', 'look up by collection and id', 'exact title'];
const broken = rows.filter((r) => mustFind.includes(r.class) && r.foundAnywhere !== `${r.queries}/${r.queries}`);
if (broken.length > 0) {
  console.error(`not every entry was found: ${broken.map((r) => `${r.class} ${r.foundAnywhere}`).join(', ')}`);
  process.exit(1);
}
