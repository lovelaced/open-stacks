// Lists every pack an index is made of. A visitor's browser never needs this:
// it is for whoever stores the index, checks it, or clears out an old version.

import { decodeDigestPage } from '@open-stacks/format';
import type { PackSummary, RootManifest } from '@open-stacks/format';
import type { PageStore } from './pages.ts';
import { leavesBetween } from './tree.ts';

async function listed(store: PageStore, packs: PackSummary, signal?: AbortSignal): Promise<string[]> {
  const { refs } = await leavesBetween(store, packs.list, 0, packs.list.count, signal);
  const pages = await Promise.all(refs.map((ref) => store.get(ref, decodeDigestPage, signal)));
  const out = pages.flat();
  out.push(...packs.tail);
  if (out.length !== packs.count) throw new Error(`pack list has ${out.length} entries where ${packs.count} were expected`);
  return out;
}

/** Digests of all packs under a root, segment by segment and then the overlay, without repeats. */
export async function listPacks(store: PageStore, root: RootManifest, signal?: AbortSignal): Promise<string[]> {
  const groups = await Promise.all([
    ...root.segments.map((segment) => listed(store, segment.packs, signal)),
    ...(root.overlay ? [listed(store, root.overlay.packs, signal)] : []),
  ]);
  return [...new Set(groups.flat())];
}
