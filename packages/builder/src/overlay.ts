// Builds the overlay: what the last check found about each file, and which
// entries have been withdrawn. It is small next to a segment and is replaced as
// a whole whenever checks run, while the segments stay as they are.

import {
  DIGESTS_PER_PAGE,
  FENCE_NONE,
  FENCE_NUMBER,
  LIVE_DOCS_PER_PAGE,
  LIVE_GONE,
  LIVE_OK,
  LIVE_UNREACHABLE,
  PROVIDER_SETS_MAX,
  WIDE_FANOUT,
  emptyLivePage,
  encodeDigestPage,
  encodeDocList,
  encodeLivePage,
} from '@open-stacks/format';
import type { CollectionAvailability, LiveCounts, LivePage, LiveStatus, OverlayHeader, OverlaySegment, SegmentHeader } from '@open-stacks/format';
import { PackWriter } from './packs.ts';
import type { PackSink } from './packs.ts';
import { TreeBuilder } from './tree.ts';

export interface LiveEntry {
  status: LiveStatus;
  /** Places that had the file: https origins, or "bulletin". */
  providers?: string[];
  /** Days between the last sighting and the check. Leave out when never seen or unknown. */
  lastSeenDays?: number;
}

export interface OverlayOptions {
  sink: PackSink;
  /** When the check finished, ISO 8601. */
  asOf: string;
  packTarget?: number;
  fanout?: number;
}

const REMOVED_PER_PAGE = 16_384;
/**
 * Liveness pages per pack. A fixed count, not a byte target, so that a page
 * whose contents change only changes its own pack. With a byte target, one page
 * growing by a byte would shift every pack after it and the whole overlay would
 * have to be stored again. Eight pages of at most 64 KiB fit the pack target.
 */
const LIVE_PAGES_PER_PACK = 8;

export class OverlayBuilder {
  private readonly writer: PackWriter;
  private readonly asOf: string;
  private readonly fanout: number;
  private readonly providers: string[] = [];
  private readonly providerIndex = new Map<string, number>();
  private readonly sets: number[][] = [[]];
  private readonly setIndex = new Map<string, number>([['', 0]]);
  private readonly segments: Record<string, OverlaySegment> = {};
  private readonly availability: Record<string, CollectionAvailability> = {};

  constructor(options: OverlayOptions) {
    this.writer = new PackWriter(options.sink, options.packTarget);
    this.asOf = options.asOf;
    this.fanout = options.fanout ?? WIDE_FANOUT;
  }

  private providerNumber(origin: string): number {
    let i = this.providerIndex.get(origin);
    if (i === undefined) {
      i = this.providers.length;
      this.providers.push(origin);
      this.providerIndex.set(origin, i);
    }
    return i;
  }

  /**
   * The number of the set holding exactly these places. The table of sets has a
   * fixed size. Once it is full, a combination not seen before is recorded as the
   * largest known set that leaves places out, down to the empty set: the status
   * stays right and the reader looks the missing places up itself.
   */
  private setFor(providers: string[]): number {
    const indexes = [...new Set(providers)].map((origin) => this.providerNumber(origin)).sort((a, b) => a - b);
    for (;;) {
      const key = indexes.join(',');
      const known = this.setIndex.get(key);
      if (known !== undefined) return known;
      if (this.sets.length < PROVIDER_SETS_MAX) {
        this.sets.push([...indexes]);
        this.setIndex.set(key, this.sets.length - 1);
        return this.sets.length - 1;
      }
      indexes.pop();
    }
  }

  /**
   * Add a segment's results. `entries` yields [doc, result] with docs ascending;
   * docs left out are recorded as unknown. `removed` lists withdrawn docs.
   */
  segment(header: SegmentHeader, entries: Iterable<[number, LiveEntry]>, removed: number[] = []): LiveCounts {
    const counts: LiveCounts = { ok: 0, unreachable: 0, gone: 0, unknown: 0 };
    const stream = `live:${header.id}`;
    const live = new TreeBuilder(this.writer, 'dir', FENCE_NONE, this.fanout);
    const pageCount = Math.ceil(header.docCount / LIVE_DOCS_PER_PAGE);
    let pageIndex = 0;
    let page: LivePage = emptyLivePage(Math.min(LIVE_DOCS_PER_PAGE, header.docCount));
    let known = 0;
    const flush = (): void => {
      const done = page;
      live.add(this.writer.append(stream, () => encodeLivePage(done)));
      pageIndex++;
      if (pageIndex % LIVE_PAGES_PER_PACK === 0) this.writer.close(stream);
      const left = header.docCount - pageIndex * LIVE_DOCS_PER_PAGE;
      page = emptyLivePage(Math.max(0, Math.min(LIVE_DOCS_PER_PAGE, left)));
    };
    let previous = -1;
    for (const [doc, entry] of entries) {
      if (doc <= previous || doc >= header.docCount) throw new Error('liveness entries must ascend and stay inside the segment');
      previous = doc;
      while (Math.floor(doc / LIVE_DOCS_PER_PAGE) > pageIndex) flush();
      const i = doc % LIVE_DOCS_PER_PAGE;
      page.status[i] = entry.status;
      page.providerSet[i] = this.setFor(entry.providers ?? []);
      page.lastSeenDays[i] = entry.lastSeenDays === undefined ? 255 : Math.min(254, Math.max(0, Math.round(entry.lastSeenDays)));
      if (entry.status === LIVE_OK) counts.ok++;
      else if (entry.status === LIVE_UNREACHABLE) counts.unreachable++;
      else if (entry.status === LIVE_GONE) counts.gone++;
      if (entry.status !== 0) known++;
    }
    while (pageIndex < pageCount) flush();
    counts.unknown = header.docCount - known;

    const sorted = [...new Set(removed)].sort((a, b) => a - b);
    // The removed list gets packs of its own, for the same reason.
    this.writer.close(stream);
    const removedTree = new TreeBuilder(this.writer, 'dir', FENCE_NUMBER, this.fanout);
    for (let i = 0; i < sorted.length; i += REMOVED_PER_PAGE) {
      const part = sorted.slice(i, i + REMOVED_PER_PAGE);
      removedTree.add(this.writer.append(stream, () => encodeDocList(part)), part[0]!);
    }
    // Both trees' leaves are in this segment's stream: close it once, then build the directories.
    this.writer.close(stream);
    this.segments[header.id] = { live: live.finish(), removed: removedTree.finish(), removedCount: sorted.length };
    return counts;
  }

  /** Record how a collection did in the latest pass, for the summary shown next to it. */
  collection(id: string, checked: number, counts: LiveCounts): void {
    this.availability[id] = { checked, counts };
  }

  finish(): OverlayHeader {
    this.writer.closeAll();
    const listed = this.writer.digests.length;
    const list = new TreeBuilder(this.writer, 'packlist', FENCE_NONE, this.fanout);
    for (let i = 0; i < listed; i += DIGESTS_PER_PAGE) {
      const page = this.writer.digests.slice(i, i + DIGESTS_PER_PAGE);
      list.add(this.writer.append('packlist', () => encodeDigestPage(page)));
    }
    const listTree = list.finish();
    this.writer.closeAll();
    return {
      asOf: this.asOf,
      providers: this.providers,
      providerSets: this.sets,
      segments: this.segments,
      availability: this.availability,
      packs: { count: this.writer.digests.length, bytes: this.writer.bytes, list: listTree, tail: this.writer.digests.slice(listed) },
    };
  }
}
