// The index format, version 1. Designed to hold from thousands to about a
// billion entries without changing structure.
//
// Page:    the logical unit. A raw DEFLATE stream of 64 KiB or less.
// Pack:    the physical unit, one block stored on Bulletin (2 MiB or less),
//          holding many pages back to back.
// Ref:     how one page names another: the pack's blake2b-256 digest, a byte
//          range, and a truncated SHA-256 of the stored page. A reader fetches
//          just the range and checks it, or fetches the whole pack and checks
//          that against the digest.
// Tree:    pages reached through directory pages of `fanout` entries, as many
//          levels deep as the page count needs.
// Segment: an immutable slice of the search index built from one batch of
//          entries. Entry numbers inside it ("docs") run from most to least
//          prominent, so a reader can stop early and still have the best ones.
// Overlay: what changes often: which files could be fetched, and which entries
//          have been withdrawn.
// Root:    one small JSON block listing segments and the overlay. It is the
//          only thing a pointer has to name.

export const FORMAT_VERSION = 1;

/** Bump when tokenizer, codecs or compressor change in a way that alters output bytes. */
export const ENCODER_ID = 'os2/fflate-0.8.2';

/** Largest stored (compressed) page. */
export const PAGE_MAX_BYTES = 64 * 1024;
/** Raw size a page of incompressible data may reach and still be sure to store under PAGE_MAX_BYTES. */
export const PAGE_RAW_TARGET = 60 * 1024;
/** Largest raw page a reader will inflate. */
export const PAGE_RAW_MAX = 1024 * 1024;
export const PACK_TARGET_BYTES = 512 * 1024;
export const PACK_MAX_BYTES = 2 * 1024 * 1024;
export const ROOT_MAX_BYTES = 32 * 1024;
export const PAGE_HASH_BYTES = 16;

/** Directory fanout for trees walked on most queries: smaller pages, one more level at very large sizes. */
export const DEFAULT_FANOUT = 256;
/** Directory fanout for trees addressed by position (key shards, pack lists) and for a term's chunk list. */
export const WIDE_FANOUT = 512;
export const RECORDS_PER_PAGE_MAX = 256;
/**
 * Raw bytes a record page aims for. Showing a result, or checking a candidate
 * against a query, means downloading the page its entry is on, so pages are kept
 * small. Smaller pages compress worse, and how much worse depends on the entries:
 * against 8 KiB pages, 4 KiB cost 3% more index on synthetic entries and 11% on
 * the first real catalog, and 2 KiB cost 8% and 31%. 4 KiB halves the cost of
 * reading an entry for the smaller of those prices.
 */
export const RECORD_PAGE_RAW_TARGET = 4 * 1024;
/**
 * Docs per liveness page. At most 3.25 bytes a doc (2 bits of status, a provider
 * set number under PROVIDER_SETS_MAX in two bytes, one byte of days), so a page
 * fits the 64 KiB limit even when nothing in it compresses.
 */
export const LIVE_DOCS_PER_PAGE = 16_384;
export const PROVIDER_SETS_MAX = 16_384;
export const DIGESTS_PER_PAGE = 1024;

/** Posting lists whose encoding is this small stay inside the term leaf. */
export const INLINE_POSTINGS_MAX_BYTES = 1024;
/** Most postings in one posting chunk page. */
/**
 * Most postings in a chunk. Small enough that checking a handful of docs against
 * a long list does not mean downloading a page at the size limit each time.
 */
export const CHUNK_POSTINGS_MAX = 16_384;
/** Raw bytes a term leaf aims for. A query reads one leaf per word, so small leaves keep lookups cheap. */
export const TERM_LEAF_RAW_TARGET = 16 * 1024;
/** A term's chunk list stays inside the term leaf up to this many chunks. */
export const INLINE_CHUNKS_MAX = 32;
/** Average number of entries aimed for in one key shard. */
export const KEY_SHARD_TARGET = 4096;
export const KEY_BITS = 40;

export const KINDS = ['other', 'book', 'image', 'article', 'audio', 'video', 'data'] as const;
export type Kind = (typeof KINDS)[number];

/** Where a posting matched. Combined with bitwise OR in the low three bits of a posting's payload. */
export const FIELD_TITLE = 1;
export const FIELD_CREATOR = 2;
export const FIELD_SUBJECT = 4;
/** The upper five bits of the payload hold the number of terms in the title, capped at this. */
export const TITLE_TERMS_MAX = 31;

/** Liveness of a record's file, two bits per record. */
export const LIVE_UNKNOWN = 0;
/** Nobody was sharing it at the last check. */
export const LIVE_GONE = 1;
/** Online, but only on peers a web page cannot reach. */
export const LIVE_UNREACHABLE = 2;
export const LIVE_OK = 3;
export type LiveStatus = 0 | 1 | 2 | 3;

/**
 * A catalog entry as the ingest step writes it, one JSON object per line.
 * This is the builder's input. Field names are stable: changing them is a
 * breaking change for every snapshot under data/.
 */
export interface SourceRecord {
  /** Collection id, for example "gutenberg-es". */
  collection: string;
  /** Stable id inside the collection, for example a Gutenberg number or a file stem. */
  id: string;
  title: string;
  /** People or bodies that made it, in catalog form ("Surname, Given"). */
  creators: string[];
  /** BCP 47 language tag, for example "es". Omit when unknown. */
  language?: string;
  /** Year of publication or creation, when known. */
  year?: number;
  kind: Kind;
  /** IANA media type of the main file, for example "text/html". */
  mediaType?: string;
  /** Size of the main file in bytes, when known. */
  size?: number;
  /**
   * Where the main file lives on IPFS.
   * `cid` alone: the file itself.
   * `cid` + `path`: a file inside a directory.
   * `path` alone: a file inside the collection's shared root directory.
   */
  address: { cid?: string; path?: string };
  subjects?: string[];
  /** Small extra facts worth showing, for example { album: "Apollo 11 Magazine 40/S" }. */
  extra?: Record<string, string>;
  /**
   * How prominent the entry is, as a whole number of zero or more. Higher comes
   * first in search results. Omit when the source has no such signal: entries
   * without one are ordered by title length, shortest first.
   */
  rank?: number;
}

/** A record as stored in the index and returned by the reader. */
export interface IndexRecord {
  collection: string;
  id: string;
  title: string;
  creators: string[];
  /** Empty when unknown. */
  language: string;
  /** 0 when unknown. */
  year: number;
  kind: Kind;
  /** Empty when unknown. */
  mediaType: string;
  /** -1 when unknown. */
  size: number;
  /** CIDv1 text, or empty when the record is addressed by path alone. */
  cid: string;
  path: string;
  subjects: string[];
  extra: [string, string][];
}

/** Names a page: [pack digest hex, byte offset, byte length, page hash hex]. */
export type Ref = [pack: string, offset: number, length: number, hash: string];

/**
 * Pages reached through `depth` levels of directory pages. With depth 0 the
 * root is the single leaf page itself. `count` is the number of leaf pages.
 */
export interface Tree {
  count: number;
  depth: number;
  /** Entries per directory page. Every directory page is full except the last at each level. */
  fanout: number;
  root: Ref | null;
}

/** What a tree's directory pages are ordered by. */
export const FENCE_NONE = 0;
/** Smallest term under each entry. */
export const FENCE_TERM = 1;
/** Smallest number (first doc) under each entry. */
export const FENCE_NUMBER = 2;
export type FenceKind = 0 | 1 | 2;

export interface PackSummary {
  count: number;
  bytes: number;
  /** Tree of pages holding DIGESTS_PER_PAGE raw pack digests each, in the order packs were written. */
  list: Tree;
  /** Digests of the packs written after that list was made: the ones holding the list itself. */
  tail: string[];
}

export interface SegmentHeader {
  /** Hex identity derived from the segment's content. */
  id: string;
  docCount: number;
  /** Entries per collection. */
  collections: { id: string; count: number }[];
  /** Term leaves, fenced by their first term. */
  terms: Tree;
  /** Record pages, fenced by their first doc. */
  records: Tree;
  /** Lookup from a CID or a collection and id to docs, in 2^bits shards addressed by number. */
  keys: { bits: number; count: number; tree: Tree };
  packs: PackSummary;
  stats: { terms: number; postings: number; pages: number };
}

export interface LiveCounts {
  ok: number;
  unreachable: number;
  gone: number;
  unknown: number;
}

export interface OverlaySegment {
  /** One page per LIVE_DOCS_PER_PAGE docs, addressed by number. Absent pages mean "unknown". */
  live: Tree;
  /** Docs withdrawn from the index, as pages of ascending doc numbers, fenced by first doc. */
  removed: Tree;
  removedCount: number;
}

export interface CollectionAvailability {
  /** How many of the collection's files were checked in the latest pass. */
  checked: number;
  counts: LiveCounts;
}

/** A snapshot of which files could be fetched. Replaced as a whole when checks run. */
export interface OverlayHeader {
  /** When the latest check finished, ISO 8601. */
  asOf: string;
  /** Places that serve raw blocks: https origins, or "bulletin" for the chain itself. */
  providers: string[];
  /** Each set lists indexes into `providers`. Set 0 is always empty. */
  providerSets: number[][];
  /** Keyed by segment id. */
  segments: Record<string, OverlaySegment>;
  /** Keyed by collection id. */
  availability: Record<string, CollectionAvailability>;
  packs: PackSummary;
}

export interface CollectionInfo {
  id: string;
  name: string;
  description: string;
  licence: string;
  licenceUrl?: string;
  source: string;
  sourceUrl: string;
  /**
   * Where an entry's original listing is, with {id} or the name of one of the
   * entry's extra fields in braces, for example "https://example.org/books/{id}".
   */
  itemUrl?: string;
  /** Shared root directory CID for collections whose records carry only a path. */
  root?: string;
  count: number;
}

/** The one mutable thing: the block the index-root pointer names. */
export interface RootManifest {
  type: 'open-stacks-root';
  format: typeof FORMAT_VERSION;
  encoder: string;
  /** Increases with every published root. */
  sequence: number;
  builtAt: string;
  /** CID of the root this one replaced. */
  previous?: string;
  docCount: number;
  collections: CollectionInfo[];
  /** Largest first. A reader searches every segment. */
  segments: SegmentHeader[];
  overlay: OverlayHeader | null;
}
