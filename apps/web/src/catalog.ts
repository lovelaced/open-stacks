// Opens the search index. The site carries the root it was built with, so it can
// start at once, and asks the name service in the background whether a newer
// root has been published since.

import { FallbackSource, GatewaySource, RpcSource, StacksIndex, readPointer } from '@open-stacks/reader';
import type { BlockSource } from '@open-stacks/reader';
import { BAKED_ROOT, BULLETIN_GATEWAY, BULLETIN_RPC, LOCAL_INDEX } from './config.ts';

function source(): BlockSource {
  if (LOCAL_INDEX) return new GatewaySource(location.origin);
  return new FallbackSource([new GatewaySource(BULLETIN_GATEWAY), new RpcSource(BULLETIN_RPC)]);
}

async function open(rootCid: string): Promise<StacksIndex> {
  const index = await StacksIndex.open(source(), rootCid);
  // Fetch the tops of the index's trees now, so the first search does not wait for them.
  index.warmup().catch(() => undefined);
  return index;
}

/**
 * Open the index. `onNewer` is called later if a newer one turns up.
 * Throws when neither the built-in root nor the published one can be opened.
 *
 * Both are tried at once and the first to open is used. The built-in root
 * usually wins, since it needs no lookup. If its blocks are gone (the test
 * network was reset, or the site is older than what the chain still holds), the
 * published one takes over without waiting for the first to time out.
 */
export async function openCatalog(onNewer: (index: StacksIndex) => void): Promise<StacksIndex> {
  const published = LOCAL_INDEX ? Promise.resolve(null) : readPointer().catch(() => null);
  const attempts: Promise<StacksIndex>[] = [];
  if (BAKED_ROOT !== '') attempts.push(open(BAKED_ROOT));
  attempts.push(
    published.then((cid) => {
      if (!cid) throw new Error('no index has been published yet');
      if (cid === BAKED_ROOT) throw new Error('the published index is the built-in one');
      return open(cid);
    }),
  );
  let first: StacksIndex;
  try {
    first = await Promise.any(attempts);
  } catch (error) {
    throw error instanceof AggregateError ? (error.errors[0] ?? error) : error;
  }
  // Whichever opens second replaces the first if it is newer.
  for (const attempt of attempts) {
    attempt.then(
      (other) => {
        if (other !== first && other.root.sequence > first.root.sequence) onNewer(other);
        else if (other !== first && other.root.sequence === first.root.sequence && other.root.builtAt > first.root.builtAt) onNewer(other);
      },
      () => undefined,
    );
  }
  return first;
}
