import { describe, expect, it } from 'vitest';
import { httpsOriginFromMultiaddr } from '../src/index.ts';
import { GW1, GW2, HINT, PROVIDER, ROUTER1, ROUTER2, buildFile, bytesOf, failure, provider, world } from './helpers.ts';

describe('multiaddr to HTTPS origin', () => {
  const cases: [string, string | undefined][] = [
    // The form the live router returned on 2026-12-16.
    ['/dns/main2.ezpdpz.net/tcp/443/https', 'https://main2.ezpdpz.net'],
    // The other common spellings.
    ['/dns4/gateway.example.com/tcp/443/https', 'https://gateway.example.com'],
    ['/dns6/gateway.example.com/tcp/443/https', 'https://gateway.example.com'],
    ['/dns/gateway.example.com/tcp/443/tls/http', 'https://gateway.example.com'],
    ['/dns4/gateway.example.com/tcp/443/tls/sni/gateway.example.com/http', 'https://gateway.example.com'],
    ['/dns/gateway.example.com/https', 'https://gateway.example.com'],
    ['/dns/gateway.example.com/tcp/8443/https', 'https://gateway.example.com:8443'],
    ['/dns/Gateway.Example.com/tcp/443/https', 'https://gateway.example.com'],
    ['/dns/gateway.example.com/tcp/443/https/p2p/12D3KooWExample', 'https://gateway.example.com'],
    // Not usable from a secure web page.
    ['/dns/gateway.example.com/tcp/80/http', undefined],
    ['/ip4/203.0.113.7/tcp/443/https', undefined],
    ['/ip4/203.0.113.7/tcp/4001', undefined],
    ['/ip4/203.0.113.7/udp/4001/quic-v1', undefined],
    ['/ip4/203.0.113.7/udp/4001/quic-v1/webtransport/certhash/uEiDBRg', undefined],
    // Secure WebSocket to a libp2p node. Seen live next to the HTTPS record, and not a gateway.
    ['/dns4/203-0-113-7.k51example.libp2p.direct/tcp/4001/tls/ws', undefined],
    ['/dns/gateway.example.com/tcp/443/wss', undefined],
    ['/dns/gateway.example.com/tcp/443/tls', undefined],
    ['/dns/gateway.example.com/tcp/443/https/http-path/some%2Fprefix', undefined],
    ['/dns/gateway.example.com/tcp/notaport/https', undefined],
    ['/dns/bad host/tcp/443/https', undefined],
    ['/dns/evil.example.com@other.example/tcp/443/https', undefined],
    ['/dnsaddr/bootstrap.libp2p.io', undefined],
    ['gateway.example.com', undefined],
    ['', undefined],
  ];
  for (const [addr, want] of cases) {
    it(`${addr || '(empty)'} gives ${want ?? 'nothing'}`, () => {
      expect(httpsOriginFromMultiaddr(addr)).toBe(want);
    });
  }
});

describe('findProviders', () => {
  it('returns HTTPS providers only, merged across routers without repeats', async () => {
    const dag = await buildFile(bytesOf(100, 1));
    const { net, fetcher } = world();
    net.router(ROUTER1, () => ({
      Providers: [
        provider('peer-a', ['/dns/main2.ezpdpz.net/tcp/443/https'], ['transport-ipfs-gateway-http']),
        provider('peer-b', [
          '/ip4/203.0.113.7/tcp/4001',
          '/ip4/203.0.113.7/udp/4001/quic-v1',
          '/dns4/203-0-113-7.k51example.libp2p.direct/tcp/4001/tls/ws',
        ]),
      ],
    }));
    net.router(ROUTER2, () => ({
      Providers: [
        provider('peer-a', ['/dns4/main2.ezpdpz.net/tcp/443/tls/http']),
        provider('peer-c', ['/dns/a-fil-http.aur.lu/tcp/443/https', '/ip4/203.0.113.9/tcp/4001']),
        { Schema: 'unknown', ID: 'peer-d' },
        'not a record',
      ],
    }));

    const found = await fetcher.findProviders(dag.root);
    expect(found).toEqual([
      { origin: 'https://main2.ezpdpz.net', via: ROUTER1 },
      { origin: 'https://a-fil-http.aur.lu', via: ROUTER2 },
    ]);
    expect(net.calls.map((c) => [c.origin, c.cid, c.accept])).toEqual([
      [ROUTER1, dag.root, 'application/json'],
      [ROUTER2, dag.root, 'application/json'],
    ]);
  });

  it('returns an empty list for a CID nobody lists, whichever way the router says so', async () => {
    const dag = await buildFile(bytesOf(100, 2));
    const { net, fetcher } = world();
    net.router(ROUTER1, () => ({ Providers: null }));
    net.router(ROUTER2, () => 404);
    expect(await fetcher.findProviders(dag.root)).toEqual([]);
    net.router(ROUTER1, () => 404);
    expect(await fetcher.findProviders(dag.root)).toEqual([]);
    net.router(ROUTER1, () => ({}));
    net.router(ROUTER2, () => ({ Providers: [] }));
    expect(await fetcher.findProviders(dag.root)).toEqual([]);
  });

  it('still answers when one router is down', async () => {
    const dag = await buildFile(bytesOf(100, 3));
    const { net, fetcher } = world();
    net.router(ROUTER1, () => 502);
    net.router(ROUTER2, () => ({ Providers: [provider('peer-a', ['/dns/provider.test/tcp/443/https'])] }));
    expect(await fetcher.findProviders(dag.root)).toEqual([{ origin: PROVIDER, via: ROUTER2 }]);
  });

  it('fails when no router answers, so "nobody" is never guessed', async () => {
    const dag = await buildFile(bytesOf(100, 4));
    const { net, fetcher } = world({ routerTimeoutMs: 30 });
    net.router(ROUTER1, () => 500);
    net.router(ROUTER2, () => 'hang');
    const err = await failure(fetcher.findProviders(dag.root));
    expect(err.code).toBe('unreachable');
    expect(err.attempts.map((a) => [a.origin, a.outcome])).toEqual([
      [ROUTER1, 'http-error'],
      [ROUTER2, 'timeout'],
    ]);

    net.router(ROUTER1, () => 429);
    expect((await failure(fetcher.findProviders(dag.root))).code).toBe('rate-limited');
  });

  it('stops when the caller aborts', async () => {
    const dag = await buildFile(bytesOf(100, 5));
    const { net, fetcher } = world({ routerTimeoutMs: 5000 });
    net.router(ROUTER1, () => 'hang');
    net.router(ROUTER2, () => 'hang');
    const ctl = new AbortController();
    const pending = failure(fetcher.findProviders(dag.root, ctl.signal));
    setTimeout(() => ctl.abort(), 10);
    expect((await pending).code).toBe('aborted');
    expect(net.calls.every((c) => c.aborted)).toBe(true);
  });
});

describe('probe', () => {
  it('reports which origins answer for the block, using HEAD', async () => {
    const dag = await buildFile(bytesOf(100, 6));
    const { net, fetcher } = world({ timeoutMs: 40 });
    net.gateway(HINT, dag);
    net.gateway(GW1, undefined);
    net.gateway(GW2, dag, () => ({ reply: { type: 'hang' } }));

    const results = await fetcher.probe(dag.root, [HINT, GW1, GW2, 'https://nowhere.test', 'not a url']);
    expect(results.map((r) => [r.origin, r.ok, r.status])).toEqual([
      [HINT, true, 200],
      [GW1, false, 404],
      [GW2, false, undefined],
      ['https://nowhere.test', false, undefined],
      ['not a url', false, undefined],
    ]);
    for (const r of results) expect(r.ms).toBeGreaterThanOrEqual(0);
    expect(results[2]!.ms).toBeGreaterThanOrEqual(35);
    expect(net.callsTo(HINT).map((c) => c.method)).toEqual(['HEAD']);
    expect(net.callsTo(HINT)[0]!.accept).toBe('application/vnd.ipld.raw');
    // Probing never marks anyone bad: it does not see the bytes.
    expect(fetcher.badOrigins()).toEqual([]);
  });

  it('falls back to GET where HEAD is not allowed', async () => {
    const dag = await buildFile(bytesOf(100, 7));
    const { net } = world();
    net.gateway(HINT, dag);
    const methods: string[] = [];
    const picky: typeof fetch = async (input, init) => {
      methods.push(init?.method ?? 'GET');
      if (init?.method === 'HEAD') return new Response(null, { status: 405 });
      return net.fetch(input, init);
    };
    const { fetcher } = world({ fetch: picky });
    const results = await fetcher.probe(dag.root, [HINT]);
    expect(results.map((r) => [r.origin, r.ok, r.status])).toEqual([[HINT, true, 200]]);
    expect(methods).toEqual(['HEAD', 'GET']);
  });

  it('passes on the allow-origin header when the origin sends one', async () => {
    const dag = await buildFile(bytesOf(100, 9));
    const some: typeof fetch = async (input) => {
      const open = String(input).startsWith(HINT);
      return new Response(null, { status: 200, headers: open ? { 'access-control-allow-origin': '*' } : {} });
    };
    const { fetcher } = world({ fetch: some });
    const results = await fetcher.probe(dag.root, [HINT, GW1]);
    expect(results.map((r) => [r.origin, r.ok, r.allowOrigin])).toEqual([
      [HINT, true, '*'],
      [GW1, true, undefined],
    ]);
    expect('allowOrigin' in results[1]!).toBe(false);
  });

  it('stops when the caller aborts', async () => {
    const dag = await buildFile(bytesOf(100, 8));
    const { net, fetcher } = world({ timeoutMs: 5000 });
    net.gateway(HINT, dag, () => ({ reply: { type: 'hang' } }));
    const ctl = new AbortController();
    const pending = failure(fetcher.probe(dag.root, [HINT], ctl.signal));
    setTimeout(() => ctl.abort(), 10);
    expect((await pending).code).toBe('aborted');
  });
});
