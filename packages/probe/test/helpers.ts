// Test support: small indexes built into temporary folders, a clock that can
// be moved by hand, and a server on localhost that stands in for the hosts and
// routers a check talks to. Nothing here leaves the machine.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCatalog } from '@open-stacks/builder';
import { packCid, packDigest, utf8 } from '@open-stacks/format';
import type { SourceRecord } from '@open-stacks/format';
import { openDir } from '@open-stacks/reader/node';
import type { Clock } from '../src/index.ts';

/** A valid CID that stands for a file named `name`. */
export function cidOf(name: string): string {
  return packCid(packDigest(utf8(`file ${name}`)));
}

/** A record whose file has its own CID, or only a path when `withCid` is false. */
export function record(collection: string, id: string, withCid = true): SourceRecord {
  return {
    collection,
    id,
    title: `title ${id}`,
    creators: [],
    kind: 'book',
    address: withCid ? { cid: cidOf(`${collection}/${id}`) } : { path: `${id}.html` },
  };
}

export interface TestCollection {
  id: string;
  hosts?: string[];
  records: SourceRecord[];
}

const made: string[] = [];

/** A new empty folder. A test file that makes any calls `removeTempDirs` after each test. */
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'open-stacks-probe-'));
  made.push(dir);
  return dir;
}

/** Removes every folder `tempDir` has made, with all that was built or written inside. */
export function removeTempDirs(): void {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/**
 * Builds an index the way the build command does, from a data folder written
 * for the occasion. `segments` groups collection ids; by default they all
 * share one segment.
 */
export async function buildFolder(collections: TestCollection[], segments?: string[][]): Promise<string> {
  const base = tempDir();
  const dataDir = join(base, 'data');
  const outDir = join(base, 'out');
  mkdirSync(dataDir);
  mkdirSync(outDir);
  const config = {
    collections: collections.map((c) => ({
      id: c.id,
      file: `${c.id}.ndjson`,
      name: c.id,
      description: '',
      licence: '',
      source: '',
      sourceUrl: '',
      ...(c.hosts ? { hosts: c.hosts } : {}),
    })),
    segments: segments ?? [collections.map((c) => c.id)],
  };
  writeFileSync(join(dataDir, 'index.json'), JSON.stringify(config));
  for (const c of collections) writeFileSync(join(dataDir, `${c.id}.ndjson`), c.records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  await buildCatalog({ dataDir, outDir, builtAt: '2026-12-01T00:00:00Z' });
  return outDir;
}

export interface Placed {
  /** The doc's number counted through all segments. */
  doc: number;
  segment: number;
  /** Its number inside its segment. */
  local: number;
  collection: string;
  id: string;
  cid: string;
}

/** Every entry of a built index in doc order. */
export async function entries(dir: string): Promise<Placed[]> {
  const index = openDir(dir);
  const out: Placed[] = [];
  for (const [segment, header] of index.root.segments.entries()) {
    for (let local = 0; local < header.docCount; local++) {
      const found = (await index.record(segment, local))!;
      out.push({ doc: out.length, segment, local, collection: found.collection, id: found.id, cid: found.cid });
    }
  }
  return out;
}

export function readJsonLines(path: string): unknown[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as unknown);
}

/** A clock for tests that talk to the stand-in server: sleeping takes no real time and moves the clock on. */
export function skippingClock(): Clock {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
  };
}

/**
 * A clock that only moves when the test runs it: sleepers wake in time order,
 * and the clock jumps to each waking time in turn.
 */
export class FakeClock implements Clock {
  private t = 0;
  private readonly sleepers: { at: number; wake: () => void }[] = [];
  /** Wake sleepers after this share of the time they asked for, to stand in for a timer that fires early. */
  private readonly share: number;

  constructor(share = 1) {
    this.share = share;
  }

  now(): number {
    return this.t;
  }

  sleep(ms: number): Promise<void> {
    // Whole milliseconds, so that sums of waits compare exactly in the tests.
    const after = Math.max(1, Math.floor(ms * this.share));
    return new Promise((wake) => this.sleepers.push({ at: this.t + after, wake }));
  }

  /** Lets everything run until nobody is waiting on the clock. */
  async run(): Promise<void> {
    for (;;) {
      // Let every promise that is ready go first.
      await new Promise((resolve) => setImmediate(resolve));
      if (this.sleepers.length === 0) return;
      this.sleepers.sort((a, b) => a.at - b.at);
      const next = this.sleepers.shift()!;
      this.t = Math.max(this.t, next.at);
      next.wake();
    }
  }
}

export interface HostRule {
  /** CIDs the host has. */
  has: Iterable<string>;
  /** Whether answers carry `access-control-allow-origin: *`. Default true. */
  cors?: boolean;
  /** Answer 429 to everything after this many requests. */
  refuseAfter?: number;
}

export interface Seen {
  host: string;
  method: string;
  path: string;
  userAgent: string;
  status: number;
}

/** What a router says about a CID: a reply body, or a bare status. */
export type RouterRule = (cid: string) => unknown;

export function peer(id: string, addrs: string[]): unknown {
  return { Schema: 'peer', ID: id, Addrs: addrs, Protocols: [] };
}

/**
 * One HTTP server on localhost that plays every host and router of a test.
 * `fetch` sends a request for `https://name/path` to it as `/name/path`. A
 * name no rule covers gets its connection cut, like a host that is down.
 * `start` takes the `fetch` that carries requests to the server, for tests
 * of a particular one.
 */
export class StandIn {
  readonly seen: Seen[] = [];
  readonly fetch: typeof fetch;
  /** Connections the server has accepted. */
  connections = 0;
  private readonly hosts = new Map<string, { rule: HostRule; has: Set<string>; count: number }>();
  private readonly routers = new Map<string, RouterRule>();
  private readonly server: Server;

  private constructor(server: Server, port: number, via: typeof fetch) {
    this.server = server;
    server.on('connection', () => this.connections++);
    this.fetch = (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return via(`http://127.0.0.1:${port}/${url.host}${url.pathname}${url.search}`, init);
    };
  }

  static async start(via: typeof fetch = (input, init) => fetch(input, init)): Promise<StandIn> {
    let self: StandIn | undefined;
    const server = createServer((req, res) => self!.handle(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    self = new StandIn(server, (server.address() as AddressInfo).port, via);
    return self;
  }

  close(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  host(origin: string, rule: HostRule): this {
    this.hosts.set(new URL(origin).host, { rule, has: new Set(rule.has), count: 0 });
    return this;
  }

  router(origin: string, rule: RouterRule): this {
    this.routers.set(new URL(origin).host, rule);
    return this;
  }

  /** Requests a host or router was sent. */
  to(origin: string): Seen[] {
    const host = new URL(origin).host;
    return this.seen.filter((s) => s.host === host);
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const [, host = '', ...rest] = (req.url ?? '').split('/');
    const path = `/${rest.join('/')}`;
    const seen: Seen = { host, method: req.method ?? '', path, userAgent: String(req.headers['user-agent'] ?? ''), status: 0 };
    this.seen.push(seen);
    const send = (status: number, headers: Record<string, string> = {}, body = ''): void => {
      seen.status = status;
      res.writeHead(status, headers);
      res.end(req.method === 'HEAD' ? undefined : body);
    };

    const router = this.routers.get(host);
    if (router) {
      const answer = router(path.split('/').pop() ?? '');
      if (typeof answer === 'number') send(answer);
      else send(200, { 'content-type': 'application/json' }, JSON.stringify(answer));
      return;
    }

    const known = this.hosts.get(host);
    if (!known) {
      res.destroy();
      return;
    }
    known.count++;
    if (known.rule.refuseAfter !== undefined && known.count > known.rule.refuseAfter) {
      send(429, { 'retry-after': '60' });
      return;
    }
    const cors: Record<string, string> = known.rule.cors === false ? {} : { 'access-control-allow-origin': '*' };
    const cid = path.split('/').pop()?.split('?')[0] ?? '';
    if (!path.startsWith('/ipfs/') || !known.has.has(cid)) send(404, cors);
    else send(200, { ...cors, 'content-type': 'application/vnd.ipld.raw' }, 'block bytes');
  }
}
