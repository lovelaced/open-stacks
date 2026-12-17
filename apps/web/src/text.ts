// Turning catalog data into words a person reads.

import { LIVE_GONE, LIVE_OK, LIVE_UNREACHABLE, fold } from '@open-stacks/format';
import type { IndexRecord, LiveStatus } from '@open-stacks/format';

const count = new Intl.NumberFormat('en-US');

export function formatCount(n: number): string {
  return count.format(n);
}

export function formatBytes(bytes: number): string {
  if (bytes < 0) return '';
  if (bytes < 1000) return `${bytes} bytes`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

const KIND_NAMES: Record<string, string> = {
  book: 'Book',
  image: 'Photo',
  article: 'Article',
  audio: 'Audio',
  video: 'Video',
  data: 'Data',
  other: 'File',
};

export function kindName(kind: string): string {
  return KIND_NAMES[kind] ?? 'File';
}

let languages: Intl.DisplayNames | null = null;
export function languageName(code: string): string {
  if (code === '') return '';
  try {
    languages ??= new Intl.DisplayNames(['en'], { type: 'language' });
    return languages.of(code) ?? code;
  } catch {
    return code;
  }
}

/** "Cervantes Saavedra, Miguel de" reads better as "Miguel de Cervantes Saavedra". */
export function personName(name: string): string {
  const parts = name.split(',');
  if (parts.length !== 2) return name;
  const [last, first] = parts.map((p) => p.trim());
  return first && last ? `${first} ${last}` : name;
}

export function byline(record: IndexRecord): string {
  return record.creators.map(personName).join(', ');
}

export function extra(record: IndexRecord, key: string): string {
  return record.extra.find(([k]) => k === key)?.[1] ?? '';
}

/** "3 hours ago", for a time in the past. */
export function ago(iso: string, now: number = Date.now()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return '';
  const minutes = Math.max(0, Math.round((now - then) / 60_000));
  if (minutes < 2) return 'just now';
  if (minutes < 90) return `${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${hours} hours ago`;
  const days = Math.round(hours / 24);
  if (days < 60) return `${days} days ago`;
  return `${Math.round(days / 30)} months ago`;
}

/**
 * When a stored result for one file dates from. A check does not always reach
 * every file: one it skipped keeps its earlier result, and the index records
 * how many days older that is. The words follow the file's own date, not the
 * date of the latest check.
 */
export function checkedWords(found: { status: LiveStatus; lastSeenDays: number | null; asOf: string | null }, now: number = Date.now()): string {
  const { status, lastSeenDays: days, asOf } = found;
  const known = status === LIVE_OK || status === LIVE_UNREACHABLE || status === LIVE_GONE;
  if (!known || asOf === null || Number.isNaN(Date.parse(asOf))) return '';
  if (days === null || days <= 0) return `Checked ${ago(asOf, now)}.`;
  const earlier = new Date(Date.parse(asOf) - days * 86_400_000).toISOString();
  return status === LIVE_GONE ? `Last seen ${ago(earlier, now)}.` : `Checked ${ago(earlier, now)}.`;
}

export function shortCid(cid: string): string {
  return cid.length <= 22 ? cid : `${cid.slice(0, 12)}…${cid.slice(-6)}`;
}

export interface StatusWords {
  /** For a result row. */
  short: string;
  /** For the entry's own page. */
  long: string;
  tone: 'ok' | 'slow' | 'gone' | 'unknown';
}

export function statusWords(status: LiveStatus): StatusWords {
  if (status === LIVE_OK) return { short: 'Available', long: 'Available now', tone: 'ok' };
  if (status === LIVE_UNREACHABLE) return { short: 'Hard to reach', long: 'Shared, but hard to reach from a browser', tone: 'slow' };
  if (status === LIVE_GONE) return { short: 'Not shared now', long: 'Nobody is sharing this right now', tone: 'gone' };
  return { short: 'Not checked', long: 'Not checked yet', tone: 'unknown' };
}

const EXTENSIONS: Record<string, string> = {
  'text/html': 'html',
  'text/plain': 'txt',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'application/pdf': 'pdf',
  'application/epub+zip': 'epub',
};

/** A file name to save an entry under. */
export function fileName(record: IndexRecord): string {
  const fromPath = /\.([a-z0-9]{1,5})$/i.exec(record.path)?.[1];
  const extension = EXTENSIONS[record.mediaType] ?? fromPath ?? 'bin';
  const base = record.title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return `${base || record.id}.${extension}`;
}

export interface Piece {
  text: string;
  marked: boolean;
}

/**
 * Split text into pieces, marking the words the search matched: a word that is
 * one of `words`, or that starts with `prefix`. Compared the way the index
 * compares them, so accents and capitals do not matter.
 */
export function markMatches(text: string, words: string[], prefix: string | null): Piece[] {
  if (words.length === 0 && !prefix) return [{ text, marked: false }];
  const wanted = new Set(words);
  const out: Piece[] = [];
  for (const part of text.split(/([\p{L}\p{N}]+)/u)) {
    if (part === '') continue;
    const folded = fold(part);
    const marked = /^[\p{L}\p{N}]+$/u.test(part) && (wanted.has(folded) || (!!prefix && folded.startsWith(prefix)));
    const last = out[out.length - 1];
    if (last && last.marked === marked && !marked) last.text += part;
    else out.push({ text: part, marked });
  }
  return out;
}
