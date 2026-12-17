/**
 * How a source is asked for a block.
 *
 * - `gateway`: `GET {origin}/ipfs/{cid}?format=raw`. Providers and recursive
 *   gateways both speak this.
 * - `bulletin-gateway`: the same endpoint on a Bulletin chain gateway, which
 *   only accepts CIDv1.
 * - `bulletin-rpc`: JSON-RPC `bitswap_v1_get` on a Bulletin chain node, also
 *   CIDv1 only.
 */
export type SourceKind = 'gateway' | 'bulletin-gateway' | 'bulletin-rpc';

export interface Source {
  origin: string;
  kind: SourceKind;
}

/** Turns block bytes into the digest stored in a CID. */
export type Hasher = (bytes: Uint8Array) => Uint8Array | Promise<Uint8Array>;

export interface BulletinEndpoints {
  /** Bulletin IPFS gateways. */
  gateways?: string[];
  /** Bulletin JSON-RPC endpoints, tried when the gateways do not answer. */
  rpc?: string[];
}

export interface FetcherOptions {
  /** Recursive gateways, asked after the caller's hints. */
  gateways?: string[];
  /** Delegated routing endpoints used to look up who holds a CID. */
  routers?: string[];
  /** Bulletin chain endpoints. Only used for an `open` call with `onBulletin: true`. */
  bulletin?: BulletinEndpoints;
  /** Replacement for the global `fetch`, mainly for tests. */
  fetch?: typeof fetch;
  /** Give up on a block request that makes no progress for this long. Default 10,000 ms. */
  timeoutMs?: number;
  /** The same for provider lookups. Default 5,000 ms. */
  routerTimeoutMs?: number;
  /** How many child blocks of one file are requested at once. Default 4. */
  concurrency?: number;
  /**
   * Extra hash functions by multihash code, for example `{ 0xb220: blake2b256 }`.
   * sha2-256 (0x12) is built in.
   */
  hashers?: Record<number, Hasher>;
}

export interface Address {
  cid: string;
  /** Path inside a directory, for example `a/b/c.html`. Plain names, not URL-encoded. */
  path?: string | undefined;
}

export interface Progress {
  /** File bytes delivered so far. */
  bytes: number;
  /** File size from the UnixFS root, when it says. */
  total: number | undefined;
  /** Blocks fetched and checked so far, including the root. */
  blocks: number;
}

export interface OpenOptions {
  /** Origins known to hold the content. They are asked first. */
  hints?: string[] | undefined;
  /** Set when the record says the content is mirrored on the Bulletin chain. */
  onBulletin?: boolean | undefined;
  /** Cancels the lookup and any stream made from the result. */
  signal?: AbortSignal | undefined;
  onProgress?: ((progress: Progress) => void) | undefined;
}

export interface OpenedFile {
  type: 'file';
  /** CID of the file itself, after the path was followed. */
  cid: string;
  /** Size in bytes from the UnixFS root, when it says. */
  size: number | undefined;
  /** Number of blocks, when it is known before streaming (single-block files). */
  blocks?: number;
  /**
   * Origins that have served checked blocks for this request so far. The
   * list grows while a stream is being read.
   */
  sources: string[];
  /** File bytes in order. Each call starts a new download of the child blocks. */
  stream(): ReadableStream<Uint8Array>;
  /** Reads the whole stream into a Blob. */
  blob(type?: string): Promise<Blob>;
}

export interface DirectoryEntry {
  name: string;
  cid: string;
  /**
   * Size the directory records for the entry: the total size of its blocks,
   * which is a little more than the file size. Undefined if not recorded.
   */
  size: number | undefined;
}

export interface OpenedDirectory {
  type: 'directory';
  cid: string;
  /** True for a HAMT-sharded directory (a very large folder split over many blocks). */
  sharded: boolean;
  /**
   * Entries visible in the directory's root block. For a plain directory
   * this is all of them. For a sharded one it is only the entries that sit
   * in the root block, see `complete`.
   */
  entries: DirectoryEntry[];
  /** False when a sharded directory has more entries in blocks that were not fetched. */
  complete: boolean;
  sources: string[];
  /**
   * Every entry. For a sharded directory this fetches the remaining
   * directory blocks as it goes. It never fetches the entries themselves.
   */
  list(): AsyncGenerator<DirectoryEntry, void, undefined>;
}

export interface FoundProvider {
  /** HTTPS origin of the provider. */
  origin: string;
  /** The router that listed it. */
  via: string;
}

export interface ProbeResult {
  origin: string;
  ok: boolean;
  status?: number;
  /**
   * The `access-control-allow-origin` header of the answer, when the origin
   * sent one. A web page can only read answers that carry `*` or its own
   * origin here. Only code outside a browser gets to see the header: a
   * browser hides it, and reports an answer without it as a network error.
   */
  allowOrigin?: string;
  ms: number;
}

export interface BlockResult {
  bytes: Uint8Array;
  /** The origin whose answer was used. Undefined for a CID that carries its own bytes. */
  origin: string | undefined;
}

export interface Fetcher {
  /**
   * Finds a file by CID and optional path, fetching and checking the root
   * block and any directory blocks on the way. File contents are fetched
   * when the result's stream is read.
   */
  open(address: Address, options?: OpenOptions): Promise<OpenedFile | OpenedDirectory>;
  /**
   * Asks the given sources for one block at the same time and returns the
   * first answer whose hash matches the CID.
   */
  getBlock(cid: string, sources: (string | Source)[], signal?: AbortSignal): Promise<BlockResult>;
  /** Asks the routers who holds a CID. Only providers reachable over HTTPS are returned. */
  findProviders(cid: string, signal?: AbortSignal): Promise<FoundProvider[]>;
  /**
   * Checks which origins answer for a block, without downloading or
   * checking it. For liveness displays only.
   */
  probe(cid: string, origins: string[], signal?: AbortSignal): Promise<ProbeResult[]>;
  /** Origins that sent wrong bytes in this session and are no longer asked. */
  badOrigins(): string[];
}
