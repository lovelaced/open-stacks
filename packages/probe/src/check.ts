// The `check` command: asks the network which of the index's files can be
// fetched right now, and writes liveness.ndjson and liveness-summary.json into
// the build folder. Only root blocks are asked about, with HEAD where the host
// allows it, so no file contents are downloaded.

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_ROUTERS, createFetcher } from '@open-stacks/fetcher';
import { LIVE_DOCS_PER_PAGE, LIVE_UNKNOWN } from '@open-stacks/format';
import type { LiveCounts } from '@open-stacks/format';
import { openDir } from '@open-stacks/reader/node';
import { chooseDocs, chosenDocs, dayNumber } from './choose.ts';
import { carry, decide, readable } from './decide.ts';
import type { Finding, HostAnswer } from './decide.ts';
import { LIVENESS_FILE, LineWriter, SUMMARY_FILE, count, emptyCounts, encodeLine, worthALine } from './files.ts';
import type { Summary } from './files.ts';
import { systemClock } from './limiter.ts';
import type { Clock } from './limiter.ts';
import { PoliteNet } from './polite.ts';
import { Previous } from './previous.ts';
import { askRouters } from './routers.ts';
import type { RouterLookup } from './routers.ts';
import { sampleDocs } from './sample.ts';
import { createTransport } from './transport.ts';

export interface CheckOptions {
  /** Build folder holding the index: root.json and packs/. The results are written here too. */
  dir: string;
  /** Most docs to check. Default: all of them. */
  budget?: number;
  /** Docs from the front that are checked every run. Default: half the budget. */
  top?: number;
  /** Most requests a second to any one host. Default 8. */
  perHost?: number;
  /** Most requests a second to each router. Default 4. */
  routerRate?: number;
  /** The time the results are dated, ISO 8601. Default: now. */
  asOf?: string;
  /** Earlier results, or the build folder of an earlier run whose root has an overlay. They stand for docs this run does not settle. */
  previous?: string | Previous | null;
  /** Check only the first so many chosen docs, for a trial. */
  limit?: number;
  /** Stop once this many bytes have been sent and received, and write what is known so far. */
  maxBytes?: number;
  /** Stop as soon as a host is dropped, and write what is known so far. */
  stopOnDrop?: boolean;
  /** Routers to ask when no known host has a file. Default: the fetcher's. */
  routers?: readonly string[];
  /** Docs checked at the same time. Default 8. */
  concurrency?: number;
  /** Replacement for the run's own transport, which keeps connections open and counts their bytes. For tests. */
  fetch?: typeof fetch;
  /** Replacement for the system clock, for tests. */
  clock?: Clock;
  /** Stops the run early. What is known so far is still written. */
  signal?: AbortSignal;
  log?: (line: string) => void;
  /** Log every doc's answers. */
  verbose?: boolean;
}

export const DEFAULT_PER_HOST = 8;
export const DEFAULT_ROUTER_RATE = 4;
/** Docs in flight at once. Small on purpose: the rate limits decide the pace, this only keeps slow hosts from stalling it. */
export const CONCURRENCY = 8;
const HOST_TIMEOUT_MS = 10_000;
const ROUTER_TIMEOUT_MS = 5_000;
const PROGRESS_EVERY = 500;

interface Item {
  segment: number;
  doc: number;
  /** The doc's number counted through all segments. */
  global: number;
  /** Whether the doc counts toward its collection's figures. */
  counted: boolean;
}

/** An https origin in the form the fetcher compares, or null for anything else. */
function cleanHost(text: string): string | null {
  try {
    const url = new URL(text.trim());
    if (url.protocol !== 'https:') return null;
    return url.origin + url.pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function megabytes(bytes: number): string {
  return `${(bytes / 1e6).toFixed(1)} MB`;
}

function describe(answer: HostAnswer): string {
  const said = answer.skipped ? 'not asked' : answer.status === undefined ? 'no answer' : String(answer.status);
  return `${answer.origin} ${said}${answer.allowOrigin === undefined ? '' : ` (allow-origin ${answer.allowOrigin})`}`;
}

export async function check(options: CheckOptions): Promise<Summary> {
  const log = options.log ?? (() => undefined);
  const clock = options.clock ?? systemClock;
  const started = clock.now();
  const asOf = options.asOf ?? new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const day = dayNumber(asOf);
  const perHost = options.perHost ?? DEFAULT_PER_HOST;
  const routerRate = options.routerRate ?? DEFAULT_ROUTER_RATE;
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? CONCURRENCY));
  const routers = (options.routers ?? DEFAULT_ROUTERS).map((r) => r.replace(/\/+$/, ''));
  const signal = options.signal;

  const index = openDir(options.dir);
  const root = index.root;
  const offsets: number[] = [];
  let total = 0;
  for (const segment of root.segments) {
    offsets.push(total);
    total += segment.docCount;
  }

  // Hosts that are known to have a collection's files. The builder copies the
  // list from data/index.json into the root, next to the collection's name.
  const hostsOf = new Map<string, string[]>();
  for (const collection of root.collections) {
    const listed = (collection as { hosts?: unknown }).hosts;
    const hosts: string[] = [];
    for (const text of Array.isArray(listed) ? listed : []) {
      const host = typeof text === 'string' ? cleanHost(text) : null;
      if (host === null) log(`${collection.id}: leaving out host ${JSON.stringify(text)}, which is not an https address`);
      else if (!hosts.includes(host)) hosts.push(host);
    }
    hostsOf.set(collection.id, hosts);
  }

  let previous: Previous | null = null;
  let days = 0;
  if (typeof options.previous === 'string') {
    previous = Previous.open(options.previous);
    if (!previous) log(`${options.previous} has no earlier results, so nothing is carried over`);
  } else if (options.previous) {
    previous = options.previous;
  }
  if (previous) days = Math.max(0, day - dayNumber(previous.asOf));

  const budget = options.budget ?? total;
  const choice = chooseDocs({
    segments: root.segments.map((s) => ({ docCount: s.docCount, collections: s.collections })),
    budget,
    ...(options.top === undefined ? {} : { top: options.top }),
    day,
  });
  const samples: number[][] = [];
  for (const [s, segment] of root.segments.entries()) samples.push(await sampleDocs(index.store, segment, choice.segments[s]!.samples, signal));

  function* chosen(): Generator<Item> {
    for (const [s] of root.segments.entries()) {
      for (const { doc, sampled } of chosenDocs(choice.segments[s]!, samples[s]!)) {
        yield { segment: s, doc, global: offsets[s]! + doc, counted: choice.all || sampled };
      }
    }
  }

  // Every request of the run goes through `net`. Underneath, connections stay
  // open between requests: with one connection per request a run costs several
  // times the bytes, nearly all of them TLS handshakes.
  const transport = options.fetch ? null : createTransport({ maxConnections: concurrency });
  const net = new PoliteNet({
    fetch: options.fetch ?? transport!.fetch,
    clock,
    perHost,
    routers,
    routerRate,
    ...(transport ? { wire: (host: string) => transport.wire(host) } : {}),
    onDrop: (dropped) => log(`PROBLEM: ${dropped.host} answered ${dropped.statuses.join(', ')} in a row and is left alone for the rest of the run`),
  });
  // A request waits for its turn inside `fetch`, after the timeout has started
  // counting, so the longest such wait is added to the time allowed.
  const turnMs = (rate: number): number => concurrency * Math.ceil(1000 / rate);
  const fetcher = createFetcher({ fetch: net.fetch, timeoutMs: HOST_TIMEOUT_MS + turnMs(perHost), gateways: [], routers: [] });
  const routerNet = { fetch: net.fetch, timeoutMs: ROUTER_TIMEOUT_MS + turnMs(routerRate), skip: (router: string) => net.isDropped(router) };

  /** Asks each origin whether it has the block. Hosts that were dropped are not asked. */
  async function ask(cid: string, origins: string[]): Promise<HostAnswer[]> {
    const asked = origins.filter((origin) => !net.isDropped(origin));
    const results = asked.length > 0 ? await fetcher.probe(cid, asked, signal) : [];
    return origins.map((origin) => {
      const result = results[asked.indexOf(origin)];
      // No answer from a host that has just been dropped is the drop, not a failure of its own.
      if (!result || (result.status === undefined && net.isDropped(origin))) return { origin, skipped: true };
      const answer: HostAnswer = { origin };
      if (result.status !== undefined) answer.status = result.status;
      if (result.allowOrigin !== undefined) answer.allowOrigin = result.allowOrigin;
      return answer;
    });
  }

  const results = new Map<number, Finding>();
  const counts = emptyCounts();
  const perCollection = new Map<string, { checked: number; counts: LiveCounts }>();
  let taken = 0;
  let checked = 0;
  let skipped = 0;
  let failed = 0;
  let stopped: string | undefined;

  async function checkOne(item: Item): Promise<void> {
    const segment = root.segments[item.segment]!;
    const record = await index.record(item.segment, item.doc);
    if (!record || record.cid === '') {
      skipped++;
      return;
    }
    const before = previous?.has(segment.id) ? await previous.finding(segment.id, item.doc) : null;
    const known = [...(hostsOf.get(record.collection) ?? [])];
    for (const provider of before?.providers ?? []) {
      const host = cleanHost(provider);
      if (host !== null && !known.includes(host)) known.push(host);
    }

    const answers = await ask(record.cid, known);
    let router: RouterLookup | null = null;
    if (!answers.some(readable)) {
      router = await askRouters(routerNet, routers, record.cid, signal);
      const more = router.https.filter((origin) => !known.includes(origin));
      if (more.length > 0) answers.push(...(await ask(record.cid, more)));
    }
    if (signal?.aborted) return;

    const { finding, settled } = decide(answers, router, before ? carry(before, days) : null);
    const status = settled && finding ? finding.status : LIVE_UNKNOWN;
    checked++;
    count(counts, status);
    if (item.counted) {
      let tally = perCollection.get(record.collection);
      if (!tally) {
        tally = { checked: 0, counts: emptyCounts() };
        perCollection.set(record.collection, tally);
      }
      tally.checked++;
      count(tally.counts, status);
    }
    // An unsettled doc keeps its earlier result, which is written with the other carried lines.
    if (settled && finding) results.set(item.global, finding);

    if (options.verbose) {
      const asked = router ? `, routers: ${router.answered} answered, ${router.listed} listed` : '';
      log(`doc ${item.global} ${record.collection} ${record.cid}: ${settled ? `status ${status}` : 'not settled'} [${answers.map(describe).join('; ')}]${asked}`);
    }
    if (checked % PROGRESS_EVERY === 0) {
      let connections = 0;
      let known = false;
      for (const host of Object.values(net.hosts())) {
        if (host.connections !== undefined) known = true;
        connections += host.connections ?? 0;
      }
      const over = known ? ` over ${connections} connections` : '';
      log(`checked ${checked}, ${megabytes(net.totalBytes())}${over} so far, ${counts.ok} fetchable, ${counts.unknown} not settled`);
    }
  }

  const iterator = chosen();
  const next = (): Item | null => {
    if (stopped === undefined) {
      if (signal?.aborted) stopped = 'canceled';
      else if (options.maxBytes !== undefined && net.totalBytes() >= options.maxBytes) stopped = `passed ${options.maxBytes} bytes`;
      else if (options.stopOnDrop && net.dropped[0]) stopped = `${net.dropped[0].host} kept refusing`;
    }
    if (stopped !== undefined) return null;
    if (options.limit !== undefined && taken >= options.limit) return null;
    const step = iterator.next();
    if (step.done) return null;
    taken++;
    return step.value;
  };
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (let item = next(); item; item = next()) {
        try {
          await checkOne(item);
        } catch (error) {
          if (signal?.aborted) continue;
          failed++;
          if (failed <= 10) log(`doc ${item.global}: ${(error as Error).message}`);
        }
      }
    }),
  );
  const hosts = net.hosts();
  const totalBytes = net.totalBytes();
  transport?.close();
  if (stopped !== undefined) log(`PROBLEM: stopped early (${stopped}) after ${checked} docs`);

  // One line per doc with a result, ascending: this run's finding where it
  // settled one, the earlier finding moved forward by the days since otherwise.
  const writer = new LineWriter(join(options.dir, LIVENESS_FILE));
  const settledDocs = [...results.keys()].sort((a, b) => a - b);
  let cursor = 0;
  let carried = 0;
  for (const [s, segment] of root.segments.entries()) {
    const offset = offsets[s]!;
    const end = offset + segment.docCount;
    if (previous?.has(segment.id)) {
      for (let page = 0; page * LIVE_DOCS_PER_PAGE < segment.docCount; page++) {
        const earlier = await previous.page(segment.id, page);
        const first = page * LIVE_DOCS_PER_PAGE;
        const last = Math.min(segment.docCount, first + LIVE_DOCS_PER_PAGE);
        for (let doc = first; doc < last; doc++) {
          const mine = results.get(offset + doc);
          if (mine) {
            writer.write(encodeLine(offset + doc, mine));
            continue;
          }
          const before = earlier ? previous.at(earlier, doc - first) : null;
          if (!before) continue;
          const moved = carry(before, days);
          if (!worthALine(moved)) continue;
          writer.write(encodeLine(offset + doc, moved));
          carried++;
        }
      }
      while (cursor < settledDocs.length && settledDocs[cursor]! < end) cursor++;
    } else {
      for (; cursor < settledDocs.length && settledDocs[cursor]! < end; cursor++) {
        writer.write(encodeLine(settledDocs[cursor]!, results.get(settledDocs[cursor]!)!));
      }
    }
  }
  writer.close();

  const collections: Summary['collections'] = {};
  for (const collection of root.collections) {
    const tally = perCollection.get(collection.id);
    if (tally) collections[collection.id] = tally;
  }
  const summary: Summary = {
    asOf,
    segments: root.segments.map((s) => ({ id: s.id, docCount: s.docCount })),
    budget,
    chosen: taken,
    checked,
    skipped,
    failed,
    counts,
    lines: writer.lines,
    carried,
    cycleDays: Number.isFinite(choice.cycleDays) ? choice.cycleDays : null,
    hosts,
    dropped: [...net.dropped].sort((a, b) => (a.host < b.host ? -1 : 1)),
    collections,
    sampled: !choice.all,
    ...(options.limit === undefined ? {} : { limit: options.limit }),
    ...(stopped === undefined ? {} : { stopped }),
    seconds: Math.round((clock.now() - started) / 100) / 10,
  };
  writeFileSync(join(options.dir, SUMMARY_FILE), `${JSON.stringify(summary, null, 2)}\n`);
  log(`${checked} docs checked: ${counts.ok} fetchable, ${counts.unreachable} out of a web page's reach, ${counts.gone} gone, ${counts.unknown} not settled`);
  log(`${writer.lines} lines in ${LIVENESS_FILE} (${carried} carried over), ${megabytes(totalBytes)} sent and received, ${summary.seconds} s`);
  return summary;
}
