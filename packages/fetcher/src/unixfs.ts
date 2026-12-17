/**
 * Walking UnixFS: following a path through directories, and turning a file's
 * tree of blocks into its bytes in order.
 */
import type { CID } from './cid.ts';
import { CODEC_RAW, assertWalkable } from './cid.ts';
import type { PbLink, PbNode, UnixFsData } from './dagpb.ts';
import {
  UNIXFS_DIRECTORY,
  UNIXFS_FILE,
  UNIXFS_HAMT_SHARD,
  UNIXFS_RAW,
  UNIXFS_SYMLINK,
  decodeNode,
  decodeUnixFs,
} from './dagpb.ts';
import { FetchError, aborted } from './errors.ts';
import { hamtKey, prefixLengthFor } from './hamt.ts';
import type { Session } from './session.ts';
import type { DirectoryEntry, Progress } from './types.ts';

export interface FileRoot {
  kind: 'file';
  cid: CID;
  /** Bytes held by the root block itself. */
  inline: Uint8Array | undefined;
  links: PbLink[];
  size: number | undefined;
}

export interface DirectoryRoot {
  kind: 'directory';
  cid: CID;
  node: PbNode;
  /** Set for a HAMT-sharded directory. */
  fanout: number | undefined;
}

function unsupported(cid: CID, message: string): FetchError {
  return new FetchError('unsupported', { cid: cid.toString(), message });
}

function notFound(cid: CID, message: string): FetchError {
  return new FetchError('not-found', { cid: cid.toString(), message });
}

interface Decoded {
  node: PbNode;
  unixfs: UnixFsData;
}

function decode(cid: CID, block: Uint8Array): Decoded {
  try {
    const node = decodeNode(block);
    return { node, unixfs: decodeUnixFs(node.data) };
  } catch (err) {
    if (err instanceof FetchError) throw new FetchError(err.code, { cid: cid.toString(), message: err.message });
    throw err;
  }
}

function fileRoot(cid: CID, { node, unixfs }: Decoded): FileRoot {
  const inline = unixfs.data;
  let size = unixfs.filesize;
  if (size === undefined) {
    if (node.links.length === 0) size = inline?.length ?? 0;
    else if (unixfs.blocksizes.length === node.links.length) {
      size = unixfs.blocksizes.reduce((sum, n) => sum + n, inline?.length ?? 0);
    }
  }
  return { kind: 'file', cid, inline, links: node.links, size };
}

async function findInShard(session: Session, first: Decoded, name: string): Promise<PbLink | undefined> {
  const key = hamtKey(name, first.unixfs.fanout, first.unixfs.hashType);
  let node = first.node;
  for (let depth = 0; ; depth++) {
    const prefix = key.prefixAt(depth);
    let deeper: PbLink | undefined;
    for (const link of node.links) {
      if (!link.name.startsWith(prefix)) continue;
      if (link.name.length === key.prefixLength) deeper = link;
      else if (link.name.slice(key.prefixLength) === name) return link;
    }
    if (!deeper) return undefined;
    assertWalkable(deeper.cid);
    const next = decode(deeper.cid, await session.get(deeper.cid));
    if (next.unixfs.type !== UNIXFS_HAMT_SHARD) {
      throw unsupported(deeper.cid, 'Part of this folder is not stored the way the rest of it says.');
    }
    node = next.node;
  }
}

/**
 * Follows `segments` from the root. Fetches the root block and one block per
 * directory level (more inside a sharded directory), nothing else.
 */
export async function resolvePath(session: Session, root: CID, segments: string[]): Promise<FileRoot | DirectoryRoot> {
  let cid = root;
  assertWalkable(cid);
  let block = await session.get(cid);

  for (let i = 0; ; i++) {
    const rest = segments.slice(i).join('/');
    if (cid.code === CODEC_RAW) {
      if (i < segments.length) throw notFound(cid, `There is no "${rest}" here, because this is a file and not a folder.`);
      return { kind: 'file', cid, inline: block, links: [], size: block.length };
    }

    const decoded = decode(cid, block);
    const type = decoded.unixfs.type;
    if (type === UNIXFS_FILE || type === UNIXFS_RAW) {
      if (i < segments.length) throw notFound(cid, `There is no "${rest}" here, because this is a file and not a folder.`);
      return fileRoot(cid, decoded);
    }
    if (type !== UNIXFS_DIRECTORY && type !== UNIXFS_HAMT_SHARD) {
      throw unsupported(
        cid,
        type === UNIXFS_SYMLINK
          ? 'This path leads to a shortcut to another file, which this reader does not follow.'
          : 'This content is not a file or a folder.',
      );
    }
    if (i === segments.length) {
      const fanout = type === UNIXFS_HAMT_SHARD ? decoded.unixfs.fanout : undefined;
      // Rejects a sharded directory whose settings this reader cannot follow.
      if (type === UNIXFS_HAMT_SHARD) hamtKey('', decoded.unixfs.fanout, decoded.unixfs.hashType);
      return { kind: 'directory', cid, node: decoded.node, fanout };
    }

    const name = segments[i]!;
    const link =
      type === UNIXFS_DIRECTORY
        ? decoded.node.links.find((l) => l.name === name)
        : await findInShard(session, decoded, name);
    if (!link) throw notFound(cid, `There is no "${name}" in this folder.`);
    cid = link.cid;
    assertWalkable(cid);
    block = await session.get(cid);
  }
}

function entry(link: PbLink, prefixLength: number): DirectoryEntry {
  return { name: link.name.slice(prefixLength), cid: link.cid.toString(), size: link.tsize };
}

/** Entries that can be read from the directory's root block without fetching anything. */
export function visibleEntries(dir: DirectoryRoot): { entries: DirectoryEntry[]; complete: boolean } {
  if (dir.fanout === undefined) {
    return { entries: dir.node.links.map((l) => entry(l, 0)), complete: true };
  }
  const prefixLength = prefixLengthFor(dir.fanout);
  const here = dir.node.links.filter((l) => l.name.length > prefixLength);
  return { entries: here.map((l) => entry(l, prefixLength)), complete: here.length === dir.node.links.length };
}

/** Every entry of a directory, fetching deeper shard blocks one at a time as needed. */
export async function* listDirectory(session: Session, dir: DirectoryRoot): AsyncGenerator<DirectoryEntry, void, undefined> {
  if (dir.fanout === undefined) {
    for (const link of dir.node.links) yield entry(link, 0);
    return;
  }
  const prefixLength = prefixLengthFor(dir.fanout);
  // Depth first with an explicit stack, so entries come out in link order.
  const stack: { links: PbLink[]; next: number }[] = [{ links: dir.node.links, next: 0 }];
  while (stack.length > 0) {
    const top = stack[stack.length - 1]!;
    const link = top.links[top.next++];
    if (!link) {
      stack.pop();
    } else if (link.name.length > prefixLength) {
      yield entry(link, prefixLength);
    } else {
      assertWalkable(link.cid);
      const shard = decode(link.cid, await session.get(link.cid));
      if (shard.unixfs.type !== UNIXFS_HAMT_SHARD) {
        throw unsupported(link.cid, 'Part of this folder is not stored the way the rest of it says.');
      }
      stack.push({ links: shard.node.links, next: 0 });
    }
  }
}

interface Pending {
  cid: CID;
  block: Promise<Uint8Array> | undefined;
}

export interface StreamOptions {
  concurrency: number;
  onProgress: ((progress: Progress) => void) | undefined;
}

/**
 * The file's bytes in order.
 *
 * Blocks still to be read sit in `queue` in file order (head at the end of
 * the array). The first `concurrency` of them are fetched ahead, with at
 * most `concurrency` requests in flight, and a block is only handed on when
 * it is the head. When the head turns out to be an inner node its children
 * take its place at the head. Nothing more is fetched until the reader asks,
 * so memory stays at a few blocks no matter how large the file is.
 */
export function fileStream(session: Session, root: FileRoot, options: StreamOptions): ReadableStream<Uint8Array> {
  const ctl = new AbortController();
  const queue: Pending[] = [];
  const waiting: (() => void)[] = [];
  let inFlight = 0;
  let finished = false;
  let bytes = 0;
  let blocks = 1;
  let inline = root.inline;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;

  const push = (links: PbLink[]): void => {
    for (let i = links.length - 1; i >= 0; i--) {
      const cid = links[i]!.cid;
      assertWalkable(cid);
      queue.push({ cid, block: undefined });
    }
  };

  const fill = (): void => {
    if (finished) return;
    const last = Math.max(0, queue.length - options.concurrency);
    for (let i = queue.length - 1; i >= last && inFlight < options.concurrency; i--) {
      const item = queue[i]!;
      if (item.block) continue;
      inFlight++;
      const settled = (): void => {
        inFlight--;
        for (const wake of waiting.splice(0)) wake();
        fill();
      };
      item.block = session.get(item.cid, ctl.signal);
      item.block.then(settled, settled);
    }
  };

  const stop = (): void => {
    finished = true;
    session.signal?.removeEventListener('abort', onAbort);
    ctl.abort();
    for (const wake of waiting.splice(0)) wake();
  };
  const fail = (err: unknown): void => {
    if (finished) return;
    stop();
    controller?.error(err);
  };
  const onAbort = (): void => fail(aborted(root.cid.toString()));

  const report = (): void => {
    options.onProgress?.({ bytes, total: root.size, blocks });
  };

  /** Resolves to the next piece of file data, or undefined at the end. */
  const next = async (): Promise<Uint8Array | undefined> => {
    for (;;) {
      if (inline) {
        const data = inline;
        inline = undefined;
        if (data.length > 0) return data;
      }
      fill();
      const head = queue[queue.length - 1];
      if (!head) return undefined;
      if (!head.block) {
        // Every slot is taken by blocks further along. Wait for one to free up.
        await new Promise<void>((resolve) => waiting.push(resolve));
        if (finished) return undefined;
        continue;
      }
      const block = await head.block;
      queue.pop();
      blocks++;
      if (head.cid.code === CODEC_RAW) {
        inline = block;
      } else {
        const { node, unixfs } = decode(head.cid, block);
        if (unixfs.type !== UNIXFS_FILE && unixfs.type !== UNIXFS_RAW) {
          throw unsupported(head.cid, 'Part of this file is not file data.');
        }
        push(node.links);
        inline = unixfs.data;
      }
      // Start on the blocks that just moved into the window before handing this one on.
      fill();
      if (!inline || inline.length === 0) report();
    }
  };

  return new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      if (session.signal?.aborted) {
        onAbort();
        return;
      }
      session.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        push(root.links);
        fill();
      } catch (err) {
        fail(err);
      }
    },
    async pull(c) {
      try {
        const data = await next();
        if (finished) return;
        if (!data) {
          stop();
          c.close();
          return;
        }
        bytes += data.length;
        c.enqueue(data);
        report();
      } catch (err) {
        fail(err);
      }
    },
    cancel() {
      stop();
    },
  });
}
