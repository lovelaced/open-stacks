// Builds the directory levels above a list of leaf pages, as the leaves arrive.
//
// Only a group's worth of entries is held per level, so a tree over hundreds of
// millions of leaves takes no more memory than a small one. A directory page is
// written as soon as its group is full and every page in it can be named.

import { encodeDirPage } from '@open-stacks/format';
import type { DirEntry, FenceKind, Ref, Tree } from '@open-stacks/format';
import type { PackWriter } from './packs.ts';

export class TreeBuilder {
  /** Entries waiting to be grouped, per level. Level 0 holds leaves. */
  private readonly levels: DirEntry[][] = [[]];
  private readonly writer: PackWriter;
  private readonly stream: string;
  private readonly kind: FenceKind;
  private readonly fanout: number;
  private leafCount = 0;

  /** Directory pages are written to `stream`. */
  constructor(writer: PackWriter, stream: string, kind: FenceKind, fanout: number) {
    if (fanout < 2) throw new Error('fanout must be at least 2');
    this.writer = writer;
    this.stream = stream;
    this.kind = kind;
    this.fanout = fanout;
  }

  get count(): number {
    return this.leafCount;
  }

  add(ref: Ref, fence?: string | number): void {
    this.levels[0]!.push(fence === undefined ? { ref } : { fence, ref });
    this.leafCount++;
    this.drain();
  }

  /**
   * A page can be named once its pack is finished, or when it sits in the pack
   * the directory page itself is about to join.
   */
  private nameable(entry: DirEntry): boolean {
    const pack = entry.ref[0];
    return !pack.startsWith('open:') || pack === this.writer.openName(this.stream);
  }

  private writeGroup(level: number, group: DirEntry[]): void {
    const ref = this.writer.append(this.stream, (self) => encodeDirPage(this.kind, group, self));
    const fence = group[0]!.fence;
    (this.levels[level + 1] ??= []).push(fence === undefined ? { ref } : { fence, ref });
  }

  /** Write every full group whose pages can all be named. */
  private drain(): void {
    for (let level = 0; level < this.levels.length; level++) {
      const waiting = this.levels[level]!;
      while (waiting.length >= this.fanout) {
        const group = waiting.slice(0, this.fanout);
        if (!group.every((entry) => this.nameable(entry))) break;
        waiting.splice(0, this.fanout);
        this.writeGroup(level, group);
      }
    }
  }

  /**
   * Write what is left and return the tree. Leaves must be nameable from where
   * the directory pages go: `closeFirst` lists the streams holding them when
   * that is not the directory stream itself.
   */
  finish(closeFirst: string[] = []): Tree {
    for (const stream of closeFirst) this.writer.close(stream);
    const count = this.leafCount;
    if (count === 0) return { count: 0, depth: 0, fanout: this.fanout, root: null };
    this.drain();
    // Bottom up: whatever is left on a level becomes one last, shorter group,
    // unless it is the single entry at the top, which is the root.
    for (let level = 0; level < this.levels.length; level++) {
      const waiting = this.levels[level]!;
      const top = level === this.levels.length - 1;
      if (top && waiting.length === 1) return { count, depth: level, fanout: this.fanout, root: waiting[0]!.ref };
      while (waiting.length > 0) this.writeGroup(level, waiting.splice(0, this.fanout));
    }
    throw new Error('tree has no root');
  }
}
