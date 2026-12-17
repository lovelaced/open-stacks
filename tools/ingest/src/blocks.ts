// Checking and decoding the IPFS blocks the ingest reads: UnixFS directories
// (one per Gutenberg book) and single-block UnixFS files (the Apollo sidecars).

import { createHash } from 'node:crypto';
import * as dagPb from '@ipld/dag-pb';
import { UnixFS } from 'ipfs-unixfs';
import { CID } from 'multiformats/cid';

const CODEC_DAG_PB = 0x70;
const MH_SHA2_256 = 0x12;

/** Parses a CID and insists on what every CID in the source listings is: dag-pb with sha2-256. */
export function parseDagPbCid(text: string): CID {
  const cid = CID.parse(text);
  if (cid.code !== CODEC_DAG_PB) throw new Error(`${text} is not a dag-pb CID`);
  if (cid.multihash.code !== MH_SHA2_256) throw new Error(`${text} is not hashed with sha2-256`);
  return cid;
}

/** True when the SHA-256 of `bytes` is the digest inside `cid`. */
export function blockMatches(cid: CID, bytes: Uint8Array): boolean {
  const digest = createHash('sha256').update(bytes).digest();
  const want = cid.multihash.digest;
  return digest.length === want.length && digest.equals(want);
}

export interface DirEntry {
  name: string;
  cid: string;
  /** Size of everything under the link, as the directory records it. */
  tsize?: number;
}

/** The entries of a plain UnixFS directory block. */
export function decodeDirectory(bytes: Uint8Array): DirEntry[] {
  const node = dagPb.decode(bytes);
  if (node.Data === undefined) throw new Error('block has no UnixFS data');
  const type = UnixFS.unmarshal(node.Data).type;
  if (type !== 'directory') throw new Error(`block is a UnixFS ${type}, not a directory`);
  return node.Links.map((link) => {
    const entry: DirEntry = { name: link.Name ?? '', cid: link.Hash.toString() };
    if (link.Tsize !== undefined) entry.tsize = link.Tsize;
    return entry;
  });
}

/** `index.html` when the directory has one, otherwise its only .html or .htm entry. */
export function pickMainHtml(entries: DirEntry[]): DirEntry | undefined {
  const index = entries.find((e) => e.name === 'index.html');
  if (index !== undefined) return index;
  const pages = entries.filter((e) => /\.html?$/i.test(e.name));
  return pages.length === 1 ? pages[0] : undefined;
}

export interface MainFile {
  /** Path under the starting directory, for example "index.html". */
  path: string;
  size?: number;
}

/**
 * Finds the main HTML file under a directory. A directory that holds nothing
 * but one entry is taken as a wrapper and looked into, up to `maxDepth` levels:
 * books whose title has a "/" were uploaded as `<first half>/<second half>/index.html`.
 * `open` gives the entries of an entry that is a directory, or nothing when it is not.
 */
export async function locateMainHtml(
  root: DirEntry[],
  open: (entry: DirEntry) => Promise<DirEntry[] | undefined>,
  maxDepth = 3,
): Promise<MainFile | undefined> {
  let entries = root;
  let prefix = '';
  for (let depth = 0; ; depth++) {
    const main = pickMainHtml(entries);
    if (main !== undefined) {
      const found: MainFile = { path: prefix + main.name };
      if (main.tsize !== undefined) found.size = main.tsize;
      return found;
    }
    const only = entries.length === 1 ? entries[0] : undefined;
    if (only === undefined || depth >= maxDepth) return undefined;
    if (only.name === '' || only.name === '.' || only.name === '..' || only.name.includes('/')) return undefined;
    const inside = await open(only);
    if (inside === undefined) return undefined;
    prefix += `${only.name}/`;
    entries = inside;
  }
}

/** The content of a UnixFS file that fits in one block. */
export function decodeSingleBlockFile(bytes: Uint8Array): Uint8Array {
  const node = dagPb.decode(bytes);
  if (node.Data === undefined) throw new Error('block has no UnixFS data');
  const file = UnixFS.unmarshal(node.Data);
  if (file.type !== 'file') throw new Error(`block is a UnixFS ${file.type}, not a file`);
  if (node.Links.length > 0) throw new Error('file spans several blocks');
  return file.data ?? new Uint8Array(0);
}

/**
 * The block a default importer makes for a small file. Wrapping cached content
 * again and hashing it shows whether the cache still matches its CID.
 */
export function encodeSingleBlockFile(content: Uint8Array): Uint8Array {
  const data = new UnixFS({ type: 'file', data: content }).marshal();
  return dagPb.encode({ Data: data, Links: [] });
}
