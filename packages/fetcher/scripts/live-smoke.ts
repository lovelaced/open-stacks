/**
 * Live check against public IPFS. Not part of the test run.
 *
 *   node packages/fetcher/scripts/live-smoke.ts
 *
 * Lists one public domain book folder, fetches its index.html by CID and
 * path, checks every block, and prints sizes, sources and timings. The
 * content is counted and hashed in memory, never written anywhere. One run
 * moves a little under 1 MB.
 */
import { DEFAULT_ROUTERS, FetchError, createFetcher } from '../src/index.ts';
import type { Progress } from '../src/index.ts';

const FOLDER = 'bafybeihed26taimp56vqnlxexlmxbbofukxh4j2rm7wftvpggmmp3iw2r4';
const PATH = 'index.html';
const HINTS = ['https://main2.ezpdpz.net'];
/**
 * Length of the file's content. The folder lists the entry as 767,567 bytes:
 * that figure also counts the file's own 158 byte root block.
 */
const EXPECTED_BYTES = 767_409;
/** Stop everything if the run downloads more than this. The connection may be metered. */
const TRAFFIC_LIMIT_BYTES = 3 * 1024 * 1024;
const USER_AGENT = 'ipfs-block-fetch-smoke/0.1';

interface Hit {
  origin: string;
  what: string;
  method: string;
  status: number | string;
  ms: number;
  bytes: number;
}

const hits: Hit[] = [];
const stop = new AbortController();
let downloaded = 0;

/** Adds the User-Agent, times each request, and counts bytes as they arrive. */
const meteredFetch: typeof fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const started = performance.now();
  const hit: Hit = {
    origin: url.origin,
    what: url.pathname.split('/').pop() || '(rpc)',
    method: init?.method ?? 'GET',
    status: 'no answer',
    ms: 0,
    bytes: 0,
  };
  hits.push(hit);
  const headers = new Headers(init?.headers);
  headers.set('User-Agent', USER_AGENT);
  try {
    const res = await fetch(input, { ...init, headers });
    hit.status = res.status;
    hit.ms = performance.now() - started;
    if (!res.body) return res;
    const counted = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          hit.bytes += chunk.length;
          hit.ms = performance.now() - started;
          downloaded += chunk.length;
          if (downloaded > TRAFFIC_LIMIT_BYTES) stop.abort();
          controller.enqueue(chunk);
        },
      }),
    );
    return new Response(counted, { status: res.status, statusText: res.statusText, headers: res.headers });
  } catch (err) {
    hit.ms = performance.now() - started;
    throw err;
  }
};

function ms(value: number): string {
  return `${Math.round(value)} ms`;
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function describe(err: unknown): string {
  if (err instanceof FetchError) {
    const tried = err.attempts.map((a) => `\n    ${a.origin}: ${a.detail}`).join('');
    return `${err.code}: ${err.message}${tried}`;
  }
  return err instanceof Error ? err.message : String(err);
}

async function main(): Promise<void> {
  const fetcher = createFetcher({ fetch: meteredFetch });
  let last: Progress = { bytes: 0, total: undefined, blocks: 0 };

  console.log(`Folder: ${FOLDER}`);
  console.log(`Hints:  ${HINTS.join(', ')}`);

  const folder = await fetcher.open({ cid: FOLDER }, { hints: HINTS, signal: stop.signal });
  if (folder.type !== 'directory') throw new Error(`Expected a folder, found a ${folder.type}.`);
  console.log('');
  console.log(`Folder entries (${folder.sharded ? 'sharded' : 'plain'} directory, ${folder.complete ? 'complete' : 'partial'} listing):`);
  for (const e of folder.entries) console.log(`  ${e.name}  ${e.cid}  recorded size ${e.size ?? 'unknown'}`);

  const before = hits.length;
  const t0 = performance.now();
  const opened = await fetcher.open(
    { cid: FOLDER, path: PATH },
    { hints: HINTS, signal: stop.signal, onProgress: (p) => (last = p) },
  );
  const tOpened = performance.now();
  if (opened.type !== 'file') throw new Error(`Expected a file at ${PATH}, found a ${opened.type}.`);
  const blocksToOpen = hits.slice(before).filter((h) => h.status === 200).length;

  // Read to the end. The bytes stay in memory just long enough to count and hash them.
  const reader = opened.stream().getReader();
  const content = new Uint8Array(opened.size ?? EXPECTED_BYTES);
  let received = 0;
  let tFirst = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (received === 0) tFirst = performance.now();
    if (received + value.length <= content.length) content.set(value, received);
    received += value.length;
  }
  const tDone = performance.now();
  const fingerprint = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', content)));
  const blockTimes = hits
    .slice(before)
    .filter((h) => h.status === 200)
    .map((h) => h.ms)
    .sort((a, b) => a - b);
  const sizeOk = received === EXPECTED_BYTES && received === opened.size;

  console.log('');
  console.log(`Path:            ${PATH}`);
  console.log(`File CID:        ${opened.cid}`);
  console.log(`Size from root:  ${opened.size} bytes`);
  console.log(`Bytes received:  ${received} (${sizeOk ? 'matches' : 'DOES NOT match'} the expected ${EXPECTED_BYTES})`);
  console.log(`Blocks:          ${blocksToOpen + last.blocks - 1} fetched and checked (${blocksToOpen} to find the file, ${last.blocks - 1} more for its content)`);
  console.log(`Sources used:    ${opened.sources.join(', ')}`);
  console.log(`SHA-256 of file: ${fingerprint}`);
  console.log('');
  console.log(`Time to open:        ${ms(tOpened - t0)}`);
  console.log(`Time to first byte:  ${ms(tFirst - t0)}`);
  console.log(`Time to last byte:   ${ms(tDone - t0)}`);
  if (blockTimes.length > 0) {
    const mid = blockTimes[Math.floor(blockTimes.length / 2)]!;
    console.log(`Per block request:   fastest ${ms(blockTimes[0]!)}, median ${ms(mid)}, slowest ${ms(blockTimes[blockTimes.length - 1]!)}`);
  }

  // Two cheap extras: who each router lists, and whether the liveness probe works against the hint.
  console.log('');
  for (const router of DEFAULT_ROUTERS) {
    try {
      const found = await createFetcher({ fetch: meteredFetch, routers: [router] }).findProviders(FOLDER, stop.signal);
      console.log(`Providers over HTTPS per ${router}: ${found.map((p) => p.origin).join(', ') || 'none'}`);
    } catch (err) {
      console.log(`Provider lookup at ${router} failed: ${describe(err)}`);
    }
  }
  try {
    const probes = await fetcher.probe(FOLDER, HINTS, stop.signal);
    console.log(`Probe: ${probes.map((p) => `${p.origin} ${p.ok ? 'ok' : 'not ok'} (${p.status ?? 'no answer'}, ${ms(p.ms)})`).join(', ')}`);
  } catch (err) {
    console.log(`Probe failed: ${describe(err)}`);
  }

  console.log('');
  console.log('Requests:');
  for (const h of hits) {
    console.log(`  ${h.method.padEnd(4)} ${h.origin}  ${h.what.slice(0, 16)}...  ${h.status}  ${ms(h.ms)}  ${h.bytes} bytes`);
  }
  console.log(`Total downloaded: ${downloaded} bytes in ${hits.length} requests`);

  if (!sizeOk) process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.error(`Failed. ${describe(err)}`);
  console.error(`Downloaded ${downloaded} bytes in ${hits.length} requests before stopping.`);
  process.exitCode = 1;
});
