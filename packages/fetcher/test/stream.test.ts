import { describe, expect, it } from 'vitest';
import type { Progress } from '../src/index.ts';
import { GW1, GW2, HINT, HINT2, buildFile, bytesOf, digestOf, failure, openFile, readAll, sameBytes, tick, world } from './helpers.ts';

describe('stickiness', () => {
  it('asks the source that answered the root for every child, and nobody else', async () => {
    const content = bytesOf(20_000, 1);
    const dag = await buildFile(content, { chunkSize: 1000 });
    const { net, fetcher } = world();
    // The slower hint loses the race for the root and is not asked again.
    net.gateway(HINT, dag, () => ({ delayMs: 40 }));
    net.gateway(HINT2, dag, () => ({ delayMs: 2 }));
    net.gateway(GW1, dag);
    net.gateway(GW2, dag);

    const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT, HINT2] });
    expect(file.sources).toEqual([HINT2]);
    expect(sameBytes(await readAll(file.stream()), content)).toBe(true);

    expect(net.callsTo(HINT).map((c) => c.cid)).toEqual([dag.root]);
    expect(net.callsTo(HINT2)).toHaveLength(dag.blocks.size);
    expect(net.callsTo(GW1)).toHaveLength(0);
    expect(net.callsTo(GW2)).toHaveLength(0);
    expect(file.sources).toEqual([HINT2]);
  });

  it('sticks to the gateway that answered when there were no hints', async () => {
    const content = bytesOf(10_000, 2);
    const dag = await buildFile(content, { chunkSize: 1000 });
    const { net, fetcher } = world();
    net.gateway(GW1, dag, () => ({ delayMs: 40 }));
    net.gateway(GW2, dag, () => ({ delayMs: 2 }));

    const file = await openFile(fetcher, { cid: dag.root });
    expect(sameBytes(await readAll(file.stream()), content)).toBe(true);
    expect(net.callsTo(GW1).map((c) => c.cid)).toEqual([dag.root]);
    expect(net.callsTo(GW2)).toHaveLength(dag.blocks.size);
  });

  it('asks the sticky source first, then falls back for the one block it lacks', async () => {
    const content = bytesOf(12_000, 3);
    const dag = await buildFile(content, { chunkSize: 1000 });
    const missing = digestOf(dag.cids[5]!);
    const { net, fetcher } = world({ concurrency: 1 });
    net.gateway(HINT, dag, ({ digest }) => (digest === missing ? { reply: { type: 'status', status: 404 } } : undefined));
    net.gateway(GW1, dag);
    net.gateway(GW2, undefined);

    const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT] });
    expect(sameBytes(await readAll(file.stream()), content)).toBe(true);
    expect(file.sources).toEqual([HINT, GW1]);

    // The missing block went to the hint first and to the gateways only after it said no.
    const blockCalls = net.calls.filter((c) => c.kind === 'block');
    const forMissing = blockCalls.filter((c) => c.digest === missing).map((c) => c.origin);
    expect(forMissing[0]).toBe(HINT);
    expect(forMissing.slice(1).sort()).toEqual([GW1, GW2]);
    // Lacking one block does not cost the hint its place: everything else still came from it alone.
    const others = blockCalls.filter((c) => c.digest !== missing);
    expect(others).toHaveLength(dag.blocks.size - 1);
    expect(others.every((c) => c.origin === HINT)).toBe(true);
  });

  for (const [label, reply] of [
    ['starts throttling', { type: 'status', status: 429 }],
    ['stops answering', { type: 'hang' }],
    ['starts failing', { type: 'status', status: 502 }],
  ] as const) {
    it(`hands over to whoever fills in when the sticky source ${label}`, async () => {
      const content = bytesOf(12_000, 4);
      const dag = await buildFile(content, { chunkSize: 1000 });
      const { net, fetcher } = world({ concurrency: 1, timeoutMs: 40 });
      // Fine for the root and three more blocks, then trouble for good.
      net.gateway(HINT, dag, ({ n }) => (n >= 4 ? { reply } : undefined));
      net.gateway(GW1, dag);
      net.gateway(GW2, undefined);

      const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT] });
      expect(sameBytes(await readAll(file.stream()), content)).toBe(true);
      expect(file.sources).toEqual([HINT, GW1]);
      // One failed request was enough. The hint was not asked again for the remaining blocks.
      expect(net.callsTo(HINT)).toHaveLength(5);
      expect(net.callsTo(GW1)).toHaveLength(dag.blocks.size - 4);
      expect(net.callsTo(GW2)).toHaveLength(1);
    });
  }

  it('fails the stream with the origins tried when a child block is nowhere', async () => {
    const dag = await buildFile(bytesOf(6000, 4), { chunkSize: 1000 });
    const missing = digestOf(dag.cids[2]!);
    const gone = ({ digest }: { digest: string }) => (digest === missing ? { reply: { type: 'status', status: 404 } as const } : undefined);
    const { net, fetcher } = world();
    net.gateway(HINT, dag, gone);
    net.gateway(GW1, dag, gone);
    net.gateway(GW2, dag, gone);

    const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT] });
    const err = await failure(readAll(file.stream()));
    // The root was served, so this is not "nobody lists it" even though the routers list no one.
    expect(err.code).toBe('unreachable');
    expect(err.cid).toBe(dag.cids[2]);
    expect(err.origins.slice(0, 3).sort()).toEqual([GW1, GW2, HINT].sort());
    await tick(0);
    expect(net.inFlight).toBe(0);
  });
});

describe('ordering and concurrency', () => {
  it('delivers bytes in order when responses come back out of order', async () => {
    const content = bytesOf(60 * 500 + 123, 5);
    const dag = await buildFile(content, { chunkSize: 500 });
    const { net, fetcher } = world({ concurrency: 4 });
    // Each block gets its own delay between 0 and 24 ms, so later blocks often finish first.
    net.gateway(HINT, dag, ({ digest }) => ({ delayMs: Number.parseInt(digest.slice(0, 2), 16) % 25 }));

    const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT] });
    const chunks: number[] = [];
    const reader = file.stream().getReader();
    const parts: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value.length);
      parts.push(value);
    }
    const out = new Uint8Array(content.length);
    let offset = 0;
    for (const p of parts) {
      out.set(p, offset);
      offset += p.length;
    }
    expect(sameBytes(out, content)).toBe(true);
    expect(chunks).toHaveLength(61);
    expect(net.maxInFlight).toBeGreaterThanOrEqual(2);
    expect(net.maxInFlight).toBeLessThanOrEqual(4);
  });

  it('never has more requests open than the configured concurrency', async () => {
    for (const concurrency of [1, 2, 7]) {
      const content = bytesOf(250 * 200, 6 + concurrency);
      const dag = await buildFile(content, { chunkSize: 200 });
      const { net, fetcher } = world({ concurrency });
      net.gateway(HINT, dag, ({ n }) => ({ delayMs: (n * 7) % 5 }));
      const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT] });
      expect(sameBytes(await readAll(file.stream()), content)).toBe(true);
      expect(net.maxInFlight).toBeLessThanOrEqual(concurrency);
      expect(net.maxInFlight).toBeGreaterThanOrEqual(Math.min(concurrency, 2));
    }
  });

  it('fetches only a few blocks ahead of a reader that stops reading', async () => {
    const content = bytesOf(300 * 100, 20);
    const dag = await buildFile(content, { chunkSize: 100 });
    expect(dag.blocks.size).toBe(303);
    const { net, fetcher } = world({ concurrency: 4 });
    net.gateway(HINT, dag);

    const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT] });
    const reader = file.stream().getReader();
    await reader.read();
    await tick(40);
    // Root, the two inner nodes, the chunk that was read, one waiting in the stream, and a window of four.
    expect(net.calls.length).toBeLessThanOrEqual(10);
    await reader.cancel();
    await tick(10);
    expect(net.calls.length).toBeLessThanOrEqual(10);
  });
});

describe('progress', () => {
  it('reports bytes, the total from the root, and blocks, ending at the full counts', async () => {
    const content = bytesOf(200 * 256 + 77, 30);
    const dag = await buildFile(content, { chunkSize: 256 });
    const { net, fetcher } = world();
    net.gateway(HINT, dag, ({ n }) => ({ delayMs: n % 3 }));

    const seen: Progress[] = [];
    const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT], onProgress: (p) => seen.push({ ...p }) });
    expect(seen).toHaveLength(0);
    await readAll(file.stream());

    expect(seen.length).toBeGreaterThanOrEqual(201);
    expect(seen.every((p) => p.total === content.length)).toBe(true);
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i]!.bytes).toBeGreaterThanOrEqual(seen[i - 1]!.bytes);
      expect(seen[i]!.blocks).toBeGreaterThanOrEqual(seen[i - 1]!.blocks);
    }
    const last = seen[seen.length - 1]!;
    expect(last.bytes).toBe(content.length);
    expect(last.blocks).toBe(dag.blocks.size);
  });

  it('reports a single-block file in one step', async () => {
    const content = bytesOf(999, 31);
    const dag = await buildFile(content);
    const { net, fetcher } = world();
    net.gateway(HINT, dag);
    const seen: Progress[] = [];
    const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT], onProgress: (p) => seen.push(p) });
    await file.blob();
    expect(seen).toEqual([{ bytes: 999, total: 999, blocks: 1 }]);
  });
});

describe('cancellation', () => {
  it('stops mid-stream on abort, cancels requests in flight and asks for nothing more', async () => {
    const content = bytesOf(100 * 300, 40);
    const dag = await buildFile(content, { chunkSize: 300 });
    const { net, fetcher } = world({ concurrency: 4 });
    net.gateway(HINT, dag, () => ({ delayMs: 50 }));

    const ctl = new AbortController();
    const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT], signal: ctl.signal });
    const reader = file.stream().getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await tick(5);
    expect(net.inFlight).toBeGreaterThan(0);

    ctl.abort();
    const err = await failure(reader.read());
    expect(err.code).toBe('aborted');
    expect(err.message).toBe('The download was canceled.');

    await tick(0);
    expect(net.inFlight).toBe(0);
    expect(net.calls.some((c) => c.aborted)).toBe(true);
    const callsAtAbort = net.calls.length;
    await tick(60);
    expect(net.calls.length).toBe(callsAtAbort);
    expect(callsAtAbort).toBeLessThan(dag.blocks.size);
  });

  it('errors an idle stream as soon as the signal fires', async () => {
    const dag = await buildFile(bytesOf(5000, 41), { chunkSize: 500 });
    const { net, fetcher } = world();
    net.gateway(HINT, dag);
    const ctl = new AbortController();
    const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT], signal: ctl.signal });
    const stream = file.stream();
    await tick(10);
    ctl.abort();
    expect((await failure(stream.getReader().read())).code).toBe('aborted');
    // A stream asked for after the abort fails the same way, without touching the network.
    const calls = net.calls.length;
    expect((await failure(readAll(file.stream()))).code).toBe('aborted');
    expect(net.calls.length).toBe(calls);
  });

  it('rejects open when the signal is already aborted, without any request', async () => {
    const dag = await buildFile(bytesOf(100, 42));
    const { net, fetcher } = world();
    net.gateway(HINT, dag);
    const err = await failure(fetcher.open({ cid: dag.root }, { hints: [HINT], signal: AbortSignal.abort() }));
    expect(err.code).toBe('aborted');
    expect(net.calls).toHaveLength(0);
  });

  it('rejects open promptly when aborted while a source is hanging', async () => {
    const dag = await buildFile(bytesOf(100, 43));
    const { net, fetcher } = world({ timeoutMs: 5000 });
    net.gateway(HINT, dag, () => ({ reply: { type: 'hang' } }));
    const ctl = new AbortController();
    const pending = failure(fetcher.open({ cid: dag.root }, { hints: [HINT], signal: ctl.signal }));
    await tick(10);
    ctl.abort();
    const err = await pending;
    expect(err.code).toBe('aborted');
    expect(net.calls[0]!.aborted).toBe(true);
    expect(net.inFlight).toBe(0);
  });

  it('cancels requests in flight when the reader cancels the stream', async () => {
    const dag = await buildFile(bytesOf(50 * 300, 44), { chunkSize: 300 });
    const { net, fetcher } = world();
    net.gateway(HINT, dag, () => ({ delayMs: 50 }));
    const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT] });
    const reader = file.stream().getReader();
    await reader.read();
    await tick(5);
    expect(net.inFlight).toBeGreaterThan(0);
    await reader.cancel();
    await tick(0);
    expect(net.inFlight).toBe(0);
    const calls = net.calls.length;
    await tick(60);
    expect(net.calls.length).toBe(calls);
  });
});
