// Puts a freshly built root in line behind the one that is published.
//
// A build starts from nothing, so on its own it cannot know how many roots came
// before it. The name's record can: it says which root visitors are reading
// now. The new root takes the next number and names that root as the one it
// replaces, which is how a page holding an older root knows this one is newer.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeRoot, encodeRoot, packCid, packDigest, rootAfter, sameIndex } from '@open-stacks/format';
import type { RootManifest } from '@open-stacks/format';
import { FallbackSource, GatewaySource, PASEO_NEXT_BULLETIN, PASEO_NEXT_POINTER, RpcSource, StacksIndex, readPointer } from '@open-stacks/reader';

export interface FollowOptions {
  /** Build folder holding root.json and root.cid. */
  dir: string;
  gateway?: string;
  rpc?: string;
  log?: (line: string) => void;
  /** Replace the network in tests. */
  pointer?: () => Promise<string | null>;
  published?: (cid: string) => Promise<RootManifest>;
}

export interface FollowResult {
  /** The root the name pointed at, or null when it pointed at nothing. */
  published: string | null;
  /** The local root before and after. */
  before: string;
  after: string;
  /** What was done, in a few words. */
  outcome: 'first' | 'same' | 'already-published' | 'follows' | 'unreadable';
}

function readPublished(gateway: string, rpc: string): (cid: string) => Promise<RootManifest> {
  return async (cid) => (await StacksIndex.open(new FallbackSource([new GatewaySource(gateway), new RpcSource(rpc)]), cid)).root;
}

export async function follow(options: FollowOptions): Promise<FollowResult> {
  const log = options.log ?? (() => undefined);
  const rootPath = join(options.dir, 'root.json');
  const bytes = new Uint8Array(readFileSync(rootPath));
  const local = decodeRoot(bytes);
  const before = packCid(packDigest(bytes));
  const write = (root: RootManifest): string => {
    const next = encodeRoot(root);
    const cid = packCid(packDigest(next));
    writeFileSync(rootPath, next);
    writeFileSync(join(options.dir, 'root.cid'), `${cid}\n`);
    return cid;
  };

  const published = await (options.pointer ?? (() => readPointer(PASEO_NEXT_POINTER)))();
  if (published === null) {
    log('the name points at nothing yet, so this is the first root');
    return { published, before, after: before, outcome: 'first' };
  }
  if (published === before) {
    log(`the name already points at this root (number ${local.sequence})`);
    return { published, before, after: before, outcome: 'same' };
  }

  let current: RootManifest;
  try {
    current = await (options.published ?? readPublished(options.gateway ?? PASEO_NEXT_BULLETIN.gateway, options.rpc ?? PASEO_NEXT_BULLETIN.rpc))(published);
  } catch (error) {
    // After a reset of the test network the name can outlive the data it points at.
    log(`the published root ${published} cannot be read (${(error as Error).message}), so the new root keeps number ${local.sequence}`);
    return { published, before, after: before, outcome: 'unreadable' };
  }

  if (sameIndex(local, current) && packCid(packDigest(encodeRoot(current))) === published) {
    // Nothing changed since the last publish. Keep the published root, so a second run stores nothing.
    const after = write(current);
    log(`this build is what the name already points at (number ${current.sequence}), so that root is kept`);
    return { published, before, after, outcome: 'already-published' };
  }

  const after = write(rootAfter(local, { cid: published, sequence: current.sequence }));
  log(`root ${after} is number ${current.sequence + 1} and replaces ${published}`);
  return { published, before, after, outcome: 'follows' };
}
