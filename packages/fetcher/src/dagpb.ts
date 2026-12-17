/**
 * Read-only decoders for the two protobuf messages a UnixFS walk needs:
 * the dag-pb node and the UnixFS `Data` message inside it. Decoding only,
 * and only the fields used here, which keeps protobuf runtimes out of the
 * bundle. The tests compare these against `@ipld/dag-pb` and `ipfs-unixfs`
 * on every block they generate.
 *
 * Blocks reach this code after their hash was checked, so the input is what
 * the publisher made. It can still be malformed, so every read is bounds
 * checked and a bad block ends in an `unsupported` error.
 */
import type { CID } from './cid.ts';
import { cidFromBytes } from './cid.ts';
import { FetchError } from './errors.ts';

export interface PbLink {
  cid: CID;
  name: string;
  /** Total size of the blocks under this link, as recorded by the parent. */
  tsize: number | undefined;
}

export interface PbNode {
  data: Uint8Array | undefined;
  links: PbLink[];
}

export const UNIXFS_RAW = 0;
export const UNIXFS_DIRECTORY = 1;
export const UNIXFS_FILE = 2;
export const UNIXFS_METADATA = 3;
export const UNIXFS_SYMLINK = 4;
export const UNIXFS_HAMT_SHARD = 5;

export interface UnixFsData {
  type: number;
  data: Uint8Array | undefined;
  filesize: number | undefined;
  blocksizes: number[];
  hashType: number | undefined;
  fanout: number | undefined;
}

interface Cursor {
  buf: Uint8Array;
  pos: number;
  end: number;
}

const WIRE_VARINT = 0;
const WIRE_FIXED64 = 1;
const WIRE_BYTES = 2;
const WIRE_FIXED32 = 5;

function malformed(what: string): FetchError {
  return new FetchError('unsupported', {
    message: `A block of this content could not be read (${what}).`,
  });
}

function varint(c: Cursor): number {
  let value = 0;
  let scale = 1;
  for (let i = 0; i < 10; i++) {
    if (c.pos >= c.end) throw malformed('number cut short');
    const byte = c.buf[c.pos++]!;
    value += (byte & 0x7f) * scale;
    if (byte < 0x80) {
      if (!Number.isSafeInteger(value)) throw malformed('number too large');
      return value;
    }
    scale *= 128;
  }
  throw malformed('number too long');
}

function lengthDelimited(c: Cursor): Uint8Array {
  const length = varint(c);
  if (length > c.end - c.pos) throw malformed('field cut short');
  const out = c.buf.subarray(c.pos, c.pos + length);
  c.pos += length;
  return out;
}

function skip(c: Cursor, wire: number): void {
  if (wire === WIRE_VARINT) {
    varint(c);
  } else if (wire === WIRE_BYTES) {
    lengthDelimited(c);
  } else if (wire === WIRE_FIXED64 || wire === WIRE_FIXED32) {
    const width = wire === WIRE_FIXED64 ? 8 : 4;
    if (width > c.end - c.pos) throw malformed('field cut short');
    c.pos += width;
  } else {
    throw malformed('unknown field kind');
  }
}

/** Calls `onField` for each field, which must consume the value or return false to have it skipped. */
function eachField(bytes: Uint8Array, onField: (field: number, wire: number, c: Cursor) => boolean): void {
  const c: Cursor = { buf: bytes, pos: 0, end: bytes.length };
  while (c.pos < c.end) {
    const tag = varint(c);
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (!onField(field, wire, c)) skip(c, wire);
  }
}

const utf8 = new TextDecoder();

function decodeLink(bytes: Uint8Array): PbLink {
  let hash: Uint8Array | undefined;
  let name = '';
  let tsize: number | undefined;
  eachField(bytes, (field, wire, c) => {
    if (field === 1 && wire === WIRE_BYTES) hash = lengthDelimited(c);
    else if (field === 2 && wire === WIRE_BYTES) name = utf8.decode(lengthDelimited(c));
    else if (field === 3 && wire === WIRE_VARINT) tsize = varint(c);
    else return false;
    return true;
  });
  if (!hash) throw malformed('link without a target');
  let cid: CID;
  try {
    cid = cidFromBytes(hash);
  } catch {
    throw malformed('link target is not a content ID');
  }
  return { cid, name, tsize };
}

export function decodeNode(bytes: Uint8Array): PbNode {
  let data: Uint8Array | undefined;
  const links: PbLink[] = [];
  eachField(bytes, (field, wire, c) => {
    if (field === 1 && wire === WIRE_BYTES) data = lengthDelimited(c);
    else if (field === 2 && wire === WIRE_BYTES) links.push(decodeLink(lengthDelimited(c)));
    else return false;
    return true;
  });
  return { data, links };
}

export function decodeUnixFs(bytes: Uint8Array | undefined): UnixFsData {
  if (!bytes) throw malformed('not a UnixFS node');
  let type: number | undefined;
  let data: Uint8Array | undefined;
  let filesize: number | undefined;
  let hashType: number | undefined;
  let fanout: number | undefined;
  const blocksizes: number[] = [];
  eachField(bytes, (field, wire, c) => {
    if (field === 1 && wire === WIRE_VARINT) type = varint(c);
    else if (field === 2 && wire === WIRE_BYTES) data = lengthDelimited(c);
    else if (field === 3 && wire === WIRE_VARINT) filesize = varint(c);
    else if (field === 4 && wire === WIRE_VARINT) blocksizes.push(varint(c));
    else if (field === 4 && wire === WIRE_BYTES) {
      // Packed form. The usual writers do not pack, but both are valid protobuf.
      const packed = lengthDelimited(c);
      const p: Cursor = { buf: packed, pos: 0, end: packed.length };
      while (p.pos < p.end) blocksizes.push(varint(p));
    } else if (field === 5 && wire === WIRE_VARINT) hashType = varint(c);
    else if (field === 6 && wire === WIRE_VARINT) fanout = varint(c);
    else return false;
    return true;
  });
  if (type === undefined) throw malformed('not a UnixFS node');
  return { type, data, filesize, blocksizes, hashType, fanout };
}
