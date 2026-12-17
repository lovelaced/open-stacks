// Fetches pages by ref, checks them, and keeps decoded pages for reuse.

import { loadPage } from '@open-stacks/format';
import type { Ref } from '@open-stacks/format';
import type { BlockSource } from './source.ts';

export interface PageStats {
  /** Pages downloaded. */
  fetches: number;
  /** Stored bytes downloaded. */
  bytes: number;
  /** Pages answered from memory. */
  hits: number;
}

interface Kept {
  value: unknown;
  size: number;
}

export class PageStore {
  readonly stats: PageStats = { fetches: 0, bytes: 0, hits: 0 };
  private readonly source: BlockSource;
  private readonly budget: number;
  private readonly kept = new Map<string, Kept>();
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private used = 0;
  private readonly parallel: number;
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  /**
   * `budget` is roughly how many bytes of pages to keep in memory. `parallel` is
   * how many requests may be open at once: enough to fetch a query's pages
   * together, few enough not to lean on whoever serves them.
   */
  constructor(source: BlockSource, budget = 24 * 1024 * 1024, parallel = 16) {
    this.source = source;
    this.budget = budget;
    this.parallel = Math.max(1, parallel);
  }

  /** Run `work` when a request slot is free. A finished request hands its slot to the next in line. */
  private async slot<T>(work: () => Promise<T>): Promise<T> {
    if (this.active >= this.parallel) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.active++;
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }

  /** One page's stored bytes. A request that fails is tried once more, since connections do drop. */
  private fetch(ref: Ref, signal?: AbortSignal): Promise<Uint8Array> {
    return this.slot(async () => {
      try {
        return await this.source.range(ref[0], ref[1], ref[2], signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        return this.source.range(ref[0], ref[1], ref[2], signal);
      }
    });
  }

  /**
   * The page a ref names, decoded. `decode` gets the raw page and the digest of
   * the pack it came from. A page that fails its hash check is never returned.
   */
  get<T>(ref: Ref, decode: (raw: Uint8Array, pack: string) => T, signal?: AbortSignal): Promise<T> {
    const key = `${ref[3]}:${ref[2]}`;
    const kept = this.kept.get(key);
    if (kept) {
      // Move to the fresh end.
      this.kept.delete(key);
      this.kept.set(key, kept);
      this.stats.hits++;
      return Promise.resolve(kept.value as T);
    }
    const flying = this.inFlight.get(key);
    if (flying) return flying as Promise<T>;
    const promise = this.fetch(ref, signal)
      .then((stored) => {
        if (stored.length !== ref[2]) throw new Error('page came back the wrong size');
        const raw = loadPage(stored, ref[3]);
        this.stats.fetches++;
        this.stats.bytes += stored.length;
        const value = decode(raw, ref[0]);
        this.keep(key, value, raw.length);
        return value;
      })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, promise);
    return promise;
  }

  private keep(key: string, value: unknown, size: number): void {
    this.kept.set(key, { value, size });
    this.used += size;
    for (const [oldKey, old] of this.kept) {
      if (this.used <= this.budget || oldKey === key) break;
      this.kept.delete(oldKey);
      this.used -= old.size;
    }
  }

  resetStats(): void {
    this.stats.fetches = 0;
    this.stats.bytes = 0;
    this.stats.hits = 0;
  }

  /** Forget every kept page. */
  clear(): void {
    this.kept.clear();
    this.used = 0;
  }
}
