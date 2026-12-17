// Trees are built while their leaves are still arriving, and read back here the
// way a browser reads them: from the root, through the packs that were written.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { FENCE_NONE, FENCE_NUMBER, FENCE_TERM, decodeDirPage, utf8 } from '@open-stacks/format';
import type { DirEntry, FenceKind, Ref, Tree } from '@open-stacks/format';
import { MemorySource, PageStore, leafAt, leafFor, leavesBetween } from '@open-stacks/reader';
import { MemorySink, PackWriter, TreeBuilder } from '../src/index.ts';
import { rng } from './helpers.ts';

interface Plan {
  count: number;
  fanout: number;
  kind: FenceKind;
  /** Small, so leaves and directory pages spill over many packs. */
  packTarget: number;
  /** Leaves and directory pages in one stream, as a term's chunk tree has them, or in two. */
  shared: boolean;
  seed: number;
}

interface Leaf {
  ref: Ref;
  raw: Uint8Array;
  fence: string | number | undefined;
}

interface Grown {
  tree: Tree;
  leaves: Leaf[];
  packs: Map<string, Uint8Array>;
  /** The most entries the builder held at once, over the whole build. */
  mostWaiting: number;
  /** Stand-in pack names still in use right after finish(), and the one pack that may still be open. */
  standIns: string[];
  openDirPack: string | null;
}

function grow(plan: Plan): Grown {
  const rand = rng(plan.seed);
  const sink = new MemorySink();
  const writer = new PackWriter(sink, plan.packTarget);
  const leafStream = plan.shared ? 'both' : 'leaves';
  const dirStream = plan.shared ? 'both' : 'dir';
  const builder = new TreeBuilder(writer, dirStream, plan.kind, plan.fanout);
  const held = (builder as unknown as { levels: DirEntry[][] }).levels;
  const leaves: Leaf[] = [];
  let mostWaiting = 0;
  let doc = 0;
  for (let i = 0; i < plan.count; i++) {
    // Pages of uneven size, so pack boundaries fall in different places from one seed to the next.
    const raw = utf8(`leaf ${i} ${'abcdefghij'.repeat(4).slice(0, Math.floor(rand() * 40))}${Math.floor(rand() * 1e9).toString(36)}`);
    const fence = plan.kind === FENCE_NUMBER ? doc : plan.kind === FENCE_TERM ? `t${i.toString(36).padStart(5, '0')}` : undefined;
    doc += 1 + Math.floor(rand() * 9);
    const ref = writer.append(leafStream, () => raw);
    builder.add(ref, fence);
    leaves.push({ ref, raw, fence });
    mostWaiting = Math.max(mostWaiting, held.reduce((sum, level) => sum + level.length, 0));
  }
  expect(builder.count).toBe(plan.count);
  const tree = builder.finish(plan.shared ? [] : [leafStream]);
  const openDirPack = writer.openName(dirStream);
  const standIns = [tree.root, ...leaves.map((leaf) => leaf.ref)].flatMap((ref) => (ref && ref[0].startsWith('open:') ? [ref[0]] : []));
  writer.closeAll();
  return { tree, leaves, packs: sink.packs, mostWaiting, standIns, openDirPack };
}

interface Walked {
  /** Leaf refs in the order a walk from the root reaches them. */
  leaves: Ref[];
  /** Every directory entry: its fence and the position of the first leaf under it. */
  entries: { fence: string | number | undefined; firstLeaf: number }[];
  /** Entries per directory page, by level, in the order the pages are reached. */
  pageSizes: number[][];
  kinds: Set<FenceKind>;
  /** Every pack named along the way. */
  packsNamed: Set<string>;
}

async function walk(store: PageStore, tree: Tree): Promise<Walked> {
  const out: Walked = { leaves: [], entries: [], pageSizes: [], kinds: new Set(), packsNamed: new Set() };
  const visit = async (ref: Ref, level: number): Promise<void> => {
    out.packsNamed.add(ref[0]);
    if (level === 0) {
      out.leaves.push(ref);
      return;
    }
    const page = await store.get(ref, decodeDirPage);
    out.kinds.add(page.kind);
    (out.pageSizes[level] ??= []).push(page.refs.length);
    for (let i = 0; i < page.refs.length; i++) {
      const fence = page.kind === FENCE_TERM ? page.terms[i] : page.kind === FENCE_NUMBER ? page.numbers[i] : undefined;
      out.entries.push({ fence, firstLeaf: out.leaves.length });
      await visit(page.refs[i]!, level - 1);
    }
  };
  if (tree.root) await visit(tree.root, tree.depth);
  return out;
}

/** The fewest directory levels that reach `count` leaves. */
function depthFor(count: number, fanout: number): number {
  let depth = 0;
  for (let reach = 1; reach < count; reach *= fanout) depth++;
  return depth;
}

/** A spread of positions: all of them in a small tree, the ends and a stride through a large one. */
function sample(count: number): number[] {
  if (count <= 150) return Array.from({ length: count }, (_, i) => i);
  const picked = new Set([0, 1, count - 2, count - 1]);
  for (let i = 0; i < count; i += Math.ceil(count / 60)) picked.add(i);
  return [...picked].sort((a, b) => a - b);
}

async function check(plan: Plan): Promise<void> {
  const { count, fanout, kind } = plan;
  const grown = grow(plan);
  const { tree, leaves } = grown;
  const depth = depthFor(count, fanout);
  expect({ count: tree.count, depth: tree.depth, fanout: tree.fanout }).toEqual({ count, depth, fanout });

  if (count === 0) {
    expect(tree.root).toBeNull();
    expect(grown.packs.size).toBe(0);
    return;
  }

  // After finish() the only pack without a digest is the one the directory stream is still filling.
  for (const name of grown.standIns) expect(name).toBe(grown.openDirPack);

  const store = new PageStore(new MemorySource(grown.packs));
  const walked = await walk(store, tree);

  // Every leaf once, in the order it was added, and each ref gives back the page that was stored.
  expect(walked.leaves).toEqual(leaves.map((leaf) => leaf.ref));
  for (const i of sample(count)) expect(await store.get(leaves[i]!.ref, (raw) => raw.slice())).toEqual(leaves[i]!.raw);

  // Once the writer is closed nothing names a pack by a stand-in.
  for (const name of walked.packsNamed) expect(grown.packs.has(name)).toBe(true);
  for (const leaf of leaves) expect(grown.packs.has(leaf.ref[0])).toBe(true);

  // Each entry is fenced by the first leaf under it, at every level.
  if (depth > 0) expect(walked.kinds).toEqual(new Set([kind]));
  expect(walked.entries.map((entry) => entry.fence)).toEqual(walked.entries.map((entry) => leaves[entry.firstLeaf]!.fence));

  // Every directory page is full except the last on its level: a reader finds a leaf by arithmetic on its position.
  expect(walked.pageSizes.length).toBe(depth === 0 ? 0 : depth + 1);
  for (let level = 1; level <= depth; level++) {
    const sizes = walked.pageSizes[level]!;
    expect(sizes.length).toBe(Math.ceil(count / fanout ** level));
    expect(sizes.slice(0, -1).every((size) => size === fanout)).toBe(true);
    expect(sizes.at(-1)).toBeGreaterThanOrEqual(1);
    expect(sizes.at(-1)).toBeLessThanOrEqual(fanout);
  }

  // The reader's own ways in agree.
  for (const i of sample(count)) expect(await leafAt(store, tree, i)).toEqual(leaves[i]!.ref);
  expect(await leafAt(store, tree, count)).toBeNull();
  expect(await leafAt(store, tree, -1)).toBeNull();
  const all = await leavesBetween(store, tree, 0, count);
  expect(all.refs).toEqual(leaves.map((leaf) => leaf.ref));
  if (depth > 0 && kind !== FENCE_NONE) expect(all.fences).toEqual(leaves.map((leaf) => leaf.fence));
  if (depth > 0 && kind !== FENCE_NONE) {
    for (const i of sample(count)) {
      const fence = leaves[i]!.fence!;
      // The fence itself, and a key just past it that is still short of the next leaf.
      for (const key of [fence, typeof fence === 'number' ? fence + 0.5 : `${fence}x`]) {
        expect(await leafFor(store, tree, key)).toEqual({ ref: leaves[i]!.ref, index: i, fence, nextFence: leaves[i + 1]?.fence ?? null });
      }
    }
  }

  // What waits in the builder is a partial group per level, plus leaves whose pack is still open in another stream.
  const perPack = new Map<string, number>();
  for (const leaf of leaves) perPack.set(leaf.ref[0], (perPack.get(leaf.ref[0]) ?? 0) + 1);
  const mostLeavesInOnePack = plan.shared ? 0 : Math.max(...perPack.values());
  expect(grown.mostWaiting).toBeLessThanOrEqual((fanout - 1) * (depth + 1) + mostLeavesInOnePack);
}

const KINDS: FenceKind[] = [FENCE_NONE, FENCE_TERM, FENCE_NUMBER];

describe('tree builder', () => {
  describe.each([2, 3, 4, 5])('with %i entries to a directory page', (fanout) => {
    // Around every point where the tree gains a level.
    const counts = [...new Set([0, 1, fanout - 1, fanout, fanout + 1, fanout ** 2 - 1, fanout ** 2, fanout ** 2 + 1, fanout ** 3, fanout ** 3 + 1])];

    it.each(counts)('builds a tree over %i leaves that reads back whole', async (count) => {
      let seed = fanout * 1000 + count;
      for (const [k, kind] of KINDS.entries()) {
        for (const [s, shared] of [false, true].entries()) {
          // A pack of one or two pages, or of a dozen. Each kind of tree and each stream layout gets both.
          await check({ count, fanout, kind, packTarget: (k + s) % 2 === 0 ? 48 : 400, shared, seed: seed++ });
        }
      }
    });
  });

  it('builds trees of any size that read back whole', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          count: fc.oneof(fc.nat(200), fc.nat(2500)),
          fanout: fc.integer({ min: 2, max: 5 }),
          kind: fc.constantFrom(...KINDS),
          packTarget: fc.constantFrom(48, 150, 400, 1500),
          shared: fc.boolean(),
          seed: fc.nat(),
        }),
        check,
      ),
      { numRuns: 15 },
    );
  });

  it('needs one level for up to a page of leaves, and one more each time that is multiplied by the fanout', () => {
    expect([1, 2, 4, 5, 16, 17, 64, 65].map((count) => grow({ count, fanout: 4, kind: FENCE_NONE, packTarget: 400, shared: false, seed: 1 }).tree.depth)).toEqual([0, 1, 1, 2, 2, 3, 3, 4]);
  });

  it('holds a handful of entries however many leaves pass through', () => {
    const plan = { count: 2500, fanout: 3, kind: FENCE_NUMBER, packTarget: 300, seed: 9 } as const;
    const apart = grow({ ...plan, shared: false });
    const together = grow({ ...plan, shared: true });
    expect(apart.tree.depth).toBe(8);
    // Two to a level at most, plus the leaves of one small pack while it is still open.
    expect(apart.mostWaiting).toBeLessThan(40);
    expect(together.mostWaiting).toBeLessThanOrEqual(2 * 9);
  });

  it('writes directory pages while leaves are still arriving', () => {
    const sink = new MemorySink();
    const writer = new PackWriter(sink, 64);
    const builder = new TreeBuilder(writer, 'dir', FENCE_NONE, 2);
    for (let i = 0; i < 256; i++) builder.add(writer.append('leaves', () => utf8(`leaf ${i}`)));
    const before = writer.byStream.get('dir')?.pages ?? 0;
    builder.finish(['leaves']);
    const after = writer.byStream.get('dir')!.pages;
    // 128 + 64 + ... + 1 directory pages in all. All but the last few were written before finish() was called.
    expect(after).toBe(255);
    expect(after - before).toBeLessThan(20);
  });

  it('refuses to finish while its leaves sit in a pack another stream still has open', () => {
    const writer = new PackWriter(new MemorySink(), 4096);
    const builder = new TreeBuilder(writer, 'dir', FENCE_NONE, 4);
    for (let i = 0; i < 3; i++) builder.add(writer.append('leaves', () => utf8(`leaf ${i}`)));
    expect(() => builder.finish()).toThrow('ref to a pack that is not finished');
  });

  it('refuses a fanout below two, which could never narrow down to one root', () => {
    const writer = new PackWriter(new MemorySink());
    expect(() => new TreeBuilder(writer, 'dir', FENCE_NONE, 1)).toThrow('fanout must be at least 2');
  });
});
