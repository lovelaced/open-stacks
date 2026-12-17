// Lays pages out into packs and hands finished packs to a sink.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PACK_MAX_BYTES, PACK_TARGET_BYTES, concatBytes, packDigest, storePage } from '@open-stacks/format';
import type { Ref } from '@open-stacks/format';

export interface PackSink {
  put(digest: string, bytes: Uint8Array): void;
}

/** Keeps packs in memory. For tests and small builds. */
export class MemorySink implements PackSink {
  readonly packs = new Map<string, Uint8Array>();
  put(digest: string, bytes: Uint8Array): void {
    this.packs.set(digest, bytes);
  }
}

/** Writes each pack to `<dir>/<digest>`. */
export class DirSink implements PackSink {
  private readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }
  put(digest: string, bytes: Uint8Array): void {
    writeFileSync(join(this.dir, digest), bytes);
  }
}

interface OpenPack {
  /** Stand-in name until the pack is finished and has a digest. */
  name: string;
  parts: Uint8Array[];
  size: number;
  /** Every ref handed out for this pack, so they can be given the digest when it is known. */
  refs: Ref[];
}

/**
 * Pages are appended to named streams, each filling its own pack, so that pages
 * that are read together sit together. A page that names other pages is built by
 * a callback that is told what the current pack is called: refs into that same
 * pack are stored as "this pack", since a pack cannot contain its own digest.
 */
export class PackWriter {
  /** Digests of finished packs, in the order they were finished. */
  readonly digests: string[] = [];
  bytes = 0;
  pages = 0;
  /** Stored bytes and page count per stream, for reporting what the index is made of. */
  readonly byStream = new Map<string, { bytes: number; pages: number }>();
  private readonly sink: PackSink;
  private readonly target: number;
  private readonly streams = new Map<string, OpenPack>();
  private opened = 0;

  constructor(sink: PackSink, target = PACK_TARGET_BYTES) {
    if (target > PACK_MAX_BYTES) throw new Error('pack target is over the storage limit');
    this.sink = sink;
    this.target = target;
  }

  private open(stream: string): OpenPack {
    let pack = this.streams.get(stream);
    if (!pack) {
      pack = { name: `open:${this.opened++}`, parts: [], size: 0, refs: [] };
      this.streams.set(stream, pack);
    }
    return pack;
  }

  /**
   * Store a page. `build` receives the name of the pack the page will land in.
   * Throws PageTooLarge, before changing anything that matters, when the page
   * does not fit the page limit.
   */
  append(stream: string, build: (self: string) => Uint8Array): Ref {
    let pack = this.open(stream);
    let stored = storePage(build(pack.name));
    if (pack.size > 0 && pack.size + stored.bytes.length > this.target) {
      this.close(stream);
      pack = this.open(stream);
      stored = storePage(build(pack.name));
    }
    const ref: Ref = [pack.name, pack.size, stored.bytes.length, stored.hash];
    pack.parts.push(stored.bytes);
    pack.size += stored.bytes.length;
    pack.refs.push(ref);
    this.pages++;
    const tally = this.byStream.get(stream) ?? { bytes: 0, pages: 0 };
    tally.bytes += stored.bytes.length;
    tally.pages++;
    this.byStream.set(stream, tally);
    return ref;
  }

  /** The stand-in name of the pack a stream is filling, or null when it has none open. */
  openName(stream: string): string | null {
    return this.streams.get(stream)?.name ?? null;
  }

  /** Finish the stream's current pack, if it has one. Refs into it get their digest. */
  close(stream: string): void {
    const pack = this.streams.get(stream);
    if (!pack) return;
    this.streams.delete(stream);
    if (pack.size === 0) return;
    const bytes = concatBytes(pack.parts);
    const digest = packDigest(bytes);
    this.sink.put(digest, bytes);
    for (const ref of pack.refs) ref[0] = digest;
    this.digests.push(digest);
    this.bytes += bytes.length;
  }

  closeAll(): void {
    for (const stream of [...this.streams.keys()]) this.close(stream);
  }
}
