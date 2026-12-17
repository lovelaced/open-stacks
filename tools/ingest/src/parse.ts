// Pure text helpers for the ingest scripts. No I/O, so every one of them can be
// tested with made-up strings.

/** NFC, control characters and runs of whitespace turned into single spaces, trimmed. */
export function collapse(text: string): string {
  return text
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** Keeps the first occurrence of each string, in order. */
export function unique(items: string[]): string[] {
  return [...new Set(items)];
}

// ---------------------------------------------------------------------------
// Gutenberg listing
// ---------------------------------------------------------------------------

export interface ListingEntry {
  id: string;
  title: string;
  /** Empty when the listing has none. */
  author: string;
  cid: string;
}

/**
 * One line of added.txt: `<id> - <title> - <author> <cid>`.
 *
 * The id is the first token and the CID is the last one. What sits between is
 * split at its last " - ", because titles can hold " - " themselves. Two
 * variants turn up in the real file: an empty author (`<id> - <title> -  <cid>`)
 * and no author part at all (`<id> - <title> <cid>`).
 */
export function parseListingLine(line: string): ListingEntry {
  const text = line.trim();
  const first = text.search(/\s/);
  const last = Math.max(text.lastIndexOf(' '), text.lastIndexOf('\t'));
  if (first === -1 || last <= first) throw new Error(`listing line has too few parts: ${line}`);

  const id = text.slice(0, first);
  const cid = text.slice(last + 1);
  if (!/^[0-9]+$/.test(id)) throw new Error(`listing line does not start with a number: ${line}`);
  if (!/^[A-Za-z0-9]+$/.test(cid)) throw new Error(`listing line does not end with a CID: ${line}`);

  const middle = text.slice(first, last).trim();
  if (!middle.startsWith('-')) throw new Error(`listing line has no " - " after the id: ${line}`);
  const body = middle.slice(1).trim();

  let title = body;
  let author = '';
  if (body === '-' || body.endsWith(' -')) {
    title = body.slice(0, -1);
  } else {
    const cut = body.lastIndexOf(' - ');
    if (cut !== -1) {
      title = body.slice(0, cut);
      author = body.slice(cut + 3);
    }
  }
  title = collapse(title);
  if (title === '') throw new Error(`listing line has no title: ${line}`);
  return { id, title, author: collapse(author), cid };
}

// ---------------------------------------------------------------------------
// Gutenberg catalog
// ---------------------------------------------------------------------------

export interface Author {
  /** Catalog form without dates or role, for example "Vélez de Guevara, Luis". */
  name: string;
  /** Life dates as the catalog writes them, for example "1579-1644" or "1500?-1570?". */
  years?: string;
  /** Role note without its brackets, for example "Translator". */
  role?: string;
}

/** A trailing comma-separated part is taken as life dates when it looks like this. */
const DATES = /[0-9]{3,4}|[0-9]\??\s*(?:BCE|BC|B\.C\.|CE|AD|A\.D\.)|^(?:active|approximately|circa|ca\.|fl\.|b\.|d\.)(?:\s|$)|\bcent(?:ury|\.)/i;

/** One entry of the catalog's Authors column, for example "Cyr, Ellen M., 1860-1920 [Editor]". */
export function parseAuthor(entry: string): Author | undefined {
  let text = collapse(entry);
  let role: string | undefined;
  for (;;) {
    const note = /\s*\[([^\]]*)\]$/.exec(text);
    if (note === null) break;
    const found = note[1]!.trim();
    if (found !== '') role = found;
    text = text.slice(0, note.index).trim();
  }

  let years: string | undefined;
  const comma = text.lastIndexOf(',');
  if (comma !== -1) {
    const tail = text.slice(comma + 1).trim();
    if (tail === '') {
      text = text.slice(0, comma).trim();
    } else if (DATES.test(tail) && !/[()]/.test(tail)) {
      years = tail;
      text = text.slice(0, comma).trim();
    }
  }
  text = text.replace(/,+$/, '').trim();
  if (text === '') return undefined;

  const author: Author = { name: text };
  if (years !== undefined) author.years = years;
  if (role !== undefined) author.role = role;
  return author;
}

/** The catalog's Authors column: entries separated by semicolons. */
export function parseAuthors(field: string): Author[] {
  const out: Author[] = [];
  for (const entry of field.split(';')) {
    const author = parseAuthor(entry);
    if (author !== undefined) out.push(author);
  }
  return out;
}

/** Author names for a record: dates and roles gone, repeats dropped. */
export function creatorNames(authors: Author[]): string[] {
  return unique(authors.map((a) => a.name));
}

/**
 * The first entry the catalog does not mark with a role. Editors, compilers,
 * translators and the like are passed over, so the life dates in a record are
 * the author's. Nothing when every entry has a role note.
 */
export function leadAuthor(authors: Author[]): Author | undefined {
  return authors.find((author) => author.role === undefined);
}

/**
 * The death year out of life dates such as "1579-1644", "-1920", "1500?-1570?",
 * "approximately 1332-1406" or "d. 1638". Nothing for living or open-ended
 * dates ("1860-"), for periods ("active 16th century") and for years before
 * the common era, which a bare number cannot express.
 */
export function deathYear(years: string): string | undefined {
  const text = collapse(years);
  if (/\b(?:BCE|BC|B\.C\.E?\.?)(?:\s|$|-|\?)/i.test(text)) return undefined;
  const range = /-\s*(?:approximately\s+|circa\s+|ca\.\s*)?([0-9]{3,4})\??(?:\s*(?:CE|AD|A\.D\.))?$/i.exec(text);
  if (range !== null) return range[1]!;
  const died = /^d\.\s*([0-9]{3,4})\??$/i.exec(text);
  if (died !== null) return died[1]!;
  return undefined;
}

/**
 * A catalog title on one line. The catalog puts a subtitle on its own line;
 * the two are joined with ": " unless punctuation already separates them.
 */
export function catalogTitle(raw: string): string {
  const lines = raw
    .split(/[\r\n]+/)
    .map(collapse)
    .filter((line) => line !== '');
  let title = lines[0] ?? '';
  for (const line of lines.slice(1)) {
    const joined = /[.,:;!?\u2014-]$/.test(title) || /^[([]/.test(line);
    title += (joined ? ' ' : ': ') + line;
  }
  return title;
}

/** The catalog's Subjects column: headings separated by semicolons. */
export function splitSubjects(field: string): string[] {
  return unique(
    field
      .split(';')
      .map(collapse)
      .filter((s) => s !== ''),
  );
}

/**
 * A book's language from the catalog's Language column. `prefer` wins when it
 * is among the codes, so a Spanish reader with English notes ("en; es") counts
 * as Spanish in a Spanish collection. Otherwise it is the first code.
 */
export function catalogLanguage(field: string, prefer?: string): string | undefined {
  const codes = field
    .split(/[;,\s]+/)
    .filter((part) => part !== '')
    .map((part) => part.toLowerCase());
  if (prefer !== undefined && codes.includes(prefer)) return prefer;
  const first = codes[0];
  if (first === undefined) return undefined;
  return /^[a-z]{2,3}(?:-[a-z0-9]{1,8})*$/.test(first) ? first : undefined;
}

// ---------------------------------------------------------------------------
// Apollo listings
// ---------------------------------------------------------------------------

export interface AlbumRow {
  title: string;
  cid: string;
  bytes: number;
}

export interface FileRow {
  name: string;
  cid: string;
  size: number;
}

function wholeNumber(text: string, what: string): number {
  if (!/^[0-9]+$/.test(text)) throw new Error(`${what} is not a whole number: ${text}`);
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new Error(`${what} is too large: ${text}`);
  return value;
}

/** Base64 to text, refusing input that is not clean base64 of valid UTF-8. */
export function decodeBase64Text(encoded: string): string {
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) {
    throw new Error(`not valid base64: ${encoded}`);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/** One line of albums.tsv: base64 title, album directory CID, total bytes. */
export function parseAlbumRow(line: string): AlbumRow {
  const parts = line.split('\t');
  if (parts.length !== 3) throw new Error(`album line needs 3 tab-separated fields: ${line}`);
  const title = collapse(decodeBase64Text(parts[0]!));
  if (title === '') throw new Error(`album line has an empty title: ${line}`);
  return { title, cid: parts[1]!.trim(), bytes: wholeNumber(parts[2]!.trim(), 'album size') };
}

/** One line of an album listing: file name, CID, size. */
export function parseFileRow(line: string): FileRow {
  const parts = line.split('\t');
  if (parts.length !== 3) throw new Error(`file line needs 3 tab-separated fields: ${line}`);
  const name = parts[0]!;
  if (name === '') throw new Error(`file line has an empty name: ${line}`);
  return { name, cid: parts[1]!.trim(), size: wholeNumber(parts[2]!.trim(), 'file size') };
}

export type FileRole = { role: 'image'; stem: string } | { role: 'sidecar'; stem: string } | { role: 'other' };

/** `<stem>.jpg` is a photo, `<stem>.jpg.xml` is its sidecar, anything else is neither. */
export function fileRole(name: string): FileRole {
  if (name.endsWith('.jpg.xml') && name.length > 8) return { role: 'sidecar', stem: name.slice(0, -8) };
  if (name.endsWith('.jpg') && name.length > 4) return { role: 'image', stem: name.slice(0, -4) };
  return { role: 'other' };
}

/** Flickr names originals `<photo id>_<secret>_o`, so the id can be read off the stem. */
export function flickrIdFromStem(stem: string): string | undefined {
  return /^([0-9]+)_[0-9a-f]+_o$/.exec(stem)?.[1];
}

// ---------------------------------------------------------------------------
// Apollo sidecars
// ---------------------------------------------------------------------------

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

const HTML_ENTITIES: Record<string, string> = {
  ...XML_ENTITIES,
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  deg: '°',
  copy: '©',
  reg: '®',
  times: '×',
  frac12: '½',
};

function decodeEntities(text: string, named: Record<string, string>): string {
  return text.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*);/g, (whole: string, body: string) => {
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = hex ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      const valid = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
      return valid ? String.fromCodePoint(code) : whole;
    }
    return Object.hasOwn(named, body) ? named[body]! : whole;
  });
}

/** The five XML entities and numeric references, decoded once. */
export function decodeXmlText(text: string): string {
  return decodeEntities(text, XML_ENTITIES);
}

/**
 * An HTML fragment as plain text: tags dropped, entities decoded, whitespace
 * collapsed. Line-breaking tags leave a space behind; inline ones (links, bold)
 * leave nothing, so "<a>site</a>." does not become "site .".
 */
export function htmlToText(html: string): string {
  const noTags = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/?(?:br|p|div|li|ul|ol|blockquote|h[1-6]|table|tr|td|th|hr|img)\b[^>]*>/gi, ' ')
    .replace(/<\/?[A-Za-z][^>]*>/g, '');
  return collapse(decodeEntities(noTags, HTML_ENTITIES));
}

/**
 * Cuts text to `max` characters or fewer, ending on a word and an ellipsis.
 * Counts UTF-16 units, so the result also has `max` code points or fewer, and
 * never splits a surrogate pair.
 */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  let kept = '';
  for (const point of text) {
    if (kept.length + point.length > max - 1) break;
    kept += point;
  }
  const space = kept.lastIndexOf(' ');
  if (space >= (max * 2) / 3) kept = kept.slice(0, space);
  return kept.replace(/[\s,;:.\-–—]+$/u, '') + '…';
}

function comparable(text: string): string {
  return collapse(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * A photo description for display: plain text, whitespace collapsed, `max`
 * characters at most. Nothing when it is empty or only repeats (part of) the title.
 */
export function cleanDescription(html: string, title: string, max = 300): string | undefined {
  const text = htmlToText(html);
  const said = comparable(text);
  if (said === '' || comparable(title).includes(said)) return undefined;
  return truncate(text, max);
}

/** The year of a Flickr "taken" date, kept only inside the Apollo era. */
export function yearTaken(taken: string | undefined): number | undefined {
  const match = /^([0-9]{4})-[0-9]{2}-[0-9]{2}/.exec(taken ?? '');
  if (match === null) return undefined;
  const year = Number(match[1]);
  return year >= 1961 && year <= 1975 ? year : undefined;
}
