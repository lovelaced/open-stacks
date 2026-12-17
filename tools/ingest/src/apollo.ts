// Collection 2: Project Apollo Archive.
//
//   node tools/ingest/src/apollo.ts [--offline] [--rps 8] [--limit 12]
//
// Reads the album listings under data/sources/apollo, fetches the small XML
// sidecar of every photo, and writes data/apollo.ndjson. Sidecars are cached as
// tools/ingest/.cache/apollo/<cid>.xml, so the run can be stopped and started
// again and only asks the network for what is still missing.
//
// --limit N fetches N sidecars spread over the albums and writes nothing: a
// trial run for looking at real sidecars.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { CID } from 'multiformats/cid';
import { blockMatches, decodeSingleBlockFile, encodeSingleBlockFile, parseDagPbCid } from './blocks.ts';
import type { SourceRecord } from './format.ts';
import { BlockFetcher, StopRun, describe, pool } from './net.ts';
import { cleanDescription, fileRole, flickrIdFromStem, htmlToText, parseAlbumRow, parseFileRow, unique, yearTaken } from './parse.ts';
import { APOLLO_OUT, CACHE_DIR, RUN_LOG, SOURCES_DIR, USER_AGENT, isMain, parseArgs } from './paths.ts';
import { permilleRanks } from './rank.ts';
import { appendRunLog, byString, writeRecords } from './records.ts';
import type { Sidecar } from './sidecar.ts';
import { parseSidecar } from './sidecar.ts';

const COLLECTION = 'apollo';
const ALBUMS = resolve(SOURCES_DIR, 'apollo/albums.tsv');
const ALBUM_DIR = resolve(SOURCES_DIR, 'apollo/albums');
const XML_CACHE = resolve(CACHE_DIR, 'apollo');
/** Requests alternate between the two; each also stands in when the other fails. */
const HOSTS = ['https://trustless.filebase.io', 'https://gateway-v1.pinata.cloud'];

/** Albums left out of the collection, with the reason that goes into the run log. */
const DROPPED_ALBUMS: Record<string, string> = {
  Announcements: "the curator's gallery notices, not NASA photos; one of them is marked all rights reserved",
};

export interface Photo {
  stem: string;
  album: string;
  imageCid: string;
  size: number;
  /** CID of `<stem>.jpg.xml`, when the album lists one. */
  sidecarCid?: string;
}

/**
 * Builds the record for one photo. Without a usable sidecar the file stem is the title.
 * `rank` is the photo's standing by Flickr views inside the collection, from `permilleRanks`.
 */
export function buildRecord(photo: Photo, sidecar: Sidecar | undefined, rank?: number): SourceRecord {
  const title = sidecar !== undefined && sidecar.title !== '' ? sidecar.title : photo.stem;
  const record: SourceRecord = {
    collection: COLLECTION,
    id: photo.stem,
    title,
    creators: ['NASA'],
    kind: 'image',
    mediaType: 'image/jpeg',
    size: photo.size,
    address: { cid: photo.imageCid },
    subjects: unique([...(sidecar?.tags ?? []), photo.album]),
  };
  const year = yearTaken(sidecar?.taken);
  if (year !== undefined) record.year = year;

  const extra: Record<string, string> = { album: photo.album };
  const flickrId = sidecar?.id ?? flickrIdFromStem(photo.stem);
  if (flickrId !== undefined) extra['flickrId'] = flickrId;
  if (photo.sidecarCid !== undefined) extra['sidecar'] = photo.sidecarCid;
  const description = sidecar === undefined ? undefined : cleanDescription(sidecar.descriptionHtml, title);
  if (description !== undefined) extra['description'] = description;
  if (sidecar?.views !== undefined) extra['views'] = String(sidecar.views);
  record.extra = extra;
  if (rank !== undefined) record.rank = rank;
  return record;
}

function lines(path: string): string[] {
  return readFileSync(path, 'utf8').split('\n').filter((line) => line !== '');
}

/** Every photo of every album, plus a count of listed files that are neither photo nor sidecar. */
function readListings(): { photos: Photo[]; albums: number; otherFiles: Record<string, number>; orphanSidecars: string[] } {
  const photos: Photo[] = [];
  const otherFiles: Record<string, number> = {};
  const orphanSidecars: string[] = [];
  const seen = new Set<string>();
  const albums = lines(ALBUMS).map(parseAlbumRow);

  for (const album of albums) {
    parseDagPbCid(album.cid);
    const images = new Map<string, Photo>();
    const sidecars = new Map<string, string>();
    for (const row of lines(resolve(ALBUM_DIR, `${album.cid}.tsv`)).map(parseFileRow)) {
      parseDagPbCid(row.cid);
      const role = fileRole(row.name);
      if (role.role === 'image') {
        if (seen.has(role.stem)) throw new Error(`photo ${role.stem} is listed twice`);
        seen.add(role.stem);
        images.set(role.stem, { stem: role.stem, album: album.title, imageCid: row.cid, size: row.size });
      } else if (role.role === 'sidecar') {
        sidecars.set(role.stem, row.cid);
      } else {
        otherFiles[row.name] = (otherFiles[row.name] ?? 0) + 1;
      }
    }
    for (const [stem, cid] of sidecars) {
      const photo = images.get(stem);
      if (photo === undefined) orphanSidecars.push(`${stem}.jpg.xml`);
      else photo.sidecarCid = cid;
    }
    photos.push(...images.values());
  }
  return { photos, albums: albums.length, otherFiles, orphanSidecars };
}

function xmlPath(cid: string): string {
  return resolve(XML_CACHE, `${cid}.xml`);
}

/**
 * The cached XML of a sidecar, checked against its CID: either by wrapping it
 * the way the original block was made, or against the raw block kept beside it
 * for the rare file that was wrapped some other way.
 */
function cachedXml(cid: CID): Uint8Array | undefined {
  const path = xmlPath(cid.toString());
  if (!existsSync(path)) return undefined;
  const xml = readFileSync(path);
  if (blockMatches(cid, encodeSingleBlockFile(xml))) return xml;
  const blockPath = resolve(XML_CACHE, `${cid.toString()}.bin`);
  if (!existsSync(blockPath)) return undefined;
  const block = readFileSync(blockPath);
  return blockMatches(cid, block) && Buffer.compare(decodeSingleBlockFile(block), xml) === 0 ? xml : undefined;
}

function storeXml(cid: CID, block: Uint8Array, xml: Uint8Array): void {
  const write = (path: string, bytes: Uint8Array): void => {
    writeFileSync(`${path}.part`, bytes);
    renameSync(`${path}.part`, path);
  };
  if (!blockMatches(cid, encodeSingleBlockFile(xml))) write(resolve(XML_CACHE, `${cid.toString()}.bin`), block);
  write(xmlPath(cid.toString()), xml);
}

function tally(values: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const value of values) out[value] = (out[value] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1] || byString(a[0], b[0])));
}

function viewStats(values: number[]): Record<string, number> {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return { present: 0 };
  return { present: sorted.length, min: sorted[0]!, median: sorted[Math.floor(sorted.length / 2)]!, max: sorted.at(-1)! };
}

function top(counts: Record<string, number>, n: number): Record<string, number> {
  return Object.fromEntries(Object.entries(counts).slice(0, n));
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2), { offline: 'flag', rps: 'number', limit: 'number' });
  const offline = args['offline'] === true;
  const limit = typeof args['limit'] === 'number' ? Math.floor(args['limit']) : undefined;
  const started = Date.now();
  mkdirSync(XML_CACHE, { recursive: true });

  const { photos: listed, albums, otherFiles, orphanSidecars } = readListings();
  const photos = listed.filter((photo) => !Object.hasOwn(DROPPED_ALBUMS, photo.album));
  const dropped = Object.entries(DROPPED_ALBUMS).map(([album, why]) => ({
    album,
    why,
    ids: listed.filter((photo) => photo.album === album).map((photo) => photo.stem).sort(byString),
  }));

  // Step 1: sidecars, from the cache where possible.
  const xmlByCid = new Map<string, Uint8Array>();
  let missing: Photo[] = [];
  for (const photo of photos) {
    if (photo.sidecarCid === undefined) continue;
    const cached = cachedXml(parseDagPbCid(photo.sidecarCid));
    if (cached !== undefined) xmlByCid.set(photo.sidecarCid, cached);
    else missing.push(photo);
  }
  const fromCache = xmlByCid.size;
  if (limit !== undefined && missing.length > limit) {
    const step = missing.length / limit;
    missing = Array.from({ length: limit }, (_, i) => missing[Math.floor(i * step)]!);
  }

  const fetcher = new BlockFetcher({
    userAgent: USER_AGENT,
    rps: typeof args['rps'] === 'number' ? Math.min(args['rps'], 8) : 8,
    timeoutMs: 30_000,
    maxBodyBytes: 256_000,
    refusalLimit: 8,
    failureLimit: 40,
    budgetBytes: 40_000_000,
  });
  const failures: { stem: string; cid: string; why: string }[] = [];
  let fetched = 0;
  let stop: StopRun | undefined;
  if (!offline && missing.length > 0) {
    console.error(`${fromCache} sidecars cached, ${missing.length} to fetch`);
    try {
      await pool(missing, 24, async (photo, index) => {
        const cid = parseDagPbCid(photo.sidecarCid!);
        const got = await fetcher.fetchBlock(cid, HOSTS, index % HOSTS.length);
        if ('failed' in got) {
          failures.push({ stem: photo.stem, cid: photo.sidecarCid!, why: got.failed.join('; ') });
          return;
        }
        let xml: Uint8Array;
        try {
          xml = decodeSingleBlockFile(got.bytes);
        } catch (error) {
          failures.push({ stem: photo.stem, cid: photo.sidecarCid!, why: `cannot decode: ${describe(error)}` });
          return;
        }
        storeXml(cid, got.bytes, xml);
        xmlByCid.set(photo.sidecarCid!, xml);
        fetched++;
        if (fetched % 500 === 0) {
          const seconds = (Date.now() - started) / 1000;
          console.error(`${fetched}/${missing.length} fetched, ${seconds.toFixed(0)} s, ${(fetcher.totalBytes() / 1e6).toFixed(1)} MB, ${failures.length} failed`);
        }
      });
    } catch (error) {
      if (!(error instanceof StopRun)) throw error;
      stop = error;
    }
  }

  const network = { hosts: fetcher.stats(), bytes: fetcher.totalBytes() };
  const fetchSummary = { fromCache, fetched, failed: failures.length, seconds: (Date.now() - started) / 1000, network };
  if (stop !== undefined) {
    appendRunLog(RUN_LOG, { at: new Date().toISOString(), collection: COLLECTION, stopped: stop.message, ...fetchSummary });
    console.error(JSON.stringify({ stopped: stop.message, ...fetchSummary }, null, 2));
    console.error('Stopped early. Nothing was written. Fetched sidecars are cached, so a later run picks up from here.');
    return 2;
  }

  // Step 2: parse, and note what the sidecars hold.
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const sidecars = new Map<string, Sidecar>();
  const unusable: string[] = [];
  for (const photo of photos) {
    const xml = photo.sidecarCid === undefined ? undefined : xmlByCid.get(photo.sidecarCid);
    if (xml === undefined) continue;
    let parsed: Sidecar | undefined;
    try {
      parsed = parseSidecar(decoder.decode(xml));
    } catch {
      parsed = undefined; // not UTF-8
    }
    if (parsed === undefined) unusable.push(photo.stem);
    else sidecars.set(photo.stem, parsed);
  }

  // Step 3: records. Rank is each photo's standing by views among the photos that have a count.
  const counted = photos.filter((photo) => sidecars.get(photo.stem)?.views !== undefined);
  const ranks = permilleRanks(counted.map((photo) => sidecars.get(photo.stem)!.views!));
  const rankOf = new Map(counted.map((photo, i) => [photo.stem, ranks[i]!]));
  const records = photos
    .map((photo) => buildRecord(photo, sidecars.get(photo.stem), rankOf.get(photo.stem)))
    .sort((a, b) => byString(a.id, b.id));

  const all = [...sidecars.values()];
  const descriptions = all.map((s) => htmlToText(s.descriptionHtml));
  const tagCounts = tally(all.flatMap((s) => s.tags));
  const summary = {
    collection: COLLECTION,
    records: records.length,
    albums,
    dropped,
    rank: {
      ...viewStats(ranks),
      distinct: new Set(ranks).size,
      at0: ranks.filter((r) => r === 0).length,
      at1000: ranks.filter((r) => r === 1000).length,
      distinctViewCounts: new Set(counted.map((photo) => sidecars.get(photo.stem)!.views!)).size,
    },
    ...fetchSummary,
    gaps: {
      noSidecarListed: photos.filter((p) => p.sidecarCid === undefined).length,
      sidecarNotFetched: photos.filter((p) => p.sidecarCid !== undefined && !xmlByCid.has(p.sidecarCid)).length,
      sidecarUnusable: unusable,
      titleIsStem: records.filter((r) => r.title === r.id).length,
      emptySidecarTitle: all.filter((s) => s.title === '').length,
      noYear: records.filter((r) => r.year === undefined).length,
      noDescription: records.filter((r) => r.extra?.['description'] === undefined).length,
      noTags: all.filter((s) => s.tags.length === 0).length,
      failures: failures.slice(0, 20),
    },
    listings: { otherFiles, orphanSidecars: orphanSidecars.length },
    sidecarFields: {
      parsed: all.length,
      photoFields: tally(all.flatMap((s) => s.fields)),
      titlesLikeFrameNumbers: all.filter((s) => /^AS[0-9]{2}-[0-9]+-[0-9]+/.test(s.title)).length,
      distinctTitles: new Set(all.map((s) => s.title)).size,
      descriptions: {
        empty: descriptions.filter((d) => d === '').length,
        distinct: new Set(descriptions).size,
        longerThan300: descriptions.filter((d) => d.length > 300).length,
        withMarkup: all.filter((s) => /<[A-Za-z]/.test(s.descriptionHtml)).length,
        longest: descriptions.reduce((n, d) => Math.max(n, d.length), 0),
      },
      takenYears: tally(all.map((s) => s.taken?.slice(0, 4) ?? '(none)')),
      takenUnknown: tally(all.map((s) => String(s.takenUnknown))),
      postedYears: tally(all.map((s) => (s.posted === undefined ? '(none)' : String(new Date(Number(s.posted) * 1000).getUTCFullYear())))),
      licenses: tally(all.map((s) => s.license ?? '(none)')),
      tagsPerPhoto: tally(all.map((s) => String(s.tags.length))),
      distinctTags: Object.keys(tagCounts).length,
      topTags: top(tagCounts, 12),
      machineTags: all.reduce((n, s) => n + s.machineTags, 0),
      pageUrls: all.filter((s) => s.pageUrl !== undefined).length,
      views: viewStats(all.flatMap((s) => (s.views === undefined ? [] : [s.views]))),
      idMatchesFileName: photos.filter((p) => sidecars.get(p.stem)?.id === flickrIdFromStem(p.stem)).length,
    },
  };

  if (limit !== undefined) {
    console.log(JSON.stringify(summary, null, 2));
    console.error('Trial run with --limit: nothing was written.');
    return 0;
  }
  for (const { album, why, ids } of dropped) {
    console.error(`Left out ${ids.length} records of the album "${album}" (${why}): ${ids.join(', ')}`);
  }
  const outBytes = writeRecords(APOLLO_OUT, records);
  appendRunLog(RUN_LOG, { at: new Date().toISOString(), outBytes, ...summary });
  console.log(JSON.stringify({ outBytes, ...summary }, null, 2));
  return 0;
}

if (isMain(import.meta.url)) {
  process.exitCode = await main();
}
