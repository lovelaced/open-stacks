import { CID } from 'multiformats/cid';
import * as Digest from 'multiformats/hashes/digest';
import { describe, expect, it } from 'vitest';
import { MAX_BLOCK_BYTES } from '../src/index.ts';
import type { Reply, Script } from './helpers.ts';
import {
  BULLETIN_GW,
  BULLETIN_RPC,
  GW1,
  GW2,
  HINT,
  HINT2,
  PROVIDER,
  ROUTER1,
  ROUTER2,
  blake2b,
  buildFile,
  bytesOf,
  digestOf,
  failure,
  hex,
  openFile,
  provider,
  rawCid,
  readAll,
  sameBytes,
  sha256,
  world,
} from './helpers.ts';

const always =
  (reply: Reply): Script =>
  () => ({ reply });

describe('getBlock', () => {
  it('races the sources, takes the first good answer and cancels the rest', async () => {
    const block = bytesOf(2000, 1);
    const cid = await rawCid(block);
    const blocks = new Map([[digestOf(cid), block]]);
    const { net, fetcher } = world();
    net.gateway(HINT, blocks, () => ({ delayMs: 120 }));
    net.gateway(HINT2, blocks, () => ({ delayMs: 5 }));

    const got = await fetcher.getBlock(cid, [HINT, HINT2]);
    expect(got.origin).toBe(HINT2);
    expect(sameBytes(got.bytes, block)).toBe(true);
    expect(net.callsTo(HINT)).toHaveLength(1);
    expect(net.callsTo(HINT)[0]!.aborted).toBe(true);
    expect(net.inFlight).toBe(0);
  });

  it('skips a wrong answer that arrives first and keeps waiting for a good one', async () => {
    const block = bytesOf(2000, 2);
    const cid = await rawCid(block);
    const blocks = new Map([[digestOf(cid), block]]);
    const { net, fetcher } = world();
    net.gateway(HINT, blocks, always({ type: 'wrong' }));
    net.gateway(HINT2, blocks, () => ({ delayMs: 30 }));

    const got = await fetcher.getBlock(cid, [HINT, HINT2]);
    expect(got.origin).toBe(HINT2);
    expect(fetcher.badOrigins()).toEqual([HINT]);
  });

  it('gives up on a source that hangs and reports it', async () => {
    const block = bytesOf(100, 3);
    const cid = await rawCid(block);
    const { net, fetcher } = world({ timeoutMs: 40 });
    net.gateway(HINT, undefined, always({ type: 'hang' }));

    const err = await failure(fetcher.getBlock(cid, [HINT]));
    expect(err.code).toBe('unreachable');
    expect(err.attempts).toHaveLength(1);
    expect(err.attempts[0]!.outcome).toBe('timeout');
    expect(net.calls[0]!.aborted).toBe(true);
  });

  it('answers for a CID that carries its own bytes without asking anyone', async () => {
    const inline = new TextEncoder().encode('tiny');
    const cid = CID.createV1(0x55, Digest.create(0x00, inline)).toString();
    const { net, fetcher } = world();
    const got = await fetcher.getBlock(cid, [HINT]);
    expect(sameBytes(got.bytes, inline)).toBe(true);
    expect(got.origin).toBeUndefined();
    expect(net.calls).toHaveLength(0);
  });
});

describe('CIDs that carry their own bytes', () => {
  it('opens as a file without asking anyone', async () => {
    const inline = new TextEncoder().encode('small enough to live inside the CID');
    const cid = CID.createV1(0x55, Digest.create(0x00, inline)).toString();
    const { net, fetcher } = world();
    const file = await openFile(fetcher, { cid }, { hints: [HINT] });
    expect(file.size).toBe(inline.length);
    expect(file.sources).toEqual([]);
    expect(sameBytes(await readAll(file.stream()), inline)).toBe(true);
    expect(net.calls).toHaveLength(0);
  });
});

describe('integrity', () => {
  it('rejects a tampered block and uses the next source', async () => {
    const content = bytesOf(4000, 4);
    const dag = await buildFile(content, { chunkSize: 1000 });
    const { net, fetcher } = world();
    net.gateway(HINT, dag, always({ type: 'wrong' }));
    net.gateway(HINT2, dag);

    const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT, HINT2] });
    expect(sameBytes(await readAll(file.stream()), content)).toBe(true);
    expect(file.sources).toEqual([HINT2]);
    expect(fetcher.badOrigins()).toEqual([HINT]);
    // Marked bad on its first answer and never asked again.
    expect(net.callsTo(HINT)).toHaveLength(1);

    await openFile(fetcher, { cid: dag.root }, { hints: [HINT, HINT2] });
    expect(net.callsTo(HINT)).toHaveLength(1);
  });

  it('moves on to the gateways when the only hint sends wrong bytes', async () => {
    const content = bytesOf(900, 5);
    const dag = await buildFile(content);
    const { net, fetcher } = world();
    net.gateway(HINT, dag, always({ type: 'wrong' }));
    net.gateway(GW1, dag);
    net.gateway(GW2, undefined);

    const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT] });
    expect(sameBytes(await readAll(file.stream()), content)).toBe(true);
    expect(file.sources).toEqual([GW1]);
  });

  it('recovers when one child block is tampered with mid-file', async () => {
    const content = bytesOf(8000, 6);
    const dag = await buildFile(content, { chunkSize: 1000 });
    const victim = digestOf(dag.cids[3]!);
    const { net, fetcher } = world();
    net.gateway(HINT, dag, ({ digest }) => (digest === victim ? { reply: { type: 'wrong' } } : undefined));
    net.gateway(GW1, dag);
    net.gateway(GW2, dag);

    const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT] });
    expect(sameBytes(await readAll(file.stream()), content)).toBe(true);
    expect(fetcher.badOrigins()).toEqual([HINT]);
    expect(file.sources[0]).toBe(HINT);
    expect(file.sources.length).toBeGreaterThan(1);
  });

  it('fails with "integrity" when every source sends wrong bytes', async () => {
    const dag = await buildFile(bytesOf(500, 7));
    const { net, fetcher } = world();
    for (const origin of [HINT, GW1, GW2, PROVIDER]) net.gateway(origin, dag, always({ type: 'wrong' }));
    net.router(ROUTER1, () => ({ Providers: [provider('p1', ['/dns/provider.test/tcp/443/https'])] }));

    const err = await failure(fetcher.open({ cid: dag.root }, { hints: [HINT] }));
    expect(err.code).toBe('integrity');
    expect(err.cid).toBe(dag.root);
    const blockAttempts = err.attempts.filter((a) => a.kind !== 'router');
    expect(blockAttempts.map((a) => a.origin).sort()).toEqual([GW1, GW2, HINT, PROVIDER].sort());
    expect(blockAttempts.every((a) => a.outcome === 'hash-mismatch')).toBe(true);
    expect(fetcher.badOrigins().sort()).toEqual([GW1, GW2, HINT, PROVIDER].sort());

    // Later requests still say "integrity": every source is known to lie, so none is asked.
    const before = net.calls.filter((c) => c.kind !== 'router').length;
    const again = await failure(fetcher.open({ cid: dag.root }, { hints: [HINT] }));
    expect(again.code).toBe('integrity');
    expect(again.attempts.filter((a) => a.kind !== 'router').every((a) => a.outcome === 'skipped')).toBe(true);
    expect(net.calls.filter((c) => c.kind !== 'router').length).toBe(before);
  });

  it('does not blame integrity when a liar is only one of several failures', async () => {
    const dag = await buildFile(bytesOf(500, 8));
    const { net, fetcher } = world();
    net.gateway(HINT, dag, always({ type: 'wrong' }));
    net.gateway(GW1, undefined);
    net.gateway(GW2, undefined);

    const err = await failure(fetcher.open({ cid: dag.root }, { hints: [HINT] }));
    expect(err.code).toBe('no-providers');
    expect(err.attempts.find((a) => a.origin === HINT)!.outcome).toBe('hash-mismatch');
  });
});

describe('error codes', () => {
  it('says "no-providers" when the routers list nobody', async () => {
    const dag = await buildFile(bytesOf(500, 9));
    const { net, fetcher } = world();
    net.gateway(HINT, undefined);
    net.gateway(GW1, undefined);
    net.gateway(GW2, undefined, always({ type: 'status', status: 504 }));
    net.router(ROUTER2, () => 404);

    const err = await failure(fetcher.open({ cid: dag.root }, { hints: [HINT] }));
    expect(err.code).toBe('no-providers');
    expect(err.origins).toEqual([HINT, GW1, GW2, ROUTER1, ROUTER2]);
    const said = Object.fromEntries(err.attempts.map((a) => [a.origin, a]));
    expect(said[HINT]!.status).toBe(404);
    expect(said[HINT]!.detail).toBe('HTTP 404 (does not have it)');
    expect(said[GW2]!.status).toBe(504);
    expect(said[ROUTER1]!.detail).toBe('Lists no one for this content');
    expect(err.message).toBe('No one on the network lists this file right now.');
  });

  it('says "unreachable" when providers are listed but none speaks HTTPS', async () => {
    const dag = await buildFile(bytesOf(500, 10));
    const { net, fetcher } = world();
    net.gateway(GW1, undefined);
    net.gateway(GW2, undefined);
    net.router(ROUTER1, () => ({
      Providers: [provider('p1', ['/ip4/203.0.113.7/tcp/4001', '/ip4/203.0.113.7/udp/4001/quic-v1'])],
    }));

    const err = await failure(fetcher.open({ cid: dag.root }));
    expect(err.code).toBe('unreachable');
    expect(err.attempts.find((a) => a.origin === ROUTER1)!.detail).toBe('Lists 1 provider, 0 reachable over HTTPS');
  });

  it('says "unreachable" when the listed HTTPS provider does not answer', async () => {
    const dag = await buildFile(bytesOf(500, 11));
    const { net, fetcher } = world();
    net.gateway(GW1, undefined);
    net.gateway(GW2, undefined);
    net.gateway(PROVIDER, undefined, always({ type: 'network' }));
    net.router(ROUTER1, () => ({ Providers: [provider('p1', ['/dns/provider.test/tcp/443/https'])] }));

    const err = await failure(fetcher.open({ cid: dag.root }));
    expect(err.code).toBe('unreachable');
    expect(err.attempts.find((a) => a.origin === PROVIDER)!.outcome).toBe('network-error');
  });

  it('says "unreachable", not "no-providers", when the routers could not be asked', async () => {
    const dag = await buildFile(bytesOf(500, 12));
    const { net, fetcher } = world();
    net.gateway(GW1, undefined);
    net.gateway(GW2, undefined);
    net.router(ROUTER1, () => 500);
    net.router(ROUTER2, () => 'hang');

    const err = await failure(fetcher.open({ cid: dag.root }));
    expect(err.code).toBe('unreachable');
    expect(err.attempts.find((a) => a.origin === ROUTER2)!.outcome).toBe('timeout');
  });

  it('says "rate-limited" when every source answers 429', async () => {
    const dag = await buildFile(bytesOf(500, 13));
    const { net, fetcher } = world();
    for (const origin of [HINT, GW1, GW2]) net.gateway(origin, dag, always({ type: 'status', status: 429 }));

    const err = await failure(fetcher.open({ cid: dag.root }, { hints: [HINT] }));
    expect(err.code).toBe('rate-limited');
    expect(err.attempts.filter((a) => a.status === 429).map((a) => a.origin)).toEqual([HINT, GW1, GW2]);
    expect(fetcher.badOrigins()).toEqual([]);
  });

  it('says "rate-limited" when the one source that has it is throttling', async () => {
    const dag = await buildFile(bytesOf(500, 14));
    const { net, fetcher } = world();
    net.gateway(HINT, dag, always({ type: 'status', status: 429 }));
    net.gateway(GW1, undefined);
    net.gateway(GW2, undefined);

    const err = await failure(fetcher.open({ cid: dag.root }, { hints: [HINT] }));
    expect(err.code).toBe('rate-limited');
  });

  it('says "no-providers" when every router answers 404', async () => {
    const dag = await buildFile(bytesOf(500, 33));
    const { net, fetcher } = world({ gateways: [] });
    net.router(ROUTER1, () => 404);
    net.router(ROUTER2, () => 404);
    const err = await failure(fetcher.open({ cid: dag.root }));
    expect(err.code).toBe('no-providers');
  });

  it('says "unsupported" for a codec it cannot walk, before any request', async () => {
    const digest = Digest.create(0x12, await sha256(bytesOf(10, 15)));
    const dagCbor = CID.createV1(0x71, digest).toString();
    const { net, fetcher } = world();
    const err = await failure(fetcher.open({ cid: dagCbor }, { hints: [HINT] }));
    expect(err.code).toBe('unsupported');
    expect(net.calls).toHaveLength(0);
  });

  it('says "unsupported" for a hash it has no function for, before any request', async () => {
    const sha512 = CID.createV1(0x55, Digest.create(0x13, new Uint8Array(64))).toString();
    const { net, fetcher } = world();
    const err = await failure(fetcher.open({ cid: sha512 }, { hints: [HINT] }));
    expect(err.code).toBe('unsupported');
    expect(err.message).toContain('0x13');
    expect(net.calls).toHaveLength(0);
  });

  it('says "invalid-cid" for text that is not a CID', async () => {
    const { fetcher } = world();
    expect((await failure(fetcher.open({ cid: 'not-a-cid' }))).code).toBe('invalid-cid');
    expect((await failure(fetcher.getBlock('', [HINT]))).code).toBe('invalid-cid');
  });
});

describe('block size limit', () => {
  it('accepts a block of exactly 2 MiB', async () => {
    const block = bytesOf(MAX_BLOCK_BYTES, 16);
    const cid = await rawCid(block);
    const { net, fetcher } = world();
    net.gateway(HINT, new Map([[digestOf(cid), block]]));
    const file = await openFile(fetcher, { cid }, { hints: [HINT] });
    expect(file.size).toBe(2 * 1024 * 1024);
  });

  for (const [label, noLength] of [
    ['announced in Content-Length', false],
    ['streamed without a length', true],
  ] as const) {
    it(`rejects a block one byte over 2 MiB (${label})`, async () => {
      const block = bytesOf(MAX_BLOCK_BYTES + 1, 17);
      const cid = await rawCid(block);
      const { net, fetcher } = world();
      for (const origin of [HINT, GW1, GW2]) {
        net.gateway(origin, undefined, always({ type: 'bytes', bytes: block, noLength }));
      }
      const err = await failure(fetcher.open({ cid }, { hints: [HINT] }));
      expect(err.code).toBe('too-large');
      expect(err.attempts.filter((a) => a.outcome === 'too-large')).toHaveLength(3);
      expect(err.attempts[0]!.detail).toBe('Sent more than 2 MiB');
      // With a length up front nothing is downloaded. Without one, the download stops at the limit.
      const taken = net.calls.filter((c) => c.kind === 'block').map((c) => c.taken);
      expect(taken).toHaveLength(3);
      if (noLength) expect(Math.max(...taken)).toBeLessThanOrEqual(MAX_BLOCK_BYTES + 2 * 64 * 1024);
      else expect(taken).toEqual([0, 0, 0]);
      // Too large is not the same as wrong, so nobody is marked bad for this.
      expect(fetcher.badOrigins()).toEqual([]);
    });
  }

  it('rejects an oversized block from the chain RPC too', async () => {
    const block = bytesOf(MAX_BLOCK_BYTES + 1, 18);
    const cid = await rawCid(block);
    const { net, fetcher } = world({ gateways: [] });
    net.gateway(BULLETIN_GW, undefined);
    net.rpc(BULLETIN_RPC, new Map([[digestOf(cid), block]]));
    const err = await failure(fetcher.open({ cid }, { onBulletin: true }));
    expect(err.code).toBe('too-large');
  });
});

describe('source order', () => {
  it('asks hints first and nobody else when a hint answers', async () => {
    const content = bytesOf(3000, 19);
    const dag = await buildFile(content, { chunkSize: 1000 });
    const { net, fetcher } = world();
    for (const origin of [HINT, GW1, GW2]) net.gateway(origin, dag);

    const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT] });
    await readAll(file.stream());
    expect(net.calls.every((c) => c.origin === HINT)).toBe(true);
    expect(file.sources).toEqual([HINT]);
  });

  it('goes hints, then gateways, then looked-up providers', async () => {
    const content = bytesOf(700, 20);
    const dag = await buildFile(content);
    const { net, fetcher } = world();
    net.gateway(HINT, undefined);
    net.gateway(GW1, undefined);
    net.gateway(GW2, undefined);
    net.gateway(PROVIDER, dag);
    net.router(ROUTER1, () => ({
      Providers: [provider('p1', ['/ip4/203.0.113.7/tcp/4001', '/dns/provider.test/tcp/443/https'], ['transport-ipfs-gateway-http'])],
    }));

    const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT] });
    expect(sameBytes(await readAll(file.stream()), content)).toBe(true);
    expect(file.sources).toEqual([PROVIDER]);

    const firstCall = (origin: string): number => net.calls.findIndex((c) => c.origin === origin);
    expect(firstCall(HINT)).toBe(0);
    expect(firstCall(GW1)).toBeGreaterThan(firstCall(HINT));
    expect(firstCall(GW2)).toBeGreaterThan(firstCall(HINT));
    expect(firstCall(PROVIDER)).toBeGreaterThan(Math.max(firstCall(GW1), firstCall(GW2), firstCall(ROUTER1)));
    // The routers were asked about the root CID.
    expect(net.callsTo(ROUTER1)[0]!.cid).toBe(dag.root);
    expect(net.callsTo(ROUTER1)[0]!.accept).toBe('application/json');
  });

  it('looks up providers right away when there are no hints', async () => {
    const content = bytesOf(700, 21);
    const dag = await buildFile(content);
    const { net, fetcher } = world();
    net.gateway(GW1, undefined, always({ type: 'hang' }));
    net.gateway(GW2, undefined, always({ type: 'hang' }));
    net.gateway(PROVIDER, dag);
    net.router(ROUTER2, () => ({ Providers: [provider('p1', ['/dns4/provider.test/tcp/443/tls/http'])] }));

    const pending = openFile(fetcher, { cid: dag.root });
    // The gateways are still hanging, and the routers have already been asked.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(net.callsTo(ROUTER1)).toHaveLength(1);
    expect(net.callsTo(ROUTER2)).toHaveLength(1);
    expect(net.callsTo(PROVIDER)).toHaveLength(0);

    const file = await pending;
    expect(sameBytes(await readAll(file.stream()), content)).toBe(true);
    expect(file.sources).toEqual([PROVIDER]);
  });

  it('does not ask a provider that was already tried as a hint', async () => {
    const dag = await buildFile(bytesOf(700, 22));
    const { net, fetcher } = world();
    net.gateway(HINT, undefined);
    net.gateway(GW1, undefined);
    net.gateway(GW2, undefined);
    net.router(ROUTER1, () => ({ Providers: [provider('p1', ['/dns/hint.test/tcp/443/https'])] }));

    const err = await failure(fetcher.open({ cid: dag.root }, { hints: [`${HINT}/`] }));
    expect(err.code).toBe('unreachable');
    expect(net.callsTo(HINT)).toHaveLength(1);
  });

  it('times out a hanging hint and carries on with the gateways', async () => {
    const content = bytesOf(700, 23);
    const dag = await buildFile(content);
    const { net, fetcher } = world({ timeoutMs: 40 });
    net.gateway(HINT, dag, always({ type: 'hang' }));
    net.gateway(GW1, dag);
    net.gateway(GW2, undefined);

    const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT] });
    expect(sameBytes(await readAll(file.stream()), content)).toBe(true);
    expect(file.sources).toEqual([GW1]);
    // Slow is not the same as lying.
    expect(fetcher.badOrigins()).toEqual([]);
  });
});

describe('Bulletin', () => {
  const v0 = { cidVersion: 0, rawLeaves: false, chunkSize: 1000 } as const;

  it('is not asked unless the caller says the record is mirrored there', async () => {
    const content = bytesOf(3000, 24);
    const dag = await buildFile(content, v0);
    const { net, fetcher } = world();
    net.gateway(HINT, undefined);
    net.gateway(GW1, dag);
    net.gateway(GW2, dag);
    net.gateway(BULLETIN_GW, dag);
    net.rpc(BULLETIN_RPC, dag);

    const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT] });
    await readAll(file.stream());
    expect(net.callsTo(BULLETIN_GW)).toHaveLength(0);
    expect(net.callsTo(BULLETIN_RPC)).toHaveLength(0);

    const err = await failure(world().fetcher.open({ cid: dag.root }, { onBulletin: false }));
    expect(err.origins).not.toContain(BULLETIN_GW);
    expect(err.origins).not.toContain(BULLETIN_RPC);
  });

  it('asks the Bulletin gateway alongside hints, always with CIDv1', async () => {
    const content = bytesOf(3000, 25);
    const dag = await buildFile(content, v0);
    expect(dag.cids.every((c) => c.startsWith('Qm'))).toBe(true);
    const { net, fetcher } = world();
    net.gateway(HINT, undefined);
    net.gateway(BULLETIN_GW, dag);

    const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT], onBulletin: true });
    expect(sameBytes(await readAll(file.stream()), content)).toBe(true);
    expect(file.sources).toEqual([BULLETIN_GW]);

    const asked = net.callsTo(BULLETIN_GW);
    expect(asked).toHaveLength(dag.blocks.size);
    for (const call of asked) {
      expect(call.cid.startsWith('bafybei')).toBe(true);
      expect(CID.parse(call.cid).version).toBe(1);
    }
    // The ordinary source got the CID as the caller wrote it.
    expect(net.callsTo(HINT)[0]!.cid).toBe(dag.root);
    expect(net.callsTo(GW1)).toHaveLength(0);
  });

  it('falls back to the chain RPC when the Bulletin gateway misses, again with CIDv1', async () => {
    const content = bytesOf(3000, 26);
    const dag = await buildFile(content, v0);
    const { net, fetcher } = world();
    net.gateway(BULLETIN_GW, undefined, always({ type: 'status', status: 504 }));
    net.rpc(BULLETIN_RPC, dag);
    net.gateway(GW1, dag);
    net.gateway(GW2, dag);

    const file = await openFile(fetcher, { cid: dag.root }, { onBulletin: true });
    expect(sameBytes(await readAll(file.stream()), content)).toBe(true);
    expect(file.sources).toEqual([BULLETIN_RPC]);
    // Only the root was tried on the gateway. After that the RPC node is the sticky source.
    expect(net.callsTo(BULLETIN_GW)).toHaveLength(1);
    const asked = net.callsTo(BULLETIN_RPC);
    expect(asked).toHaveLength(dag.blocks.size);
    expect(asked.every((c) => c.method === 'POST' && c.cid.startsWith('bafybei'))).toBe(true);
    expect(net.callsTo(GW1)).toHaveLength(0);
  });

  it('moves on to the gateways when Bulletin does not have the block', async () => {
    const content = bytesOf(800, 27);
    const dag = await buildFile(content);
    const { net, fetcher } = world();
    net.gateway(BULLETIN_GW, undefined, always({ type: 'status', status: 504 }));
    net.rpc(BULLETIN_RPC, undefined);
    net.gateway(GW1, dag);
    net.gateway(GW2, undefined);

    const file = await openFile(fetcher, { cid: dag.root }, { onBulletin: true });
    expect(sameBytes(await readAll(file.stream()), content)).toBe(true);
    expect(file.sources).toEqual([GW1]);
  });

  it('checks blocks from the chain RPC like any other and reports what the node said', async () => {
    const dag = await buildFile(bytesOf(800, 28));
    const liar = world({ gateways: [] });
    liar.net.gateway(BULLETIN_GW, undefined);
    liar.net.rpc(BULLETIN_RPC, dag, always({ type: 'wrong' }));
    const wrong = await failure(liar.fetcher.open({ cid: dag.root }, { onBulletin: true }));
    expect(wrong.attempts.find((a) => a.origin === BULLETIN_RPC)!.outcome).toBe('hash-mismatch');
    expect(liar.fetcher.badOrigins()).toEqual([BULLETIN_RPC]);

    const empty = world({ gateways: [] });
    empty.net.gateway(BULLETIN_GW, undefined);
    empty.net.rpc(BULLETIN_RPC, undefined);
    const missing = await failure(empty.fetcher.open({ cid: dag.root }, { onBulletin: true }));
    const said = missing.attempts.find((a) => a.origin === BULLETIN_RPC)!;
    expect(said.kind).toBe('bulletin-rpc');
    expect(said.outcome).toBe('rpc-error');
    expect(said.detail).toBe('Chain node said: Block not found');
  });
});

describe('injected hashers', () => {
  const BLAKE2B_256 = 0xb220;
  const blake2b256 = (bytes: Uint8Array): Uint8Array => blake2b(bytes, 32);

  it('has a test BLAKE2b that matches the published vectors', () => {
    const text = (s: string): Uint8Array => new TextEncoder().encode(s);
    expect(hex(blake2b(text(''), 32))).toBe('0e5751c026e543b2e8ab2eb06099daa1d1e5df47778f7787faab45cdf12fe3a8');
    expect(hex(blake2b(text('abc'), 32))).toBe('bddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319');
    expect(hex(blake2b(text('abc'), 64))).toBe(
      'ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d17d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923',
    );
  });

  it('checks a Bulletin-native block (bafk2bzace, blake2b-256) with an injected hasher', async () => {
    const block = bytesOf(1500, 29);
    const cid = CID.createV1(0x55, Digest.create(BLAKE2B_256, blake2b256(block))).toString();
    expect(cid.startsWith('bafk2bzace')).toBe(true);
    let hashed = 0;
    const { net, fetcher } = world({
      hashers: {
        [BLAKE2B_256]: (bytes) => {
          hashed++;
          return blake2b256(bytes);
        },
      },
    });
    net.gateway(BULLETIN_GW, new Map([[digestOf(cid), block]]));

    const file = await openFile(fetcher, { cid }, { onBulletin: true });
    expect(sameBytes(await readAll(file.stream()), block)).toBe(true);
    expect(file.size).toBe(1500);
    expect(hashed).toBe(1);
    expect(net.callsTo(BULLETIN_GW)[0]!.cid).toBe(cid);
  });

  it('rejects tampered bytes through the injected hasher as well', async () => {
    const block = bytesOf(1500, 30);
    const cid = CID.createV1(0x55, Digest.create(BLAKE2B_256, blake2b256(block))).toString();
    const { net, fetcher } = world({ hashers: { [BLAKE2B_256]: blake2b256 }, gateways: [] });
    net.gateway(HINT, new Map([[digestOf(cid), block]]), always({ type: 'wrong' }));
    const err = await failure(fetcher.open({ cid }, { hints: [HINT] }));
    expect(err.code).toBe('integrity');
  });

  it('says "unsupported" for blake2b when no hasher was injected', async () => {
    const block = bytesOf(1500, 31);
    const cid = CID.createV1(0x55, Digest.create(BLAKE2B_256, blake2b256(block))).toString();
    const { net, fetcher } = world();
    net.gateway(HINT, new Map([[digestOf(cid), block]]));
    const err = await failure(fetcher.open({ cid }, { hints: [HINT] }));
    expect(err.code).toBe('unsupported');
    expect(err.message).toContain('0xb220');
    expect(net.calls).toHaveLength(0);
  });

  it('still checks sha2-256 blocks when extra hashers are present', async () => {
    const content = bytesOf(900, 32);
    const dag = await buildFile(content);
    const { net, fetcher } = world({ hashers: { [BLAKE2B_256]: blake2b256 } });
    net.gateway(HINT, dag, always({ type: 'wrong' }));
    net.gateway(GW1, dag);
    net.gateway(GW2, undefined);
    const file = await openFile(fetcher, { cid: dag.root }, { hints: [HINT] });
    expect(file.sources).toEqual([GW1]);
  });
});
