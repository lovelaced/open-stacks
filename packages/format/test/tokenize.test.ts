import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { FILTER_PREFIX, MAX_TERM_CHARS, compareTerms, filterTerm, fold, isFilterTerm, tokenize } from '../src/index.ts';
import { sign, text } from './helpers.ts';

// Letters, digits, marks and punctuation of the kind catalog titles are made of.
const ORDINARY = [...'abcxyzABCXYZ0123456789 -_.,:;\'"()/', ...'áÉñÜçøßÅİ', ...'Σςάω', ...'Жйё', ...'東京ひガ한', '́', '\u{10330}'];
const ordinaryText = fc.string({ unit: fc.constantFrom(...ORDINARY), maxLength: 30 });

describe('fold', () => {
  it('lowercases and strips accents', () => {
    expect(fold('Vélez')).toBe('velez');
    expect(fold('ÀÉÎÕÜ ñ Ç')).toBe('aeiou n c');
    expect(fold('Ångström')).toBe('angstrom');
    expect(fold('İstanbul')).toBe('istanbul');
  });

  it('reads an accent typed as a separate mark like the accented letter', () => {
    expect(fold('Vélez')).toBe(fold('Vélez'));
  });

  it('spells out ligatures, full-width letters and Roman numeral signs', () => {
    expect(fold('ﬁn')).toBe('fin');
    expect(fold('ＡＢＣ１２３')).toBe('abc123');
    expect(fold('Ⅷ')).toBe('viii');
  });

  it('leaves alone what has no accent to lose', () => {
    expect(fold('straße 1969')).toBe('straße 1969');
    expect(fold('東京都')).toBe('東京都');
  });

  it('changes nothing when applied a second time', () => {
    fc.assert(
      fc.property(ordinaryText, (s) => {
        expect(fold(fold(s))).toBe(fold(s));
      }),
      { numRuns: 200 },
    );
  });

  // Suspected bug in src/tokenize.ts, fold(): it lowercases first and decomposes
  // second, so a sign that decomposes into capital letters keeps them. About 650
  // code points do this, among them № (No), ™ (TM), ℃ (°C) and the bold and
  // italic maths letters. The term stored for "№" is "No", which a visitor
  // typing "no" never produces. Lowercasing after normalizing would fix it, and
  // would change stored terms, so ENCODER_ID has to change with it.
  it('lowercases the letters a sign is spelled out into', () => {
    expect(fold('Sonata № 5')).toBe('sonata no 5');
    expect(fold('𝐀𝐩𝐨𝐥𝐥𝐨')).toBe('apollo');
    expect(tokenize('25 ℃')).toEqual(['25', 'c']);
  });
});

describe('tokenize', () => {
  it('splits on spaces and punctuation and keeps letters and digits', () => {
    expect(tokenize("Apollo 11: the Moon's far-side (1969)")).toEqual(['apollo', '11', 'the', 'moon', 's', 'far', 'side', '1969']);
    expect(tokenize('x²+y_z = 3.14')).toEqual(['x2', 'y', 'z', '3', '14']);
  });

  it('breaks a hyphenated id into parts that can each be searched', () => {
    expect(tokenize('AS11-40-5903')).toEqual(['as11', '40', '5903']);
    expect(tokenize('as11 40 5903')).toEqual(tokenize('AS11-40-5903'));
  });

  it('gives accented and plain spellings the same terms', () => {
    expect(tokenize('El DÍA de Vélez')).toEqual(['el', 'dia', 'de', 'velez']);
    expect(tokenize('el dia de velez')).toEqual(tokenize('El DÍA de Vélez'));
  });

  it('keeps every repeat, in the order the words appear', () => {
    expect(tokenize('mar y mar')).toEqual(['mar', 'y', 'mar']);
  });

  it('returns nothing for empty text or text with no letters or digits', () => {
    expect(tokenize('')).toEqual([]);
    expect(tokenize(' \t\n')).toEqual([]);
    expect(tokenize('\u2014!?\u2026 ()')).toEqual([]);
  });

  it('cuts a long word at the limit, so it still matches as a prefix', () => {
    expect(tokenize('a'.repeat(MAX_TERM_CHARS))).toEqual(['a'.repeat(MAX_TERM_CHARS)]);
    expect(tokenize(`${'a'.repeat(MAX_TERM_CHARS)}bcd`)).toEqual(['a'.repeat(MAX_TERM_CHARS)]);
    expect(tokenize(`${'9'.repeat(MAX_TERM_CHARS + 8)} next`)).toEqual(['9'.repeat(MAX_TERM_CHARS), 'next']);
  });

  it('counts characters, not UTF-16 units, when it cuts', () => {
    // A Gothic letter takes two UTF-16 units. Cutting by units would split one in half.
    const letter = '\u{10330}';
    expect(tokenize(letter.repeat(MAX_TERM_CHARS + 5))).toEqual([letter.repeat(MAX_TERM_CHARS)]);
  });

  it('turns Chinese and Japanese text into overlapping pairs of characters', () => {
    expect(tokenize('東京都')).toEqual(['東京', '京都']);
    expect(tokenize('東')).toEqual(['東']);
    expect(tokenize('カタカナ')).toEqual(['カタ', 'タカ', 'カナ']);
    expect(tokenize('abc東京def')).toEqual(['abc', '東京', 'def']);
    expect(tokenize('東京 都')).toEqual(['東京', '都']);
  });

  it('only produces terms made of letters and digits, inside the length limit', () => {
    fc.assert(
      fc.property(fc.oneof(text, ordinaryText, fc.string({ unit: 'grapheme', maxLength: 20 })), (s) => {
        for (const term of tokenize(s)) {
          expect(term).toMatch(/^[\p{L}\p{N}]+$/u);
          expect(Array.from(term).length).toBeLessThanOrEqual(MAX_TERM_CHARS);
          expect(isFilterTerm(term)).toBe(false);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('finds a term again when the term itself is typed', () => {
    // Holds for ordinary text. The signs in the failing test above are the exception.
    fc.assert(
      fc.property(ordinaryText, (s) => {
        for (const term of tokenize(s)) expect(tokenize(term)).toEqual([term]);
      }),
      { numRuns: 200 },
    );
  });

  it('keeps the terms of two texts apart when a separator joins them', () => {
    fc.assert(
      fc.property(text, text, fc.constantFrom(' ', '-', ', ', '\n', '/', ' (', '\u0001'), (a, b, separator) => {
        expect(tokenize(a + separator + b)).toEqual([...tokenize(a), ...tokenize(b)]);
      }),
      { numRuns: 200 },
    );
  });
});

describe('compareTerms', () => {
  it('orders any two terms one way or the other, and only equal terms tie', () => {
    fc.assert(
      fc.property(text, text, (a, b) => {
        expect(sign(compareTerms(a, b)) + sign(compareTerms(b, a))).toBe(0);
        expect(compareTerms(a, b) === 0).toBe(a === b);
      }),
      { numRuns: 200 },
    );
  });

  it('never contradicts itself across three terms', () => {
    fc.assert(
      fc.property(text, text, text, (a, b, c) => {
        if (compareTerms(a, b) <= 0 && compareTerms(b, c) <= 0) expect(compareTerms(a, c)).toBeLessThanOrEqual(0);
      }),
      { numRuns: 200 },
    );
  });

  it('sorts by UTF-16 unit, the way JavaScript sorts strings when given no rule', () => {
    fc.assert(
      fc.property(fc.array(text, { maxLength: 20 }), (terms) => {
        expect([...terms].sort(compareTerms)).toEqual([...terms].sort());
      }),
      { numRuns: 100 },
    );
    // Not the same as code point order: an emoji starts with unit D83D, which is below FF5E.
    expect(compareTerms('\u{1F600}', '～')).toBeLessThan(0);
  });

  it('puts a word before the longer words that start with it', () => {
    expect(['luna', 'lunar', 'lun', 'lu'].sort(compareTerms)).toEqual(['lu', 'lun', 'luna', 'lunar']);
  });
});

describe('filter terms', () => {
  it('are a control character, a letter for the filter, a colon and the value in lowercase', () => {
    expect(filterTerm('collection', 'Gutenberg-ES')).toBe(`${FILTER_PREFIX}c:gutenberg-es`);
    expect(filterTerm('kind', 'image')).toBe(`${FILTER_PREFIX}k:image`);
    expect(filterTerm('language', 'pt-BR')).toBe(`${FILTER_PREFIX}l:pt-br`);
  });

  it('are told apart from words', () => {
    expect(isFilterTerm(filterTerm('kind', 'book'))).toBe(true);
    expect(isFilterTerm('book')).toBe(false);
    expect(isFilterTerm('')).toBe(false);
  });

  it('never collide with a word, and sort ahead of every word', () => {
    fc.assert(
      fc.property(fc.constantFrom('collection', 'kind', 'language'), text, text, (name, value, words) => {
        const filter = filterTerm(name, value);
        expect(isFilterTerm(filter)).toBe(true);
        for (const term of tokenize(`${words} ${value} ${filter}`)) {
          expect(term).not.toBe(filter);
          expect(compareTerms(filter, term)).toBeLessThan(0);
        }
      }),
      { numRuns: 200 },
    );
  });

  it('keep the three filters apart for the same value', () => {
    expect(new Set([filterTerm('collection', 'es'), filterTerm('kind', 'es'), filterTerm('language', 'es')]).size).toBe(3);
  });
});
