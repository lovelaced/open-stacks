// Reads what an earlier check found, from a build folder whose root carries an
// overlay or from the index that is published now. Results are looked up by
// segment id: a segment that was rebuilt has a new id and new doc numbers, so
// nothing is carried over for it.

import { LIVE_DOCS_PER_PAGE, LIVE_UNKNOWN } from '@open-stacks/format';
import type { LivePage, LiveStatus, OverlayHeader } from '@open-stacks/format';
import { openDir } from '@open-stacks/reader/node';
import { FallbackSource, GatewaySource, PASEO_NEXT_BULLETIN, PASEO_NEXT_POINTER, RpcSource, StacksIndex, readPointer } from '@open-stacks/reader';
import type { Finding } from './decide.ts';

export class Previous {
  /** When the earlier check ran. */
  readonly asOf: string;
  private readonly index: StacksIndex;
  private readonly overlay: OverlayHeader;
  private readonly position = new Map<string, number>();

  private constructor(index: StacksIndex, overlay: OverlayHeader) {
    this.index = index;
    this.overlay = overlay;
    this.asOf = overlay.asOf;
    index.root.segments.forEach((segment, i) => {
      if (overlay.segments[segment.id]) this.position.set(segment.id, i);
    });
  }

  /** Opens the earlier results in a build folder, or returns null when its root has no overlay. */
  static open(dir: string): Previous | null {
    const index = openDir(dir);
    return index.root.overlay ? new Previous(index, index.root.overlay) : null;
  }

  /** The earlier results inside an index that is already open, or null when it has none. */
  static of(index: StacksIndex): Previous | null {
    return index.root.overlay ? new Previous(index, index.root.overlay) : null;
  }

  /**
   * The earlier results in the index the site's name points at, read from the
   * chain. Null when nothing is published, it has no results, or it cannot be
   * read (the test network is reset now and then, and a check should still run).
   */
  static async published(log: (line: string) => void = () => undefined): Promise<Previous | null> {
    try {
      const cid = await readPointer(PASEO_NEXT_POINTER);
      if (cid === null) {
        log('nothing is published yet, so nothing is carried over');
        return null;
      }
      const source = new FallbackSource([new GatewaySource(PASEO_NEXT_BULLETIN.gateway), new RpcSource(PASEO_NEXT_BULLETIN.rpc)]);
      const previous = Previous.of(await StacksIndex.open(source, cid));
      log(previous ? `carrying over results from the published index ${cid}, checked ${previous.asOf}` : `the published index ${cid} has no earlier results, so nothing is carried over`);
      return previous;
    } catch (error) {
      log(`the published index cannot be read (${(error as Error).message}), so nothing is carried over`);
      return null;
    }
  }

  /** True when there are earlier results for the segment with this id. */
  has(segmentId: string): boolean {
    return this.position.has(segmentId);
  }

  /** One page of earlier results: page `n` covers docs from `n * LIVE_DOCS_PER_PAGE`. */
  async page(segmentId: string, page: number): Promise<LivePage | null> {
    const position = this.position.get(segmentId);
    return position === undefined ? null : this.index.livenessPage(position, page);
  }

  /** The finding at position `i` of a page, or null when nothing was recorded there. */
  at(page: LivePage, i: number): Finding | null {
    if (i >= page.status.length) return null;
    const status = page.status[i] as LiveStatus;
    const days = page.lastSeenDays[i]!;
    const set = this.overlay.providerSets[page.providerSet[i]!] ?? [];
    if (status === LIVE_UNKNOWN && days === 255 && set.length === 0) return null;
    const providers = set.map((p) => this.overlay.providers[p]).filter((p): p is string => typeof p === 'string');
    const finding: Finding = { status, providers: providers.sort() };
    if (days !== 255) finding.lastSeenDays = days;
    return finding;
  }

  /** The earlier finding for one doc, or null. */
  async finding(segmentId: string, doc: number): Promise<Finding | null> {
    const page = await this.page(segmentId, Math.floor(doc / LIVE_DOCS_PER_PAGE));
    return page ? this.at(page, doc % LIVE_DOCS_PER_PAGE) : null;
  }
}
