import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CID } from 'multiformats/cid';
import * as Digest from 'multiformats/hashes/digest';
import { afterEach, describe, expect, it } from 'vitest';
import { BlockFetcher, StopRun, pool } from '../src/net.ts';

// A stand-in gateway on localhost. Nothing here touches the real network.
type Answer = { status: number; body?: Uint8Array; headers?: Record<string, string> };

const servers: Server[] = [];

async function gateway(answer: (path: string, headers: Record<string, unknown>) => Answer): Promise<{ origin: string; hits: number[] }> {
  const hits: number[] = [];
  const server = createServer((req, res) => {
    hits.push(Date.now());
    const { status, body, headers } = answer(req.url ?? '', req.headers);
    res.writeHead(status, headers);
    res.end(body);
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((closed) => server.close(closed))));
});

const block = new TextEncoder().encode('a made-up block');
const cid = CID.createV1(0x70, Digest.create(0x12, createHash('sha256').update(block).digest()));

function fetcher(overrides: Partial<ConstructorParameters<typeof BlockFetcher>[0]> = {}): BlockFetcher {
  return new BlockFetcher({
    userAgent: 'open-stacks-ingest/test',
    rps: 200,
    timeoutMs: 2000,
    maxBodyBytes: 1000,
    refusalLimit: 3,
    failureLimit: 4,
    budgetBytes: 1_000_000,
    refusalPauseMs: 5,
    backoffMs: 5,
    ...overrides,
  });
}

describe('BlockFetcher', () => {
  it('asks for the raw block with the ingest user agent and returns verified bytes', async () => {
    const seen: { path: string; headers: Record<string, unknown> }[] = [];
    const host = await gateway((path, headers) => {
      seen.push({ path, headers });
      return { status: 200, body: block };
    });
    const got = await fetcher().fetchBlock(cid, [host.origin]);
    expect('bytes' in got && Buffer.from(got.bytes).equals(block)).toBe(true);
    expect(seen[0]!.path).toBe(`/ipfs/${cid.toString()}?format=raw`);
    expect(seen[0]!.headers['accept']).toBe('application/vnd.ipld.raw');
    expect(seen[0]!.headers['user-agent']).toBe('open-stacks-ingest/test');
  });

  it('rejects bytes that do not hash to the CID and moves to the next host', async () => {
    const liar = await gateway(() => ({ status: 200, body: new TextEncoder().encode('something else') }));
    const honest = await gateway(() => ({ status: 200, body: block }));
    const blocks = fetcher();
    const got = await blocks.fetchBlock(cid, [liar.origin, honest.origin]);
    expect('origin' in got && got.origin).toBe(honest.origin);
    expect(blocks.stats()[liar.origin]!.hashMismatches).toBe(1);
  });

  it('starts with the host it is told to start with', async () => {
    const a = await gateway(() => ({ status: 200, body: block }));
    const b = await gateway(() => ({ status: 200, body: block }));
    const blocks = fetcher();
    await blocks.fetchBlock(cid, [a.origin, b.origin], 1);
    expect([a.hits.length, b.hits.length]).toEqual([0, 1]);
  });

  it('retries a failing host and reports every attempt when nothing works', async () => {
    const broken = await gateway(() => ({ status: 404 }));
    const got = await fetcher().fetchBlock(cid, [broken.origin], 0, 3);
    expect('failed' in got && got.failed).toEqual(Array.from({ length: 3 }, () => `${broken.origin}: HTTP 404`));
    expect(broken.hits).toHaveLength(3);
  });

  it('stops the run when a host keeps answering 429', async () => {
    const busy = await gateway(() => ({ status: 429, headers: { 'retry-after': '0' } }));
    const blocks = fetcher({ refusalLimit: 3 });
    await expect(pool([1, 2, 3, 4, 5, 6], 1, async () => void (await blocks.fetchBlock(cid, [busy.origin], 0, 1)))).rejects.toThrow(StopRun);
    expect(busy.hits).toHaveLength(3);
    await expect(blocks.fetchBlock(cid, [busy.origin])).rejects.toThrow(/429 3 times in a row/);
    expect(busy.hits).toHaveLength(3);
  });

  it('stops the run when a host keeps failing', async () => {
    const down = await gateway(() => ({ status: 503 }));
    await expect(fetcher({ failureLimit: 4 }).fetchBlock(cid, [down.origin], 0, 10)).rejects.toThrow(/failed 4 times in a row/);
    expect(down.hits).toHaveLength(4);
  });

  it('refuses a body over the size cap', async () => {
    const big = await gateway(() => ({ status: 200, body: new Uint8Array(5000) }));
    const got = await fetcher({ maxBodyBytes: 1000 }).fetchBlock(cid, [big.origin], 0, 1);
    expect('failed' in got && got.failed[0]).toMatch(/over the 1000 byte cap/);
  });

  it('stops when the byte budget is used up', async () => {
    const host = await gateway(() => ({ status: 200, body: block }));
    const blocks = fetcher({ budgetBytes: 1 });
    await blocks.fetchBlock(cid, [host.origin]);
    await expect(blocks.fetchBlock(cid, [host.origin])).rejects.toThrow(/budget/);
    expect(host.hits).toHaveLength(1);
  });

  it('spaces requests to one host by the rate limit, however many callers wait', async () => {
    const host = await gateway(() => ({ status: 200, body: block }));
    const blocks = fetcher({ rps: 20 });
    await pool([1, 2, 3, 4, 5, 6], 6, async () => void (await blocks.fetchBlock(cid, [host.origin])));
    expect(host.hits).toHaveLength(6);
    const gaps = host.hits.slice(1).map((at, i) => at - host.hits[i]!);
    // 20 a second with the built-in margin is 55 ms apart; allow for timer slack.
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(40);
    expect(host.hits.at(-1)! - host.hits[0]!).toBeGreaterThanOrEqual(5 * 50);
  });
});
