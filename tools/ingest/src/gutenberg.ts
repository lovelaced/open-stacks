// Collection 1: Project Gutenberg, Spanish.
//
//   node tools/ingest/src/gutenberg.ts [--offline] [--rps 5]
//
// Reads data/sources/gutenberg-es/added.txt, looks inside each book's IPFS
// directory for its HTML file, joins Project Gutenberg's catalog and writes
// data/gutenberg-es.ndjson. Every block and the catalog are cached, so a
// second run touches the network only for what is still missing.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { CID } from 'multiformats/cid';
import type { DirEntry, MainFile } from './blocks.ts';
import { blockMatches, decodeDirectory, locateMainHtml, parseDagPbCid } from './blocks.ts';
import type { CatalogFile, CatalogRow } from './catalog.ts';
import { CatalogTooLarge, ensureCatalog, readCatalogRows } from './catalog.ts';
import type { SourceRecord } from './format.ts';
import { BlockFetcher, StopRun, describe, pool } from './net.ts';
import type { ListingEntry } from './parse.ts';
import { catalogLanguage, catalogTitle, collapse, creatorNames, deathYear, leadAuthor, parseAuthors, parseListingLine, splitSubjects } from './parse.ts';
import { CACHE_DIR, GUTENBERG_OUT, RUN_LOG, SOURCES_DIR, USER_AGENT, isMain, parseArgs } from './paths.ts';
import { appendRunLog, byNumber, writeRecords } from './records.ts';

const COLLECTION = 'gutenberg-es';
const LISTING = resolve(SOURCES_DIR, 'gutenberg-es/added.txt');
const BLOCK_CACHE = resolve(CACHE_DIR, 'gutenberg-es');
/** The first is asked first; the second only when the first fails. */
const HOSTS = ['https://main2.ezpdpz.net', 'https://ipfs.filebase.io'];

export interface Book {
  entry: ListingEntry;
  /** The directory's entries, when its block could be fetched and decoded. */
  entries?: DirEntry[];
  /** The main HTML file under the directory, when one could be found. */
  main?: MainFile;
  row?: CatalogRow;
}

/** Builds the record for one book from the listing line, its directory and its catalog row. */
export function buildRecord(book: Book): SourceRecord {
  const { entry, row } = book;
  const authors = row === undefined ? [] : parseAuthors(row.authors);
  const fromCatalog = row === undefined ? '' : catalogTitle(row.title);

  let creators = creatorNames(authors);
  if (row === undefined && entry.author !== '') creators = [entry.author];

  const record: SourceRecord = {
    collection: COLLECTION,
    id: entry.id,
    title: fromCatalog !== '' ? fromCatalog : entry.title,
    creators,
    kind: 'book',
    mediaType: 'text/html',
    address: { cid: entry.cid },
  };

  // Spanish wherever the catalog lists it at all: readers with English notes are "en; es".
  const language = row === undefined ? undefined : catalogLanguage(row.language, 'es');
  if (language !== undefined) record.language = language;

  // Without a main file the address is the bare directory and there is no size.
  // The run reports every such book, so the gap does not go unnoticed.
  if (book.main !== undefined) {
    record.address.path = book.main.path;
    if (book.main.size !== undefined) record.size = book.main.size;
  }

  const extra: Record<string, string> = { gutenbergId: entry.id };
  if (row !== undefined) {
    const subjects = splitSubjects(row.subjects);
    if (subjects.length > 0) record.subjects = subjects;

    const released = collapse(row.issued);
    if (released !== '') extra['released'] = released;
    // The dates are the author's: an editor or compiler listed first is passed over,
    // and a book whose every creator has a role note gets no dates at all.
    const years = leadAuthor(authors)?.years;
    if (years !== undefined) {
      extra['authorYears'] = years;
      const died = deathYear(years);
      if (died !== undefined) extra['authorDied'] = died;
    }
    const locc = collapse(row.locc);
    if (locc !== '') extra['locc'] = locc;
  }
  record.extra = extra;
  return record;
}

function readListing(): ListingEntry[] {
  const lines = readFileSync(LISTING, 'utf8').split('\n').filter((line) => line.trim() !== '');
  const entries = lines.map(parseListingLine);
  const ids = new Set<string>();
  const cids = new Set<string>();
  for (const entry of entries) {
    if (ids.has(entry.id)) throw new Error(`the listing has book ${entry.id} twice`);
    if (cids.has(entry.cid)) throw new Error(`the listing has CID ${entry.cid} twice`);
    ids.add(entry.id);
    cids.add(entry.cid);
  }
  return entries;
}

function cachedBlock(cid: CID): Uint8Array | undefined {
  const path = resolve(BLOCK_CACHE, `${cid.toString()}.bin`);
  if (!existsSync(path)) return undefined;
  const bytes = readFileSync(path);
  return blockMatches(cid, bytes) ? bytes : undefined;
}

function storeBlock(cid: CID, bytes: Uint8Array): void {
  const path = resolve(BLOCK_CACHE, `${cid.toString()}.bin`);
  writeFileSync(`${path}.part`, bytes);
  renameSync(`${path}.part`, path);
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2), { offline: 'flag', rps: 'number' });
  const offline = args['offline'] === true;
  const started = Date.now();
  const listing = readListing();
  mkdirSync(BLOCK_CACHE, { recursive: true });

  const fetcher = new BlockFetcher({
    userAgent: USER_AGENT,
    rps: typeof args['rps'] === 'number' ? Math.min(args['rps'], 5) : 5,
    timeoutMs: 30_000,
    maxBodyBytes: 1_000_000,
    refusalLimit: 5,
    failureLimit: 20,
    budgetBytes: 4_000_000,
  });

  // Step 1: the directory block of every book, and of the wrapper directory inside it when there is one.
  const books: Book[] = listing.map((entry) => ({ entry }));
  const dirFailures: { id: string; cid: string; why: string }[] = [];
  let fromCache = 0;
  let fetched = 0;

  const loadBlock = async (cid: CID): Promise<Uint8Array | string> => {
    const cached = cachedBlock(cid);
    if (cached !== undefined) {
      fromCache++;
      return cached;
    }
    if (offline) return 'not cached and --offline was given';
    const got = await fetcher.fetchBlock(cid, HOSTS);
    if ('failed' in got) return got.failed.join('; ');
    storeBlock(cid, got.bytes);
    fetched++;
    return got.bytes;
  };

  let stop: StopRun | undefined;
  try {
    await pool(books, 6, async (book) => {
      const fail = (cid: string, why: string): void => void dirFailures.push({ id: book.entry.id, cid, why });
      const bytes = await loadBlock(parseDagPbCid(book.entry.cid));
      if (typeof bytes === 'string') return fail(book.entry.cid, bytes);
      try {
        book.entries = decodeDirectory(bytes);
      } catch (error) {
        return fail(book.entry.cid, `cannot decode: ${describe(error)}`);
      }
      const main = await locateMainHtml(book.entries, async (entry) => {
        let cid: CID;
        try {
          cid = parseDagPbCid(entry.cid);
        } catch {
          return undefined; // a raw leaf: a file, not a directory
        }
        const inner = await loadBlock(cid);
        if (typeof inner === 'string') {
          fail(entry.cid, inner);
          return undefined;
        }
        try {
          return decodeDirectory(inner);
        } catch {
          return undefined; // a file after all
        }
      });
      if (main !== undefined) book.main = main;
    });
  } catch (error) {
    if (!(error instanceof StopRun)) throw error;
    stop = error;
  }

  const network = { hosts: fetcher.stats(), blockBytes: fetcher.totalBytes() };
  if (stop !== undefined) {
    const summary = { collection: COLLECTION, stopped: stop.message, fromCache, fetched, network, seconds: (Date.now() - started) / 1000 };
    appendRunLog(RUN_LOG, { at: new Date().toISOString(), ...summary });
    console.error(JSON.stringify(summary, null, 2));
    console.error('Stopped early. Nothing was written. Fetched blocks are cached, so a later run picks up from here.');
    return 2;
  }

  // Step 2: the catalog.
  let catalog: CatalogFile;
  try {
    catalog = await ensureCatalog(offline);
  } catch (error) {
    if (!(error instanceof CatalogTooLarge)) throw error;
    console.error(error.message);
    return 3;
  }
  const { rows, total: catalogRows } = readCatalogRows(catalog.path, new Set(listing.map((e) => e.id)));
  for (const book of books) {
    const row = rows.get(book.entry.id);
    if (row !== undefined) book.row = row;
  }

  // Step 3: records.
  const records = books.map(buildRecord).sort((a, b) => byNumber(a.id, b.id));
  const outBytes = writeRecords(GUTENBERG_OUT, records);

  const tally = (values: string[]): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const value of values) out[value] = (out[value] ?? 0) + 1;
    return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]));
  };
  const withRow = books.filter((b) => b.row !== undefined);
  const leadYears = withRow.map((b) => leadAuthor(parseAuthors(b.row!.authors))?.years);
  const summary = {
    collection: COLLECTION,
    records: records.length,
    outBytes,
    seconds: (Date.now() - started) / 1000,
    directories: { fromCache, fetched, failed: dirFailures },
    network,
    catalog: { bytes: catalog.bytes, downloaded: catalog.downloaded, lastModified: catalog.lastModified, rows: catalogRows },
    gaps: {
      notInCatalog: books.filter((b) => b.row === undefined).map((b) => b.entry.id),
      titleFromListing: books.filter((b) => b.row === undefined || catalogTitle(b.row.title) === '').length,
      noMainHtml: books.filter((b) => b.main === undefined).map((b) => b.entry.id),
      mainInSubdirectory: books.filter((b) => b.main?.path.includes('/') === true).map((b) => `${b.entry.id}: ${b.main!.path}`),
      noSize: records.filter((r) => r.size === undefined).length,
      noCreators: records.filter((r) => r.creators.length === 0).length,
      noLanguage: records.filter((r) => r.language === undefined).length,
      noSubjects: records.filter((r) => r.subjects === undefined).length,
      noAuthorYears: records.filter((r) => r.extra?.['authorYears'] === undefined).length,
      noAuthorDied: records.filter((r) => r.extra?.['authorDied'] === undefined).length,
      noLocc: records.filter((r) => r.extra?.['locc'] === undefined).length,
      noReleased: records.filter((r) => r.extra?.['released'] === undefined).length,
    },
    seen: {
      languages: tally(records.map((r) => r.language ?? '(none)')),
      catalogLanguageFields: tally(withRow.map((b) => b.row!.language)),
      catalogTypes: tally(withRow.map((b) => b.row!.type)),
      mainFiles: tally(records.map((r) => r.address.path?.split('/').at(-1) ?? '(none)')),
      directoryEntries: tally(books.flatMap((b) => (b.entries ?? []).map((e) => e.name))),
      firstAuthorRole: tally(withRow.flatMap((b) => parseAuthors(b.row!.authors).slice(0, 1)).map((a) => a.role ?? '(none)')),
      datesFromLaterCreator: withRow.filter((b) => {
        const authors = parseAuthors(b.row!.authors);
        return authors[0]?.role !== undefined && leadAuthor(authors) !== undefined;
      }).length,
      everyCreatorHasRole: withRow.filter((b) => {
        const authors = parseAuthors(b.row!.authors);
        return authors.length > 0 && leadAuthor(authors) === undefined;
      }).length,
      severalCreators: records.filter((r) => r.creators.length > 1).length,
      yearsWithoutDeathYear: tally(leadYears.filter((y): y is string => y !== undefined && deathYear(y) === undefined)),
      uncertainDeathYears: leadYears.filter((y) => y !== undefined && /\?$/.test(y)).length,
    },
  };
  appendRunLog(RUN_LOG, { at: new Date().toISOString(), ...summary });
  console.log(JSON.stringify(summary, null, 2));
  if (summary.gaps.noMainHtml.length > 0) {
    console.error(`${summary.gaps.noMainHtml.length} books have no main HTML file in their record: ${summary.gaps.noMainHtml.join(', ')}`);
  }
  return 0;
}

if (isMain(import.meta.url)) {
  process.exitCode = await main();
}
