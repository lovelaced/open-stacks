import { describe, expect, it } from 'vitest';
import { HostDroppedError, PoliteNet, USER_AGENT } from '../src/polite.ts';
import type { DroppedHost } from '../src/polite.ts';
import { FakeClock } from './helpers.ts';

const HOST = 'https://host.example';
const OTHER = 'https://other.example';
const ROUTER = 'https://router.example';

interface Call {
  url: string;
  at: number;
  userAgent: string | null;
  accept: string | null;
}

/** A network where each host answers from a list of statuses, the last one repeating. "down" throws like a dropped connection. */
function world(script: Record<string, (number | 'down')[]> = {}, perHost = 8, routerRate = 4) {
  const clock = new FakeClock();
  const calls: Call[] = [];
  const drops: DroppedHost[] = [];
  const counts = new Map<string, number>();
  const base: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, at: clock.now(), userAgent: headers.get('user-agent'), accept: headers.get('accept') });
    const origin = new URL(url).origin;
    const n = counts.get(origin) ?? 0;
    counts.set(origin, n + 1);
    const answers = script[origin] ?? [200];
    const answer = answers[Math.min(n, answers.length - 1)]!;
    if (answer === 'down') throw new TypeError('fetch failed');
    return new Response(answer === 200 ? 'twelve bytes' : null, { status: answer, headers: { 'x-served-by': 'test' } });
  };
  const net = new PoliteNet({ fetch: base, clock, perHost, routers: [ROUTER], routerRate, onDrop: (d) => drops.push(d) });
  /** Sends requests one after another and reports each outcome. */
  const send = async (origin: string, times: number): Promise<(number | string)[]> => {
    const out: (number | string)[] = [];
    const work = (async () => {
      for (let i = 0; i < times; i++) {
        try {
          out.push((await net.fetch(`${origin}/ipfs/cid${i}?format=raw`, { method: 'HEAD' })).status);
        } catch (error) {
          out.push((error as Error).name);
        }
      }
    })();
    await clock.run();
    await work;
    return out;
  };
  return { clock, calls, drops, net, send };
}

function perSecond(calls: Call[], origin: string): number {
  const starts = calls.filter((c) => c.url.startsWith(origin)).map((c) => c.at);
  let most = 0;
  for (let i = 0, j = 0; i < starts.length; i++) {
    while (starts[i]! - starts[j]! >= 1000) j++;
    most = Math.max(most, i - j + 1);
  }
  return most;
}

describe('polite fetch', () => {
  it('sends the plain User-Agent with every request and keeps the caller\'s other headers', async () => {
    const { net, calls, clock } = world();
    const pending = net.fetch(`${HOST}/ipfs/cid?format=raw`, { headers: { Accept: 'application/vnd.ipld.raw', 'User-Agent': 'something else' } });
    await clock.run();
    await pending;
    expect(calls).toHaveLength(1);
    expect(calls[0]!.userAgent).toBe('ipfs-liveness-check/0.1');
    expect(calls[0]!.accept).toBe('application/vnd.ipld.raw');
    // Nothing in it says who is asking: a product token and a version, no address, link or name.
    expect(USER_AGENT).toMatch(/^[a-z-]+\/[0-9.]+$/);
  });

  it('keeps each host to its rate and each router to the router rate, however many requests are waiting', async () => {
    const { net, calls, clock } = world({}, 8, 4);
    const all: Promise<Response>[] = [];
    for (let i = 0; i < 40; i++) {
      all.push(net.fetch(`${HOST}/ipfs/a${i}`), net.fetch(`${OTHER}/ipfs/b${i}`), net.fetch(`${ROUTER}/routing/v1/providers/c${i}`));
    }
    await clock.run();
    await Promise.all(all);
    expect(calls).toHaveLength(120);
    expect(perSecond(calls, HOST)).toBe(8);
    expect(perSecond(calls, OTHER)).toBe(8);
    expect(perSecond(calls, ROUTER)).toBe(4);
    // Hosts do not wait for each other: forty requests at eight a second take just under five seconds.
    expect(Math.max(...calls.filter((c) => c.url.startsWith(HOST)).map((c) => c.at))).toBe(39 * 125);
    expect(Math.max(...calls.filter((c) => c.url.startsWith(ROUTER)).map((c) => c.at))).toBe(39 * 250);
  });

  it('stops asking a host after three 429 answers in a row, and says so', async () => {
    const { net, calls, drops, send } = world({ [HOST]: [200, 200, 429] });
    const outcomes = await send(HOST, 9);
    expect(outcomes).toEqual([200, 200, 429, 429, 429, 'HostDroppedError', 'HostDroppedError', 'HostDroppedError', 'HostDroppedError']);
    expect(calls.filter((c) => c.url.startsWith(HOST))).toHaveLength(5);
    expect(net.isDropped(HOST)).toBe(true);
    expect(net.isDropped(`${HOST}/some/path`)).toBe(true);
    expect(net.isDropped(OTHER)).toBe(false);
    expect(net.dropped).toEqual([{ host: HOST, after: 5, statuses: [429, 429, 429] }]);
    expect(drops).toEqual(net.dropped);
    // Other hosts carry on.
    expect(await send(OTHER, 2)).toEqual([200, 200]);
  });

  it('counts 5xx answers the same way, in any mix', async () => {
    const { net, send } = world({ [HOST]: [503, 429, 500, 200] });
    expect(await send(HOST, 5)).toEqual([503, 429, 500, 'HostDroppedError', 'HostDroppedError']);
    expect(net.dropped[0]!.statuses).toEqual([503, 429, 500]);
  });

  it('starts counting again after any other answer', async () => {
    const { net, send } = world({ [HOST]: [429, 429, 404, 429, 429, 200, 500, 500, 301, 429] });
    const outcomes = await send(HOST, 12);
    expect(outcomes).toEqual([429, 429, 404, 429, 429, 200, 500, 500, 301, 429, 429, 429]);
    expect(net.isDropped(HOST)).toBe(true);
    expect(net.dropped[0]!.after).toBe(12);
  });

  it('does not count a request that got no answer as a refusal', async () => {
    const { net, send } = world({ [HOST]: [429, 429, 'down', 'down', 'down', 'down', 200] });
    expect(await send(HOST, 7)).toEqual([429, 429, 'TypeError', 'TypeError', 'TypeError', 'TypeError', 200]);
    expect(net.isDropped(HOST)).toBe(false);
    expect(net.hosts()[HOST]!.statuses).toEqual({ '200': 1, '429': 2, error: 4 });
  });

  it('drops a host for requests that were already waiting when the third refusal came in', async () => {
    const { net, calls, clock } = world({ [HOST]: [429] });
    const all = Array.from({ length: 10 }, (_, i) => net.fetch(`${HOST}/ipfs/c${i}`).then((r) => r.status, (e: Error) => e.name));
    await clock.run();
    expect(await Promise.all(all)).toEqual([429, 429, 429, ...new Array<string>(7).fill('HostDroppedError')]);
    expect(calls).toHaveLength(3);
  });

  it('counts requests, answers and bytes per host', async () => {
    const { net, send } = world({ [OTHER]: [404] });
    await send(HOST, 3);
    await send(OTHER, 2);
    const hosts = net.hosts();
    expect(Object.keys(hosts)).toEqual([HOST, OTHER]);
    expect(hosts[HOST]!.requests).toBe(3);
    expect(hosts[HOST]!.statuses).toEqual({ '200': 3 });
    expect(hosts[OTHER]).toMatchObject({ requests: 2, statuses: { '404': 2 } });
    // Each request is a few hundred bytes of headers either way, and nothing was read from the bodies.
    expect(hosts[HOST]!.bytes).toBeGreaterThan(3 * 150);
    expect(hosts[HOST]!.bytes).toBeLessThan(3 * 600);
    expect(net.totalBytes()).toBe(hosts[HOST]!.bytes + hosts[OTHER]!.bytes);
  });

  it('counts body bytes as they are read', async () => {
    const { net, clock } = world();
    const pending = net.fetch(`${HOST}/ipfs/cid`);
    await clock.run();
    const res = await pending;
    const before = net.totalBytes();
    expect(await res.text()).toBe('twelve bytes');
    expect(net.totalBytes()).toBe(before + 12);
  });

  it('does not send a request whose caller gave up while it waited for a turn', async () => {
    const { net, calls, clock } = world({}, 1);
    const ctl = new AbortController();
    const first = net.fetch(`${HOST}/ipfs/one`);
    const second = net.fetch(`${HOST}/ipfs/two`, { signal: ctl.signal }).then(() => 'sent', () => 'given up');
    ctl.abort();
    await clock.run();
    await first;
    expect(await second).toBe('given up');
    expect(calls.map((c) => c.url)).toEqual([`${HOST}/ipfs/one`]);
    expect(net.hosts()[HOST]!.requests).toBe(1);
  });

  it('throws a named error for a dropped host', async () => {
    const { net, send } = world({ [HOST]: [500] });
    await send(HOST, 3);
    await expect(net.fetch(`${HOST}/ipfs/again`)).rejects.toBeInstanceOf(HostDroppedError);
  });
});

/** A network where some addresses answer with a redirect. Everything else answers 200, or the status given for its host. */
function moving(moves: Record<string, string>, statuses: Record<string, number> = {}) {
  const clock = new FakeClock();
  const calls: (Call & { method: string; redirect: string | undefined })[] = [];
  const base: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, at: clock.now(), userAgent: headers.get('user-agent'), accept: headers.get('accept'), method: init?.method ?? 'GET', redirect: init?.redirect });
    const to = moves[url] ?? moves[new URL(url).origin];
    if (to !== undefined) return new Response(null, { status: 302, headers: { location: to } });
    return new Response(null, { status: statuses[new URL(url).origin] ?? 200 });
  };
  const net = new PoliteNet({ fetch: base, clock, perHost: 8, routers: [ROUTER], routerRate: 4 });
  const ask = async (url: string): Promise<number | string> => {
    const pending = net.fetch(url, { method: 'HEAD' }).then((res) => res.status, (error: Error) => error.name);
    await clock.run();
    return pending;
  };
  return { clock, calls, net, ask };
}

describe('redirects', () => {
  it('follows a redirect with another request that keeps the same manners', async () => {
    const { net, calls, ask } = moving({ [`${HOST}/ipfs/cid?format=raw`]: `${OTHER}/ipfs/cid?format=raw` });
    expect(await ask(`${HOST}/ipfs/cid?format=raw`)).toBe(200);
    expect(calls.map((c) => c.url)).toEqual([`${HOST}/ipfs/cid?format=raw`, `${OTHER}/ipfs/cid?format=raw`]);
    for (const call of calls) expect(call).toMatchObject({ userAgent: USER_AGENT, method: 'HEAD', redirect: 'manual' });
    const hosts = net.hosts();
    expect(hosts[HOST]).toMatchObject({ requests: 1, statuses: { '302': 1 } });
    expect(hosts[OTHER]).toMatchObject({ requests: 1, statuses: { '200': 1 } });
  });

  it('reads a relative address against the one that answered', async () => {
    const { calls, ask } = moving({ [`${HOST}/ipfs/cid`]: '/elsewhere/cid?format=raw' });
    expect(await ask(`${HOST}/ipfs/cid`)).toBe(200);
    expect(calls[1]!.url).toBe(`${HOST}/elsewhere/cid?format=raw`);
  });

  it('keeps the host a redirect points at to its rate', async () => {
    const { net, calls, clock } = moving({ [HOST]: `${OTHER}/ipfs/there` });
    const all = Array.from({ length: 30 }, (_, i) => net.fetch(`${HOST}/ipfs/c${i}`, { method: 'HEAD' }));
    await clock.run();
    expect((await Promise.all(all)).map((res) => res.status)).toEqual(new Array<number>(30).fill(200));
    expect(perSecond(calls, HOST)).toBe(8);
    expect(perSecond(calls, OTHER)).toBe(8);
  });

  it('does not ask a dropped host because a redirect points at it', async () => {
    const { net, calls, ask } = moving({ [HOST]: `${OTHER}/ipfs/there` }, { [OTHER]: 429 });
    for (let i = 0; i < 3; i++) expect(await ask(`${OTHER}/ipfs/c${i}`)).toBe(429);
    expect(net.isDropped(OTHER)).toBe(true);
    expect(await ask(`${HOST}/ipfs/cid`)).toBe('HostDroppedError');
    expect(calls.filter((c) => c.url.startsWith(OTHER))).toHaveLength(3);
  });

  it('stops after three redirects and returns the last answer', async () => {
    const { calls, ask } = moving({ [HOST]: `${HOST}/ipfs/again` });
    expect(await ask(`${HOST}/ipfs/cid`)).toBe(302);
    expect(calls).toHaveLength(4);
  });

  it('does not follow a redirect off https, or one it cannot read', async () => {
    const { calls, ask } = moving({ [`${HOST}/ipfs/a`]: 'http://plain.example/ipfs/a', [`${HOST}/ipfs/b`]: 'ipfs://b', [`${HOST}/ipfs/c`]: 'https://' });
    expect(await ask(`${HOST}/ipfs/a`)).toBe(302);
    expect(await ask(`${HOST}/ipfs/b`)).toBe(302);
    expect(await ask(`${HOST}/ipfs/c`)).toBe(302);
    expect(calls.map((c) => c.url)).toEqual([`${HOST}/ipfs/a`, `${HOST}/ipfs/b`, `${HOST}/ipfs/c`]);
  });
});

describe('bytes from the transport', () => {
  it('reports what the transport counted for a host in place of its own estimate', async () => {
    const clock = new FakeClock();
    const wire = { connections: 2, bytes: 5000 };
    const net = new PoliteNet({
      fetch: async () => new Response(null, { status: 200 }),
      clock,
      perHost: 8,
      routers: [],
      routerRate: 4,
      wire: (host) => (host === HOST ? wire : undefined),
    });
    const all = [net.fetch(`${HOST}/ipfs/a`), net.fetch(`${HOST}/ipfs/b`), net.fetch(`${OTHER}/ipfs/a`)];
    await clock.run();
    await Promise.all(all);
    const hosts = net.hosts();
    expect(hosts[HOST]).toEqual({ requests: 2, bytes: 5000, connections: 2, statuses: { '200': 2 } });
    expect(hosts[OTHER]!.connections).toBeUndefined();
    expect(hosts[OTHER]!.bytes).toBeGreaterThan(150);
    expect(net.totalBytes()).toBe(5000 + hosts[OTHER]!.bytes);
    wire.bytes = 9000;
    expect(net.totalBytes()).toBe(9000 + hosts[OTHER]!.bytes);
  });
});
