// What gets indexed for a record, and the order records are numbered in.
// Shared so that the builder and anything that re-checks a match agree.

import { filterTerm, tokenize } from './tokenize.ts';
import { FIELD_CREATOR, FIELD_SUBJECT, FIELD_TITLE, TITLE_TERMS_MAX } from './types.ts';
import type { IndexRecord } from './types.ts';

export interface RecordTerms {
  /** Term to payload byte: fields matched in the low three bits, title length above. */
  words: Map<string, number>;
  /** Filter terms (collection, kind, language). They carry no payload. */
  filters: string[];
  titleTerms: number;
}

/** Distinct terms in a title, capped. A query that has exactly these terms is an exact title match. */
export function titleTermCount(title: string): number {
  return Math.min(new Set(tokenize(title)).size, TITLE_TERMS_MAX);
}

export function payloadOf(fields: number, titleTerms: number): number {
  return (fields & 7) | (Math.min(titleTerms, TITLE_TERMS_MAX) << 3);
}

export function fieldsOf(payload: number): number {
  return payload & 7;
}

export function titleTermsOf(payload: number): number {
  return payload >>> 3;
}

export function analyze(record: IndexRecord): RecordTerms {
  const fields = new Map<string, number>();
  const add = (text: string, field: number): void => {
    for (const term of tokenize(text)) fields.set(term, (fields.get(term) ?? 0) | field);
  };
  const titleTokens = tokenize(record.title);
  for (const term of titleTokens) fields.set(term, (fields.get(term) ?? 0) | FIELD_TITLE);
  for (const creator of record.creators) add(creator, FIELD_CREATOR);
  for (const subject of record.subjects) add(subject, FIELD_SUBJECT);

  const titleTerms = Math.min(new Set(titleTokens).size, TITLE_TERMS_MAX);
  const words = new Map<string, number>();
  for (const [term, mask] of fields) words.set(term, payloadOf(mask, titleTerms));

  const filters = [filterTerm('collection', record.collection), filterTerm('kind', record.kind)];
  if (record.language !== '') filters.push(filterTerm('language', record.language));
  return { words, filters, titleTerms };
}

/**
 * Sort key for numbering records, smallest first: higher rank, then shorter
 * title, then collection and id so the order is total and repeatable.
 */
export function compareProminence(
  a: { rank: number; titleTerms: number; collection: string; id: string },
  b: { rank: number; titleTerms: number; collection: string; id: string },
): number {
  if (a.rank !== b.rank) return b.rank - a.rank;
  if (a.titleTerms !== b.titleTerms) return a.titleTerms - b.titleTerms;
  if (a.collection !== b.collection) return a.collection < b.collection ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
