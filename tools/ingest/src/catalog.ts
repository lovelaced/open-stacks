// Project Gutenberg's machine-readable catalog: one download, kept in the cache.
// This is the only gutenberg.org URL the ingest ever asks for.

import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'csv-parse/sync';
import { CACHE_DIR, USER_AGENT } from './paths.ts';

export const CATALOG_URL = 'https://www.gutenberg.org/cache/epub/feeds/pg_catalog.csv';
export const CATALOG_PATH = resolve(CACHE_DIR, 'pg_catalog.csv');
const CATALOG_META = resolve(CACHE_DIR, 'pg_catalog.meta.json');

/** The connection is metered. A catalog larger than this is reported, not downloaded. */
export const CATALOG_MAX_BYTES = 40_000_000;

export class CatalogTooLarge extends Error {
  override name = 'CatalogTooLarge';
}

export interface CatalogFile {
  path: string;
  bytes: number;
  /** Bytes fetched by this call: zero when the cached copy was used. */
  downloaded: number;
  lastModified?: string;
}

export interface CatalogRow {
  id: string;
  type: string;
  issued: string;
  title: string;
  language: string;
  authors: string;
  subjects: string;
  locc: string;
}

function headers(): Record<string, string> {
  // identity: the size the server reports is then the size that crosses the wire.
  return { 'user-agent': USER_AGENT, 'accept-encoding': 'identity' };
}

/** Returns the cached catalog, downloading it first when it is not there yet. */
export async function ensureCatalog(offline: boolean): Promise<CatalogFile> {
  if (existsSync(CATALOG_PATH)) {
    const file: CatalogFile = { path: CATALOG_PATH, bytes: statSync(CATALOG_PATH).size, downloaded: 0 };
    if (existsSync(CATALOG_META)) {
      const meta = JSON.parse(readFileSync(CATALOG_META, 'utf8')) as { lastModified?: string };
      if (meta.lastModified !== undefined) file.lastModified = meta.lastModified;
    }
    return file;
  }
  if (offline) throw new Error(`no cached catalog at ${CATALOG_PATH} and --offline was given`);

  const head = await fetch(CATALOG_URL, {
    method: 'HEAD',
    headers: headers(),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (head.status !== 200) throw new Error(`HEAD ${CATALOG_URL} answered ${head.status}`);
  const declared = Number(head.headers.get('content-length') ?? Number.NaN);
  if (!Number.isFinite(declared)) throw new Error('the catalog HEAD gave no content-length, so its size is unknown');
  if (declared > CATALOG_MAX_BYTES) {
    throw new CatalogTooLarge(`the catalog is ${declared} bytes, over the ${CATALOG_MAX_BYTES} byte limit. Not downloaded.`);
  }

  mkdirSync(CACHE_DIR, { recursive: true });
  const part = `${CATALOG_PATH}.part`;
  const res = await fetch(CATALOG_URL, { headers: headers(), redirect: 'error', signal: AbortSignal.timeout(900_000) });
  if (res.status !== 200 || res.body === null) throw new Error(`GET ${CATALOG_URL} answered ${res.status}`);

  const hash = createHash('sha256');
  const file = createWriteStream(part);
  let bytes = 0;
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > CATALOG_MAX_BYTES) {
        await reader.cancel();
        throw new CatalogTooLarge(`the catalog body went past ${CATALOG_MAX_BYTES} bytes. Stopped.`);
      }
      hash.update(value);
      if (!file.write(value)) await new Promise<void>((drained) => file.once('drain', drained));
    }
    await new Promise<void>((closed, failed) => {
      file.once('error', failed);
      file.end(closed);
    });
    if (bytes !== declared) throw new Error(`the catalog came to ${bytes} bytes but ${declared} were announced`);
  } catch (error) {
    file.destroy();
    rmSync(part, { force: true });
    throw error;
  }
  renameSync(part, CATALOG_PATH);

  const lastModified = res.headers.get('last-modified') ?? undefined;
  writeFileSync(
    CATALOG_META,
    JSON.stringify({ url: CATALOG_URL, bytes, sha256: hash.digest('hex'), lastModified, fetchedAt: new Date().toISOString() }, null, 2) + '\n',
  );
  const out: CatalogFile = { path: CATALOG_PATH, bytes, downloaded: bytes };
  if (lastModified !== undefined) out.lastModified = lastModified;
  return out;
}

const COLUMNS = ['Text#', 'Type', 'Issued', 'Title', 'Language', 'Authors', 'Subjects', 'LoCC'] as const;

/** The catalog rows for the wanted ids, keyed by id. Other rows are dropped while parsing. */
export function readCatalogRows(path: string, wanted: Set<string>): { rows: Map<string, CatalogRow>; total: number } {
  let total = 0;
  let checked = false;
  const kept = parse(readFileSync(path), {
    bom: true,
    columns: true,
    skip_empty_lines: true,
    on_record: (record: Record<string, string>) => {
      if (!checked) {
        const missing = COLUMNS.filter((name) => !(name in record));
        if (missing.length > 0) throw new Error(`the catalog has no column named ${missing.join(', ')}`);
        checked = true;
      }
      total++;
      return wanted.has(record['Text#']!.trim()) ? record : null;
    },
  }) as Record<string, string>[];

  const rows = new Map<string, CatalogRow>();
  for (const record of kept) {
    const id = record['Text#']!.trim();
    if (rows.has(id)) throw new Error(`the catalog lists book ${id} twice`);
    rows.set(id, {
      id,
      type: record['Type']!,
      issued: record['Issued']!,
      title: record['Title']!,
      language: record['Language']!,
      authors: record['Authors']!,
      subjects: record['Subjects']!,
      locc: record['LoCC']!,
    });
  }
  return { rows, total };
}
