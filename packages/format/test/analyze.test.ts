import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  FIELD_CREATOR,
  FIELD_SUBJECT,
  FIELD_TITLE,
  KINDS,
  TITLE_TERMS_MAX,
  analyze,
  compareProminence,
  fieldsOf,
  filterTerm,
  payloadOf,
  titleTermCount,
  titleTermsOf,
  tokenize,
} from '../src/index.ts';
import type { IndexRecord } from '../src/index.ts';
import { sign } from './helpers.ts';

function record(over: Partial<IndexRecord>): IndexRecord {
  return { collection: 'apollo', id: 'a1', title: '', creators: [], language: '', year: 0, kind: 'image', mediaType: '', size: -1, cid: '', path: 'a1.jpg', subjects: [], extra: [], ...over };
}

const phrase = fc.array(fc.constantFrom('luna', 'Mar', 'sol', 'RÍO', 'casa', 'apolo-11', '1969', '東京', ''), { maxLength: 6 }).map((words) => words.join(' '));

describe('payload', () => {
  it('keeps the fields and the title length it was made from, in one byte', () => {
    fc.assert(
      fc.property(fc.nat(7), fc.nat(200), (fields, titleTerms) => {
        const payload = payloadOf(fields, titleTerms);
        expect(payload).toBeGreaterThanOrEqual(0);
        expect(payload).toBeLessThanOrEqual(255);
        expect(fieldsOf(payload)).toBe(fields);
        expect(titleTermsOf(payload)).toBe(Math.min(titleTerms, TITLE_TERMS_MAX));
      }),
      { numRuns: 200 },
    );
  });
});

describe('analyze', () => {
  it('marks each term with the fields it was found in', () => {
    const terms = analyze(record({ title: 'Earthrise over the Moon', creators: ['Anders, William'], subjects: ['Moon', 'Earth'] }));
    expect([...terms.words.keys()].sort()).toEqual(['anders', 'earth', 'earthrise', 'moon', 'over', 'the', 'william']);
    expect(fieldsOf(terms.words.get('earthrise')!)).toBe(FIELD_TITLE);
    expect(fieldsOf(terms.words.get('moon')!)).toBe(FIELD_TITLE | FIELD_SUBJECT);
    expect(fieldsOf(terms.words.get('anders')!)).toBe(FIELD_CREATOR);
    expect(fieldsOf(terms.words.get('earth')!)).toBe(FIELD_SUBJECT);
  });

  it('writes the title length into every term, so an exact title match can be told from any term', () => {
    const terms = analyze(record({ title: 'Earthrise over the Moon', creators: ['Anders, William'] }));
    expect(terms.titleTerms).toBe(4);
    for (const payload of terms.words.values()) expect(titleTermsOf(payload)).toBe(4);
  });

  it('counts each title term once, and stops counting at the cap', () => {
    expect(titleTermCount('mar y mar y mar')).toBe(2);
    expect(titleTermCount('')).toBe(0);
    const long = Array.from({ length: TITLE_TERMS_MAX + 9 }, (_, i) => `w${i}`).join(' ');
    expect(titleTermCount(long)).toBe(TITLE_TERMS_MAX);
    expect(analyze(record({ title: long })).titleTerms).toBe(TITLE_TERMS_MAX);
  });

  it('adds a filter for collection and kind, and for language only when it is known', () => {
    expect(analyze(record({ language: 'es' })).filters).toEqual([filterTerm('collection', 'apollo'), filterTerm('kind', 'image'), filterTerm('language', 'es')]);
    expect(analyze(record({})).filters).toEqual([filterTerm('collection', 'apollo'), filterTerm('kind', 'image')]);
  });

  it('indexes the title, creators and subjects, and nothing else', () => {
    const terms = analyze(record({ id: 'hidden1', path: 'hidden2.jpg', mediaType: 'hidden3/x', extra: [['note', 'hidden4']], title: 'shown' }));
    expect([...terms.words.keys()]).toEqual(['shown']);
  });

  it('agrees with the tokenizer on any record', () => {
    fc.assert(
      fc.property(phrase, fc.array(phrase, { maxLength: 3 }), fc.array(phrase, { maxLength: 3 }), fc.constantFrom(...KINDS), fc.constantFrom('', 'es', 'EN'), (title, creators, subjects, kind, language) => {
        const terms = analyze(record({ title, creators, subjects, kind, language }));
        const inTitle = new Set(tokenize(title));
        const inCreators = new Set(creators.flatMap(tokenize));
        const inSubjects = new Set(subjects.flatMap(tokenize));
        expect(new Set(terms.words.keys())).toEqual(new Set([...inTitle, ...inCreators, ...inSubjects]));
        expect(terms.titleTerms).toBe(titleTermCount(title));
        for (const [term, payload] of terms.words) {
          const fields = (inTitle.has(term) ? FIELD_TITLE : 0) | (inCreators.has(term) ? FIELD_CREATOR : 0) | (inSubjects.has(term) ? FIELD_SUBJECT : 0);
          expect(payload).toBe(payloadOf(fields, inTitle.size));
          expect(fieldsOf(payload)).toBe(fields);
          expect(titleTermsOf(payload)).toBe(terms.titleTerms);
        }
        expect(terms.filters).toContain(filterTerm('kind', kind));
        expect(terms.filters.length).toBe(language === '' ? 2 : 3);
      }),
      { numRuns: 150 },
    );
  });
});

describe('compareProminence', () => {
  const key = fc.record({ rank: fc.nat(3), titleTerms: fc.nat(4), collection: fc.constantFrom('alpha', 'beta'), id: fc.string({ maxLength: 2 }) });
  const identity = (k: { collection: string; id: string }): string => `${k.collection}\u0000${k.id}`;
  /** Entries that differ in collection or id, as they must in a segment, with the same entries in another order. */
  const shuffled = fc
    .uniqueArray(key, { selector: identity, maxLength: 25 })
    .chain((keys) => fc.tuple(fc.constant(keys), fc.shuffledSubarray(keys, { minLength: keys.length })));

  it('puts higher rank first, then shorter titles, then collection and id', () => {
    fc.assert(
      fc.property(shuffled, ([keys]) => {
        const sorted = [...keys].sort(compareProminence);
        for (let i = 1; i < sorted.length; i++) {
          const a = sorted[i - 1]!;
          const b = sorted[i]!;
          expect(a.rank).toBeGreaterThanOrEqual(b.rank);
          if (a.rank !== b.rank) continue;
          expect(a.titleTerms).toBeLessThanOrEqual(b.titleTerms);
          if (a.titleTerms !== b.titleTerms) continue;
          expect(a.collection <= b.collection).toBe(true);
          if (a.collection === b.collection) expect(a.id < b.id).toBe(true);
        }
      }),
      { numRuns: 150 },
    );
  });

  it('ties only when collection and id are the same, and never contradicts itself', () => {
    fc.assert(
      fc.property(key, key, key, (a, b, c) => {
        expect(sign(compareProminence(a, b)) + sign(compareProminence(b, a))).toBe(0);
        expect(compareProminence(a, b) === 0).toBe(a.rank === b.rank && a.titleTerms === b.titleTerms && identity(a) === identity(b));
        if (compareProminence(a, b) <= 0 && compareProminence(b, c) <= 0) expect(compareProminence(a, c)).toBeLessThanOrEqual(0);
      }),
      { numRuns: 300 },
    );
  });

  it('gives the same order whatever order the entries start in', () => {
    fc.assert(
      fc.property(shuffled, ([keys, moved]) => {
        expect([...moved].sort(compareProminence)).toEqual([...keys].sort(compareProminence));
      }),
      { numRuns: 150 },
    );
  });
});
