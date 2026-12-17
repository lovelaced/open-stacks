// Text normalization shared by the builder and the reader. If this changes,
// every index has to be rebuilt, so ENCODER_ID in types.ts must change with it.

const MARKS = /\p{M}+/gu;
const SEPARATORS = /[^\p{L}\p{N}]+/u;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** Longest term kept, in characters. Longer words are cut, which still matches as a prefix. */
export const MAX_TERM_CHARS = 32;

/**
 * Lowercase and strip accents, so "Vélez" and "velez" match.
 *
 * Signs are spelled out before lowercasing ("№" becomes "no", not "No"), or a
 * typed query could never match them. Greek has two small sigmas and which one
 * lowercasing picks depends on what follows, so both become the same letter.
 */
export function fold(text: string): string {
  return text.normalize('NFKD').replace(MARKS, '').toLowerCase().replace(/ς/g, 'σ');
}

function clip(word: string): string {
  const chars = Array.from(word);
  return chars.length > MAX_TERM_CHARS ? chars.slice(0, MAX_TERM_CHARS).join('') : word;
}

/**
 * Split text into search terms. Words in scripts written without spaces
 * (Chinese, Japanese) become overlapping pairs of characters, the usual way to
 * make them searchable without a dictionary.
 */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const word of fold(text).split(SEPARATORS)) {
    if (word === '') continue;
    let run = '';
    let cjk: string[] = [];
    const flushRun = (): void => {
      if (run !== '') out.push(clip(run));
      run = '';
    };
    const flushCjk = (): void => {
      if (cjk.length === 1) out.push(cjk[0]!);
      for (let i = 0; i + 1 < cjk.length; i++) out.push(cjk[i]! + cjk[i + 1]!);
      cjk = [];
    };
    for (const ch of word) {
      if (CJK.test(ch)) {
        flushRun();
        cjk.push(ch);
      } else {
        flushCjk();
        run += ch;
      }
    }
    flushRun();
    flushCjk();
  }
  return out;
}

/** Terms are ordered by UTF-16 code units everywhere: builder sort and reader search agree. */
export function compareTerms(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Filters are stored as terms that no text can produce: a control character,
 * the filter's letter, a colon, then the value.
 */
export const FILTER_PREFIX = '\u0001';
export type FilterName = 'collection' | 'kind' | 'language';
const FILTER_LETTER: Record<FilterName, string> = { collection: 'c', kind: 'k', language: 'l' };

export function filterTerm(name: FilterName, value: string): string {
  return `${FILTER_PREFIX}${FILTER_LETTER[name]}:${value.toLowerCase()}`;
}

export function isFilterTerm(term: string): boolean {
  return term.startsWith(FILTER_PREFIX);
}
