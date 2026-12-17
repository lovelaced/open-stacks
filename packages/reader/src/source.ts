// Where index bytes come from. A source hands back raw bytes and is never
// trusted: every page and every whole block is checked by the caller.

import { blake2b256, fromHex, packCid, packDigestOf, toHex } from '@open-stacks/format';

export interface BlockSource {
  readonly name: string;
  /** Bytes [offset, offset + length) of the pack with this digest. */
  range(digest: string, offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array>;
  /** A whole block by its CID. */
  block(cid: string, signal?: AbortSignal): Promise<Uint8Array>;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Reads through an IPFS gateway that supports byte ranges, such as the Bulletin gateway. */
export class GatewaySource implements BlockSource {
  readonly name: string;
  private readonly origin: string;
  private readonly fetchFn: FetchLike;

  constructor(origin: string, fetchFn: FetchLike = (input, init) => fetch(input, init)) {
    this.origin = origin.replace(/\/+$/, '');
    this.name = this.origin;
    this.fetchFn = fetchFn;
  }

  async range(digest: string, offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    const res = await this.fetchFn(`${this.origin}/ipfs/${packCid(digest)}`, {
      headers: { range: `bytes=${offset}-${offset + length - 1}` },
      ...(signal ? { signal } : {}),
    });
    if (res.status !== 206 && res.status !== 200) throw new Error(`${this.name} answered ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    // A gateway that ignores the range header sends the whole pack.
    if (res.status === 200 && bytes.length !== length) return bytes.subarray(offset, offset + length);
    return bytes;
  }

  async block(cid: string, signal?: AbortSignal): Promise<Uint8Array> {
    const res = await this.fetchFn(`${this.origin}/ipfs/${cid}?format=raw`, {
      headers: { accept: 'application/vnd.ipld.raw' },
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) throw new Error(`${this.name} answered ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
}

/**
 * Reads whole blocks from a Bulletin node over JSON-RPC. There is no range
 * read on this path, so a page costs its whole pack; packs are kept for reuse.
 */
export class RpcSource implements BlockSource {
  readonly name: string;
  private readonly url: string;
  private readonly fetchFn: FetchLike;
  private readonly packs = new Map<string, Promise<Uint8Array>>();
  private readonly keep: number;

  constructor(url: string, fetchFn: FetchLike = (input, init) => fetch(input, init), keep = 16) {
    this.url = url;
    this.name = url;
    this.fetchFn = fetchFn;
    this.keep = keep;
  }

  async block(cid: string, signal?: AbortSignal): Promise<Uint8Array> {
    const res = await this.fetchFn(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'bitswap_v1_get', params: [cid] }),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) throw new Error(`${this.name} answered ${res.status}`);
    const body = (await res.json()) as { result?: string; error?: { message?: string } };
    if (typeof body.result !== 'string') throw new Error(`${this.name}: ${body.error?.message ?? 'no such block'}`);
    return fromHex(body.result);
  }

  async range(digest: string, offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    let pack = this.packs.get(digest);
    if (!pack) {
      pack = this.block(packCid(digest), signal).then((bytes) => {
        if (toHex(blake2b256(bytes)) !== digest) throw new Error('pack does not match its digest');
        return bytes;
      });
      this.packs.set(digest, pack);
      pack.catch(() => this.packs.delete(digest));
      if (this.packs.size > this.keep) this.packs.delete(this.packs.keys().next().value!);
    }
    return (await pack).subarray(offset, offset + length);
  }
}

/** Serves packs held in memory. For tests. */
export class MemorySource implements BlockSource {
  readonly name = 'memory';
  private readonly packs: Map<string, Uint8Array>;
  private readonly blocks: Map<string, Uint8Array>;

  constructor(packs: Map<string, Uint8Array>, blocks = new Map<string, Uint8Array>()) {
    this.packs = packs;
    this.blocks = blocks;
  }

  async range(digest: string, offset: number, length: number): Promise<Uint8Array> {
    const pack = this.packs.get(digest);
    if (!pack) throw new Error(`no pack ${digest}`);
    return pack.subarray(offset, offset + length);
  }

  async block(cid: string): Promise<Uint8Array> {
    const direct = this.blocks.get(cid);
    if (direct) return direct;
    const pack = this.packs.get(packDigestOf(cid));
    if (!pack) throw new Error(`no block ${cid}`);
    return pack;
  }
}

/**
 * Tries sources in order. A source that fails is skipped for a while, so one
 * slow or broken endpoint does not cost every request a timeout.
 */
export class FallbackSource implements BlockSource {
  readonly name: string;
  private readonly sources: BlockSource[];
  private readonly restMs: number;
  private readonly restingUntil = new Map<BlockSource, number>();

  constructor(sources: BlockSource[], restMs = 30_000) {
    if (sources.length === 0) throw new Error('at least one source is needed');
    this.sources = sources;
    this.restMs = restMs;
    this.name = sources.map((s) => s.name).join(', ');
  }

  private async attempt<T>(run: (source: BlockSource) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const now = Date.now();
    const rested = this.sources.filter((s) => (this.restingUntil.get(s) ?? 0) <= now);
    const order = rested.length > 0 ? rested : this.sources;
    let lastError: unknown = new Error('no source');
    for (const source of order) {
      try {
        return await run(source);
      } catch (error) {
        if (signal?.aborted) throw error;
        lastError = error;
        this.restingUntil.set(source, Date.now() + this.restMs);
      }
    }
    throw lastError;
  }

  range(digest: string, offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    return this.attempt((s) => s.range(digest, offset, length, signal), signal);
  }

  block(cid: string, signal?: AbortSignal): Promise<Uint8Array> {
    return this.attempt((s) => s.block(cid, signal), signal);
  }
}
