// `check` from end to end: a built index in a temporary folder, and one server
// on localhost playing every host and router.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LIVE_GONE, LIVE_OK, LIVE_UNREACHABLE } from '@open-stacks/format';
import { openDir } from '@open-stacks/reader/node';
import { check } from '../src/check.ts';
import type { CheckOptions } from '../src/check.ts';
import { LIVENESS_FILE, SUMMARY_FILE } from '../src/files.ts';
import type { Summary } from '../src/files.ts';
import { writeOverlay } from '../src/overlay.ts';
import { Previous } from '../src/previous.ts';
import { createTransport } from '../src/transport.ts';
import { StandIn, buildFolder, cidOf, entries, peer, readJsonLines, record, removeTempDirs, skippingClock } from './helpers.ts';
import type { Placed } from './helpers.ts';

const SHELF = 'https://shelf.example';
const MIRROR = 'https://mirror.example';
const FOUND = 'https://found.example';
const NOCORS = 'https://nocors.example';
const BUSY = 'https://busy.example';
const ROUTER_A = 'https://router-a.example';
const ROUTER_B = 'https://router-b.example';
const ROUTERS = [ROUTER_A, ROUTER_B];
const DAY_ONE = '2026-12-01T03:00:00Z';

let net: StandIn;
beforeEach(async () => {
  net = await StandIn.start();
});
afterEach(async () => {
  await net.close();
  removeTempDirs();
});

function run(dir: string, options: Partial<CheckOptions> = {}): Promise<Summary> {
  return check({ dir, asOf: DAY_ONE, routers: ROUTERS, fetch: net.fetch, clock: skippingClock(), ...options });
}

function lines(dir: string): { doc: number; status: number; providers?: string[]; lastSeenDays?: number }[] {
  return readJsonLines(join(dir, LIVENESS_FILE)) as { doc: number; status: number; providers?: string[]; lastSeenDays?: number }[];
}

function docOf(placed: Placed[], collection: string, id: string): number {
  return placed.find((p) => p.collection === collection && p.id === id)!.doc;
}

const nobody = (): unknown => ({ Providers: [] });

describe('check', () => {
  it('records where each file can be had, asking routers only when no known host has it', async () => {
    const dir = await buildFolder([
      { id: 'books', hosts: [SHELF], records: ['b0', 'b1', 'b2', 'b3', 'b4', 'b5'].map((id) => record('books', id)) },
      { id: 'photos', hosts: [SHELF, `${MIRROR}/`], records: [record('photos', 'p0'), record('photos', 'p1'), record('photos', 'p2', false)] },
    ]);
    const cid = (collection: string, id: string): string => cidOf(`${collection}/${id}`);
    net
      .host(SHELF, { has: [cid('books', 'b0'), cid('photos', 'p0')] })
      .host(MIRROR, { has: [cid('photos', 'p0'), cid('photos', 'p1')] })
      .host(FOUND, { has: [cid('books', 'b1')] })
      .host(NOCORS, { has: [cid('books', 'b4')], cors: false })
      .router(ROUTER_A, (asked) => {
        if (asked === cid('books', 'b1')) return { Providers: [peer('peer-1', ['/ip4/203.0.113.7/tcp/4001', '/dns/found.example/tcp/443/https'])] };
        if (asked === cid('books', 'b2')) return { Providers: [peer('peer-2', ['/ip4/203.0.113.8/udp/4001/quic-v1']), peer('peer-3', ['/ip4/203.0.113.9/tcp/4001'])] };
        if (asked === cid('books', 'b4')) return { Providers: [peer('peer-4', ['/dns/nocors.example/tcp/443/https'])] };
        if (asked === cid('books', 'b5')) return 500;
        return 404;
      })
      .router(ROUTER_B, (asked) => (asked === cid('books', 'b5') ? 500 : nobody()));

    const summary = await run(dir);
    const placed = await entries(dir);
    const want = [
      { doc: docOf(placed, 'books', 'b0'), status: LIVE_OK, providers: [SHELF], lastSeenDays: 0 },
      { doc: docOf(placed, 'books', 'b1'), status: LIVE_OK, providers: [FOUND], lastSeenDays: 0 },
      { doc: docOf(placed, 'books', 'b2'), status: LIVE_UNREACHABLE, lastSeenDays: 0 },
      { doc: docOf(placed, 'books', 'b3'), status: LIVE_GONE },
      { doc: docOf(placed, 'books', 'b4'), status: LIVE_UNREACHABLE, lastSeenDays: 0 },
      // b5: the routers failed, so nothing is known and it gets no line.
      { doc: docOf(placed, 'photos', 'p0'), status: LIVE_OK, providers: [MIRROR, SHELF], lastSeenDays: 0 },
      { doc: docOf(placed, 'photos', 'p1'), status: LIVE_OK, providers: [MIRROR], lastSeenDays: 0 },
      // p2 has no CID of its own and is not checked.
    ].sort((a, b) => a.doc - b.doc);
    expect(lines(dir)).toEqual(want);
    // The first line in the exact form other tools read.
    expect(readFileSync(join(dir, LIVENESS_FILE), 'utf8').split('\n')[0]).toMatch(/^\{"doc":\d+,"status":\d(,"providers":\["https:\/\/[^"]+"(,"https:\/\/[^"]+")*\])?(,"lastSeenDays":\d+)?\}$/);

    expect(summary).toMatchObject({
      asOf: DAY_ONE,
      budget: 9,
      chosen: 9,
      checked: 8,
      skipped: 1,
      failed: 0,
      counts: { ok: 4, unreachable: 2, gone: 1, unknown: 1 },
      lines: 7,
      carried: 0,
      cycleDays: 1,
      dropped: [],
      sampled: false,
      collections: {
        books: { checked: 6, counts: { ok: 2, unreachable: 2, gone: 1, unknown: 1 } },
        photos: { checked: 2, counts: { ok: 2, unreachable: 0, gone: 0, unknown: 0 } },
      },
    });
    expect(summary.segments).toEqual(openDir(dir).root.segments.map((s) => ({ id: s.id, docCount: s.docCount })));
    expect(JSON.parse(readFileSync(join(dir, SUMMARY_FILE), 'utf8'))).toEqual(summary);

    // Every request names the same plain client, and hosts only ever get HEAD: no file bytes are fetched.
    expect(net.seen.length).toBeGreaterThan(0);
    for (const seen of net.seen) expect(seen.userAgent).toBe('ipfs-liveness-check/0.1');
    const toHosts = net.seen.filter((s) => !s.path.startsWith('/routing/'));
    expect(toHosts.every((s) => s.method === 'HEAD' && /^\/ipfs\/[a-z0-9]+\?format=raw$/.test(s.path))).toBe(true);
    // Six books on one host, two photos on two hosts, and the two hosts the routers named.
    expect(net.to(SHELF)).toHaveLength(8);
    expect(net.to(MIRROR)).toHaveLength(2);
    expect(net.to(FOUND)).toHaveLength(1);
    expect(net.to(NOCORS)).toHaveLength(1);
    // Routers were asked about the five books the shelf did not have, and nothing else.
    for (const router of ROUTERS) {
      expect(net.to(router).map((s) => s.path.split('/').pop()).sort()).toEqual(['b1', 'b2', 'b3', 'b4', 'b5'].map((id) => cid('books', id)).sort());
      expect(net.to(router).every((s) => s.method === 'GET')).toBe(true);
    }
    expect(Object.keys(summary.hosts)).toEqual([FOUND, MIRROR, NOCORS, ROUTER_A, ROUTER_B, SHELF]);
    expect(summary.hosts[SHELF]).toMatchObject({ requests: 8, statuses: { '200': 2, '404': 6 } });
    expect(summary.hosts[ROUTER_A]).toMatchObject({ requests: 5, statuses: { '200': 3, '404': 1, '500': 1 } });
    for (const stats of Object.values(summary.hosts)) expect(stats.bytes).toBeGreaterThan(stats.requests * 150);

    // The same answers give the same files, byte for byte.
    const first = readFileSync(join(dir, LIVENESS_FILE), 'utf8');
    const again = await run(dir);
    expect(readFileSync(join(dir, LIVENESS_FILE), 'utf8')).toBe(first);
    expect({ ...again, seconds: 0 }).toEqual({ ...summary, seconds: 0 });
  });

  it('reads the hosts from the built index, where the build copied them from data/index.json', async () => {
    const dir = await buildFolder([{ id: 'photos', hosts: [SHELF, 'http://plain.example', 'not a url'], records: [record('photos', 'p0')] }]);
    expect((openDir(dir).root.collections[0] as { hosts?: string[] }).hosts).toEqual([SHELF, 'http://plain.example', 'not a url']);
    net.host(SHELF, { has: [cidOf('photos/p0')] });
    const logged: string[] = [];
    const summary = await run(dir, { log: (line) => logged.push(line) });
    // Only the https host is asked. The other two are named in the log.
    expect(Object.keys(summary.hosts)).toEqual([SHELF]);
    expect(logged.filter((line) => line.includes('leaving out host'))).toHaveLength(2);
    expect(lines(dir)).toEqual([{ doc: 0, status: LIVE_OK, providers: [SHELF], lastSeenDays: 0 }]);
  });

  it('leaves a host alone after three 429 answers in a row and decides nothing from them', async () => {
    const records = Array.from({ length: 30 }, (_, i) => record('photos', `p${String(i).padStart(2, '0')}`));
    const dir = await buildFolder([{ id: 'photos', hosts: [BUSY], records }]);
    net
      .host(BUSY, { has: records.map((r) => r.address.cid!), refuseAfter: 10 })
      .router(ROUTER_A, () => 404)
      .router(ROUTER_B, nobody);

    const summary = await run(dir, { concurrency: 1 });
    // Ten good answers, three refusals, and then not one more request.
    expect(net.to(BUSY).map((s) => s.status)).toEqual([...new Array<number>(10).fill(200), 429, 429, 429]);
    expect(summary.dropped).toEqual([{ host: BUSY, after: 13, statuses: [429, 429, 429] }]);
    expect(summary.hosts[BUSY]).toMatchObject({ requests: 13, statuses: { '200': 10, '429': 3 } });
    expect(summary.checked).toBe(30);
    // A refusal says nothing about the file, even with the routers listing nobody: those docs stay unknown.
    expect(summary.counts).toEqual({ ok: 10, unreachable: 0, gone: 0, unknown: 20 });
    expect(lines(dir)).toEqual(Array.from({ length: 10 }, (_, doc) => ({ doc, status: LIVE_OK, providers: [BUSY], lastSeenDays: 0 })));
    expect(summary.stopped).toBeUndefined();
  });

  it('stops new requests to a refusing host even with several docs in flight', async () => {
    const records = Array.from({ length: 60 }, (_, i) => record('photos', `p${String(i).padStart(2, '0')}`));
    const dir = await buildFolder([{ id: 'photos', hosts: [BUSY], records }]);
    net.host(BUSY, { has: records.map((r) => r.address.cid!), refuseAfter: 10 }).router(ROUTER_A, () => 404).router(ROUTER_B, () => 404);
    const summary = await run(dir);
    expect(summary.dropped.map((d) => d.host)).toEqual([BUSY]);
    // Requests already on their way when the third refusal arrived may still land: at most one per doc in flight.
    const sent = net.to(BUSY).length;
    expect(sent).toBeGreaterThanOrEqual(13);
    expect(sent).toBeLessThanOrEqual(13 + 7);
    expect(summary.hosts[BUSY]!.requests).toBe(sent);
    expect(summary.counts.ok).toBe(10);
    expect(summary.counts.unknown).toBe(50);
  });

  it('can stop the whole run when a host is dropped, and still writes what it learned', async () => {
    const records = Array.from({ length: 40 }, (_, i) => record('photos', `p${String(i).padStart(2, '0')}`));
    const dir = await buildFolder([{ id: 'photos', hosts: [BUSY], records }]);
    net.host(BUSY, { has: records.map((r) => r.address.cid!), refuseAfter: 10 }).router(ROUTER_A, () => 404).router(ROUTER_B, () => 404);
    const summary = await run(dir, { concurrency: 1, stopOnDrop: true });
    expect(summary.stopped).toBe(`${BUSY} kept refusing`);
    expect(summary.chosen).toBe(13);
    expect(lines(dir)).toHaveLength(10);
  });

  it('stops at a byte limit and still writes what it learned', async () => {
    const records = Array.from({ length: 40 }, (_, i) => record('photos', `p${String(i).padStart(2, '0')}`));
    const dir = await buildFolder([{ id: 'photos', hosts: [SHELF], records }]);
    net.host(SHELF, { has: records.map((r) => r.address.cid!) });
    const summary = await run(dir, { concurrency: 1, maxBytes: 3000 });
    expect(summary.stopped).toBe('passed 3000 bytes');
    expect(summary.checked).toBeGreaterThan(3);
    expect(summary.checked).toBeLessThan(20);
    expect(lines(dir)).toHaveLength(summary.checked);
    const total = Object.values(summary.hosts).reduce((sum, h) => sum + h.bytes, 0);
    expect(total).toBeGreaterThanOrEqual(3000);
    expect(total).toBeLessThan(3000 + 600);
  });

  it('sends a whole run over a few connections with its own transport', async () => {
    // Node's built-in fetch closes the connection after each HEAD request, which
    // on a real host means a TLS handshake per request. The run's own transport does not.
    const transport = createTransport({ maxConnections: 4 });
    const direct = await StandIn.start(transport.fetch);
    try {
      const records = Array.from({ length: 60 }, (_, i) => record('photos', `p${String(i).padStart(2, '0')}`));
      const dir = await buildFolder([{ id: 'photos', hosts: [SHELF, MIRROR], records }]);
      direct.host(SHELF, { has: records.map((r) => r.address.cid!) }).host(MIRROR, { has: [] });
      const summary = await check({ dir, asOf: DAY_ONE, routers: ROUTERS, fetch: direct.fetch, clock: skippingClock(), concurrency: 4 });
      expect(summary.counts.ok).toBe(60);
      expect(direct.seen).toHaveLength(120);
      expect(direct.seen.every((s) => s.method === 'HEAD' && s.userAgent === 'ipfs-liveness-check/0.1')).toBe(true);
      expect(direct.connections).toBeGreaterThan(0);
      expect(direct.connections).toBeLessThanOrEqual(4);
    } finally {
      transport.close();
      await direct.close();
    }
  });

  it('checks only the first docs of the choice with a limit', async () => {
    const records = Array.from({ length: 40 }, (_, i) => record('photos', `p${String(i).padStart(2, '0')}`));
    const dir = await buildFolder([{ id: 'photos', hosts: [SHELF], records }]);
    net.host(SHELF, { has: records.map((r) => r.address.cid!) });
    const summary = await run(dir, { limit: 6 });
    expect(summary).toMatchObject({ chosen: 6, checked: 6, limit: 6, lines: 6 });
    expect(lines(dir).map((l) => l.doc)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(net.to(SHELF)).toHaveLength(6);
  });

  it('tries a request once more after a network error, and no more than that', async () => {
    const dir = await buildFolder([{ id: 'photos', hosts: ['https://down.example'], records: [record('photos', 'p0')] }]);
    net.router(ROUTER_A, () => 404);
    const summary = await run(dir, { routers: [ROUTER_A, 'https://router-down.example'] });
    // The host that is down: HEAD, then GET. The router that is down: two tries. The router that answers: one.
    expect(net.to('https://down.example').map((s) => s.method)).toEqual(['HEAD', 'GET']);
    expect(net.to('https://router-down.example')).toHaveLength(2);
    expect(net.to(ROUTER_A)).toHaveLength(1);
    expect(summary.hosts['https://down.example']).toMatchObject({ requests: 2, statuses: { error: 2 } });
    // One router answered that nobody has it, and the host gave no sign of the file.
    expect(lines(dir)).toEqual([{ doc: 0, status: LIVE_GONE }]);
  });

  it('carries earlier results forward for docs it does not check or cannot settle', async () => {
    const records = Array.from({ length: 12 }, (_, i) => record('photos', `p${String(i).padStart(2, '0')}`));
    const dir = await buildFolder([{ id: 'photos', hosts: [SHELF], records }]);
    const cids = (await entries(dir)).map((p) => p.cid);
    // Day one: doc 0 is only on a host the routers know about, doc 5 is nowhere, the rest are on the shelf.
    const onShelf = new Set(cids.filter((_, doc) => doc !== 0 && doc !== 5));
    net
      .host(SHELF, { has: onShelf })
      .host(FOUND, { has: [cids[0]!] })
      .router(ROUTER_A, (asked) => (asked === cids[0] ? { Providers: [peer('peer-1', ['/dns/found.example/tcp/443/https'])] } : 404))
      .router(ROUTER_B, () => 404);
    const dayOne = await run(dir);
    expect(dayOne.counts).toEqual({ ok: 11, unreachable: 0, gone: 1, unknown: 0 });
    expect(lines(dir)[0]).toEqual({ doc: 0, status: LIVE_OK, providers: [FOUND], lastSeenDays: 0 });
    expect(lines(dir)[5]).toEqual({ doc: 5, status: LIVE_GONE });
    writeOverlay({ dir });

    // Three days on, checked a little before the same hour. The shelf has lost doc 1, and its routers now fail for doc 2.
    await net.close();
    net = await StandIn.start();
    const lostOne = new Set(onShelf);
    lostOne.delete(cids[1]!);
    lostOne.delete(cids[2]!);
    net
      .host(SHELF, { has: lostOne })
      .host(FOUND, { has: [cids[0]!] })
      .router(ROUTER_A, (asked) => (asked === cids[2] ? 500 : 404))
      .router(ROUTER_B, (asked) => (asked === cids[2] ? 500 : 404));
    const dayFour = await run(dir, { asOf: '2026-12-04T02:00:00Z', previous: dir, budget: 6, top: 3 });

    // The top three, one of the walk's slices, and a sample.
    expect(dayFour).toMatchObject({ budget: 6, chosen: dayFour.checked, sampled: true, lines: 12 });
    expect(dayFour.checked).toBeGreaterThanOrEqual(4);
    expect(dayFour.checked).toBeLessThanOrEqual(6);
    const got = lines(dir);
    expect(got.map((l) => l.doc)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    // Doc 0 was asked at the host found last time, straight away, with no router involved.
    expect(got[0]).toEqual({ doc: 0, status: LIVE_OK, providers: [FOUND], lastSeenDays: 0 });
    expect(net.to(FOUND)).toHaveLength(1);
    expect(net.to(ROUTER_A).map((s) => s.path.split('/').pop())).not.toContain(cids[0]);
    // Doc 1 is gone now, last seen three days ago.
    expect(got[1]).toEqual({ doc: 1, status: LIVE_GONE, lastSeenDays: 3 });
    // Doc 2 could not be settled, so it keeps its earlier result, three days older.
    expect(got[2]).toEqual({ doc: 2, status: LIVE_OK, providers: [SHELF], lastSeenDays: 3 });
    // Every other doc is either fresh from this run or the earlier result moved on by three days.
    const fresh = new Set(net.to(SHELF).map((s) => s.path.split('/').pop()!.split('?')[0]));
    for (const line of got.slice(3)) {
      if (line.doc === 5) expect(line).toEqual({ doc: 5, status: LIVE_GONE });
      else expect(line).toEqual({ doc: line.doc, status: LIVE_OK, providers: [SHELF], lastSeenDays: fresh.has(cids[line.doc]!) ? 0 : 3 });
    }
    expect(dayFour.carried).toBe(12 - dayFour.checked + 1);
    // The collection's figures come from the random sample alone.
    const sample = dayFour.collections['photos']!;
    expect(sample.checked).toBeGreaterThanOrEqual(1);
    expect(sample.checked).toBeLessThan(dayFour.checked);
  });

  it('carries nothing over from an index with other segments', async () => {
    const records = Array.from({ length: 8 }, (_, i) => record('photos', `p${i}`));
    const older = await buildFolder([{ id: 'photos', hosts: [SHELF], records: records.slice(0, 7) }]);
    const dir = await buildFolder([{ id: 'photos', hosts: [SHELF], records }]);
    net.host(SHELF, { has: records.map((r) => r.address.cid!) });
    await run(older);
    writeOverlay({ dir: older });
    const logged: string[] = [];
    const summary = await run(dir, { asOf: '2026-12-02T03:00:00Z', previous: older, budget: 2, top: 2, log: (line) => logged.push(line) });
    expect(summary.carried).toBe(0);
    expect(lines(dir).map((l) => l.doc)).toEqual([0, 1]);
    // A folder with no overlay at all is said so, and the run goes on.
    const fresh = await buildFolder([{ id: 'photos', hosts: [SHELF], records }]);
    await run(dir, { previous: fresh, log: (line) => logged.push(line) });
    expect(logged.some((line) => line.includes('has no earlier results'))).toBe(true);
  });

  it('takes earlier results from an index that is already open, as a scheduled run does from the chain', async () => {
    const records = Array.from({ length: 6 }, (_, i) => record('photos', `p${i}`));
    const older = await buildFolder([{ id: 'photos', hosts: [SHELF], records }]);
    net.host(SHELF, { has: records.map((r) => r.address.cid!) });
    await run(older);
    writeOverlay({ dir: older });
    // A fresh build of the same catalog on a clean machine has no results of its own.
    const dir = await buildFolder([{ id: 'photos', hosts: [SHELF], records }]);
    expect(Previous.of(openDir(dir))).toBeNull();
    const earlier = Previous.of(openDir(older));
    expect(earlier?.asOf).toBe(DAY_ONE);
    const summary = await run(dir, { asOf: '2026-12-03T03:00:00Z', previous: earlier, budget: 2, top: 2 });
    expect(summary.carried).toBe(4);
    expect(lines(dir).map((l) => l.doc)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(lines(dir)[0]).toEqual({ doc: 0, status: LIVE_OK, providers: [SHELF], lastSeenDays: 0 });
    expect(lines(dir)[5]).toEqual({ doc: 5, status: LIVE_OK, providers: [SHELF], lastSeenDays: 2 });
    // Passing nothing is the same as not asking.
    expect((await run(dir, { previous: null, budget: 2, top: 2 })).carried).toBe(0);
  });

  it('numbers docs through every segment in the root\'s order', async () => {
    const big = Array.from({ length: 5 }, (_, i) => record('big', `b${i}`));
    const small = Array.from({ length: 3 }, (_, i) => record('small', `s${i}`));
    const dir = await buildFolder([{ id: 'small', hosts: [MIRROR], records: small }, { id: 'big', hosts: [SHELF], records: big }], [['small'], ['big']]);
    const index = openDir(dir);
    // The root lists the larger segment first.
    expect(index.root.segments.map((s) => s.docCount)).toEqual([5, 3]);
    net.host(SHELF, { has: big.map((r) => r.address.cid!) }).host(MIRROR, { has: small.slice(0, 2).map((r) => r.address.cid!) }).router(ROUTER_A, () => 404).router(ROUTER_B, () => 404);
    const summary = await run(dir);
    expect(summary.counts).toEqual({ ok: 7, unreachable: 0, gone: 1, unknown: 0 });
    const got = lines(dir);
    expect(got.map((l) => l.doc)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(got.slice(0, 5).every((l) => l.providers?.[0] === SHELF)).toBe(true);
    expect(got.slice(5).map((l) => l.status).sort()).toEqual([LIVE_GONE, LIVE_OK, LIVE_OK]);

    writeOverlay({ dir });
    const after = openDir(dir);
    for (const placed of await entries(dir)) {
      const live = await after.liveness(placed.segment, placed.local);
      const line = got[placed.doc]!;
      expect(live.status).toBe(line.status);
      expect(live.providers).toEqual(line.providers ?? []);
      expect(live.providers).toEqual(line.status === LIVE_OK ? [placed.collection === 'big' ? SHELF : MIRROR] : []);
    }
  });
});
