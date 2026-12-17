// The transport against a server on localhost. The point of it is what
// happens to connections and how bytes are counted, so the server keeps its
// own count of both to compare.

import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFetcher } from '@open-stacks/fetcher';
import { createTransport } from '../src/transport.ts';
import type { Transport } from '../src/transport.ts';
import { cidOf } from './helpers.ts';

const BIG = 4 * 1024 * 1024;

let server: Server;
let origin: string;
let sockets: Socket[];
let requests: { method: string; url: string; headers: IncomingMessage['headers'] }[];
let transport: Transport;
/** Set by a test to hold answers back until it lets them go. */
let gate: Promise<void> | null;

function handle(req: IncomingMessage, res: ServerResponse): void {
  requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
  const path = (req.url ?? '').split('?')[0]!;
  if (path === '/moved') {
    res.writeHead(302, { location: 'https://elsewhere.example/ipfs/x' });
    res.end();
  } else if (path === '/json') {
    const body = JSON.stringify({ Providers: [], filler: 'x'.repeat(4000) });
    if (String(req.headers['accept-encoding'] ?? '').includes('gzip')) {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.end(gzipSync(body));
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body);
    }
  } else if (path === '/big') {
    res.writeHead(200, { 'content-type': 'application/vnd.ipld.raw', 'content-length': String(BIG) });
    res.end(Buffer.alloc(BIG, 7));
  } else if (path === '/empty') {
    res.writeHead(204);
    res.end();
  } else if (path === '/cut') {
    req.socket.destroy();
  } else if (path === '/odd') {
    res.writeHead(999, { 'content-length': '0' });
    res.end();
  } else if (path === '/no-length') {
    res.writeHead(req.url?.includes('missing') ? 404 : 200, { 'content-type': 'application/vnd.ipld.raw' });
    res.end(req.method === 'HEAD' ? undefined : 'block bytes');
  } else if (path === '/closing') {
    res.writeHead(200, { 'content-length': '11', connection: 'close' });
    res.end(req.method === 'HEAD' ? undefined : 'block bytes');
  } else {
    res.writeHead(200, { 'access-control-allow-origin': '*', 'content-type': 'application/vnd.ipld.raw', 'content-length': '11' });
    res.end(req.method === 'HEAD' ? undefined : 'block bytes');
  }
}

beforeEach(async () => {
  sockets = [];
  requests = [];
  gate = null;
  server = createServer((req, res) => {
    if (gate) void gate.then(() => handle(req, res));
    else handle(req, res);
  });
  server.on('connection', (socket) => sockets.push(socket));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  transport = createTransport();
});
afterEach(async () => {
  transport.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const open = (): number => sockets.filter((s) => !s.destroyed).length;
const serverBytes = (): number => sockets.reduce((sum, s) => sum + s.bytesRead + s.bytesWritten, 0);

describe('createTransport', () => {
  it('sends a run of HEAD requests over one connection', async () => {
    for (let i = 0; i < 30; i++) {
      const res = await transport.fetch(`${origin}/ipfs/cid${i}?format=raw`, { method: 'HEAD', headers: { Accept: 'application/vnd.ipld.raw' } });
      expect(res.status).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
      expect(res.body).toBeNull();
    }
    expect(requests).toHaveLength(30);
    expect(sockets).toHaveLength(1);
    expect(transport.wire(origin)!.connections).toBe(1);
  });

  it('keeps the connection when the fetcher cleans up after every answer', async () => {
    // The fetcher fires its abort signal once it has an answer. That must not cost the connection.
    const fetcher = createFetcher({ fetch: transport.fetch, gateways: [], routers: [] });
    for (let i = 0; i < 20; i++) {
      const [result] = await fetcher.probe(cidOf(`block ${i}`), [origin]);
      expect(result).toMatchObject({ ok: true, status: 200, allowOrigin: '*' });
    }
    expect(requests.every((r) => r.method === 'HEAD')).toBe(true);
    expect(sockets).toHaveLength(1);
  });

  it('keeps the connection after a HEAD answer that names no length', async () => {
    // Many servers leave the length out of an answer to HEAD. Node's client closes the connection after one.
    for (let i = 0; i < 10; i++) {
      const res = await transport.fetch(`${origin}/no-length?${i % 2 ? 'missing' : 'there'}`, { method: 'HEAD' });
      expect(res.status).toBe(i % 2 ? 404 : 200);
      expect(res.headers.has('content-length')).toBe(false);
    }
    // A GET in between still reads its body right, which shows the answers did not run into each other.
    expect(await (await transport.fetch(`${origin}/no-length`)).text()).toBe('block bytes');
    expect((await transport.fetch(`${origin}/no-length`, { method: 'HEAD' })).status).toBe(200);
    expect(sockets).toHaveLength(1);
  });

  it('opens a new connection when the server says it is closing this one', async () => {
    for (let i = 0; i < 3; i++) expect((await transport.fetch(`${origin}/closing`, { method: 'HEAD' })).status).toBe(200);
    expect(sockets).toHaveLength(3);
  });

  it('opens no more connections to a host than it is allowed', async () => {
    transport.close();
    transport = createTransport({ maxConnections: 3 });
    let release = (): void => undefined;
    gate = new Promise((resolve) => (release = resolve));
    const all = Promise.all(Array.from({ length: 12 }, (_, i) => transport.fetch(`${origin}/ipfs/cid${i}`, { method: 'HEAD' })));
    await pause(60);
    expect(requests).toHaveLength(0);
    expect(open()).toBe(3);
    gate = null;
    release();
    expect((await all).map((res) => res.status)).toEqual(Array(12).fill(200));
    expect(sockets).toHaveLength(3);
  });

  it('counts the bytes the connections carried, both ways', async () => {
    expect(transport.wire(origin)).toBeUndefined();
    for (let i = 0; i < 5; i++) await transport.fetch(`${origin}/ipfs/cid${i}?format=raw`, { method: 'HEAD', headers: { 'user-agent': 'test/1' } });
    await (await transport.fetch(`${origin}/json`)).text();
    await pause(20);
    const wire = transport.wire(origin)!;
    expect(wire.bytes).toBe(serverBytes());
    expect(wire.bytes).toBeGreaterThan(6 * 150);
    // The count holds once the connections have closed.
    transport.close();
    await pause(20);
    expect(transport.wire(origin)).toEqual(wire);
  });

  it('sends only the headers it was given, and asks for a compressed body on GET', async () => {
    await transport.fetch(`${origin}/ipfs/a`, { method: 'HEAD', headers: { Accept: 'application/vnd.ipld.raw', 'User-Agent': 'test/1' } });
    await (await transport.fetch(`${origin}/ipfs/a`, { headers: { 'User-Agent': 'test/1' } })).text();
    expect(Object.keys(requests[0]!.headers).sort()).toEqual(['accept', 'connection', 'host', 'user-agent']);
    expect(requests[0]!.headers).toMatchObject({ accept: 'application/vnd.ipld.raw', 'user-agent': 'test/1', connection: 'keep-alive' });
    expect(Object.keys(requests[1]!.headers).sort()).toEqual(['accept-encoding', 'connection', 'host', 'user-agent']);
  });

  it('reads a GET body, unpacks gzip, and keeps the connection', async () => {
    for (let i = 0; i < 3; i++) {
      const res = await transport.fetch(`${origin}/json`, { headers: { Accept: 'application/json' } });
      const json = (await res.json()) as { filler: string };
      expect(json.filler).toHaveLength(4000);
    }
    expect((await (await transport.fetch(`${origin}/ipfs/a`)).text())).toBe('block bytes');
    expect(sockets).toHaveLength(1);
    // The compressed answers were a fraction of the 4,000 bytes each one unpacked to.
    expect(transport.wire(origin)!.bytes).toBeLessThan(3000);
  });

  it('stops a download when the body is canceled', async () => {
    const res = await transport.fetch(`${origin}/big`);
    expect(res.status).toBe(200);
    await res.body!.cancel();
    await pause(50);
    expect(open()).toBe(0);
    expect(transport.wire(origin)!.bytes).toBeLessThan(BIG / 2);
    // The next request gets a new connection.
    expect((await transport.fetch(`${origin}/ipfs/a`, { method: 'HEAD' })).status).toBe(200);
    expect(sockets).toHaveLength(2);
  });

  it('stops a download when the signal fires', async () => {
    const ctl = new AbortController();
    const res = await transport.fetch(`${origin}/big`, { signal: ctl.signal });
    const reader = res.body!.getReader();
    await reader.read();
    ctl.abort();
    await expect(
      (async () => {
        for (;;) if ((await reader.read()).done) return;
      })(),
    ).rejects.toThrow();
    await pause(50);
    expect(open()).toBe(0);
    expect(transport.wire(origin)!.bytes).toBeLessThan(BIG);
  });

  it('gives up a request that is waiting when the signal fires', async () => {
    gate = new Promise(() => undefined);
    const ctl = new AbortController();
    const waiting = transport.fetch(`${origin}/ipfs/a`, { method: 'HEAD', signal: ctl.signal });
    await pause(30);
    ctl.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    await pause(30);
    expect(open()).toBe(0);
    // A signal that has already fired sends nothing at all.
    const before = requests.length;
    await expect(transport.fetch(`${origin}/ipfs/a`, { method: 'HEAD', signal: ctl.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(requests).toHaveLength(before);
  });

  it('hands back a redirect instead of following it', async () => {
    const res = await transport.fetch(`${origin}/moved`, { method: 'HEAD' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://elsewhere.example/ipfs/x');
    expect(requests).toHaveLength(1);
  });

  it('answers with no body for a status that has none', async () => {
    const res = await transport.fetch(`${origin}/empty`);
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
    expect((await transport.fetch(`${origin}/ipfs/a`, { method: 'HEAD' })).status).toBe(200);
    expect(sockets).toHaveLength(1);
  });

  it('rejects like fetch when the connection fails', async () => {
    await expect(transport.fetch(`${origin}/cut`, { method: 'HEAD' })).rejects.toBeInstanceOf(TypeError);
    // A status outside what `Response` can hold is no answer either.
    await expect(transport.fetch(`${origin}/odd`, { method: 'HEAD' })).rejects.toThrow('fetch failed (status 999)');
    await expect(transport.fetch(`${origin}/odd`)).rejects.toThrow('fetch failed (status 999)');
    await expect(transport.fetch('http://127.0.0.1:1/ipfs/a', { method: 'HEAD' })).rejects.toThrow(/fetch failed \(.*ECONNREFUSED/);
    // The fetcher reads such a failure as a network error and reports no status.
    const fetcher = createFetcher({ fetch: transport.fetch, gateways: [], routers: [] });
    const [result] = await fetcher.probe(cidOf('a'), ['http://127.0.0.1:1']);
    expect(result).toMatchObject({ ok: false });
    expect(result!.status).toBeUndefined();
  });

  it('refuses what a check never needs', async () => {
    await expect(transport.fetch(`${origin}/ipfs/a`, { method: 'POST' })).rejects.toThrow('POST requests are not supported');
    await expect(transport.fetch(`${origin}/ipfs/a`, { body: 'x' })).rejects.toThrow('requests with a body are not supported');
    await expect(transport.fetch('ftp://127.0.0.1/a')).rejects.toThrow('cannot fetch a ftp: address');
    expect(requests).toHaveLength(0);
  });

  it('closes a connection nothing has used for a while', async () => {
    transport.close();
    transport = createTransport({ idleMs: 80 });
    await transport.fetch(`${origin}/ipfs/a`, { method: 'HEAD' });
    await pause(20);
    expect(open()).toBe(1);
    await pause(200);
    expect(open()).toBe(0);
    await transport.fetch(`${origin}/ipfs/a`, { method: 'HEAD' });
    expect(transport.wire(origin)!.connections).toBe(2);
  });

  it('leaves a slow answer alone past the idle time', async () => {
    transport.close();
    transport = createTransport({ idleMs: 60 });
    let release = (): void => undefined;
    gate = new Promise((resolve) => (release = resolve));
    const slow = transport.fetch(`${origin}/ipfs/a`, { method: 'HEAD' });
    await pause(200);
    release();
    expect((await slow).status).toBe(200);
  });
});
