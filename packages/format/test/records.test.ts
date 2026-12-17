import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { KINDS, decodeRecordPage, encodeRecordPage, toIndexRecord } from '../src/index.ts';
import type { IndexRecord, SourceRecord } from '../src/index.ts';
import { cidV0, cidV1, text } from './helpers.ts';

const EMPTY_DIR_V0 = 'QmUNLLsPACCz1vLxQVkXqqLX5R1X345qqfHbsf67hvA3Nn';
const EMPTY_DIR_V1 = 'bafybeiczsscdsbs7ffqz55asqdf3smv6klcw3gofszvwlyarci47bgf354';

const record: fc.Arbitrary<IndexRecord> = fc.record({
  // A few values, so pages hold repeats: these three columns are stored through a table.
  collection: fc.oneof(fc.constantFrom('apollo', 'gutenberg-es'), text),
  id: text,
  title: text,
  creators: fc.array(text, { maxLength: 3 }),
  language: fc.constantFrom('', 'es', 'en', 'pt-BR'),
  year: fc.nat(3000),
  kind: fc.constantFrom(...KINDS),
  mediaType: fc.constantFrom('', 'text/html', 'image/jpeg'),
  size: fc.oneof(fc.constant(-1), fc.nat(5000), fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER - 1 })),
  cid: fc.oneof(fc.constant(''), cidV1.map(String)),
  path: text,
  subjects: fc.array(text, { maxLength: 3 }),
  extra: fc.array(fc.tuple(text, text), { maxLength: 3 }),
});

describe('record pages', () => {
  it('give back every record as it went in', () => {
    fc.assert(
      fc.property(fc.array(record, { maxLength: 12 }), (records) => {
        expect(decodeRecordPage(encodeRecordPage(records))).toEqual(records);
      }),
      { numRuns: 150 },
    );
  });

  it('give back an empty page as no records', () => {
    expect(decodeRecordPage(encodeRecordPage([]))).toEqual([]);
  });

  it('store a CID in binary and hand it back as version 1 text', () => {
    fc.assert(
      fc.property(record, cidV0, (base, cid) => {
        const [back] = decodeRecordPage(encodeRecordPage([{ ...base, cid: cid.toString() }]));
        expect(back!.cid).toBe(cid.toV1().toString());
      }),
      { numRuns: 50 },
    );
  });

  it('refuse a page that was cut short', () => {
    fc.assert(
      fc.property(fc.array(record, { minLength: 1, maxLength: 4 }), fc.nat(), (records, cut) => {
        const raw = encodeRecordPage(records);
        expect(() => decodeRecordPage(raw.subarray(0, cut % raw.length))).toThrow();
      }),
      { numRuns: 100 },
    );
  });

  it('refuse a kind or a table entry the page does not have', () => {
    // One record, written out by hand: three one-entry tables, then a column at a time.
    const page = (kind: number): Uint8Array => Uint8Array.of(1, 1, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, kind, 0, 0, 0, 0, 0, 0);
    expect(decodeRecordPage(page(KINDS.indexOf('book')))).toEqual([
      { collection: '', id: '', title: '', creators: [], language: '', year: 0, kind: 'book', mediaType: '', size: -1, cid: '', path: '', subjects: [], extra: [] },
    ]);
    expect(() => decodeRecordPage(page(KINDS.length))).toThrow('unknown kind in record page');
    // The same record with empty tables: its collection number points at nothing.
    expect(() => decodeRecordPage(Uint8Array.of(1, 0, 0, 0, 0))).toThrow('table index out of range');
  });
});

describe('toIndexRecord', () => {
  const source: SourceRecord = { collection: 'apollo', id: 'AS11-40-5903', title: 'Aldrin on the Moon', creators: ['Armstrong, Neil'], kind: 'image', address: { cid: EMPTY_DIR_V0, path: 'AS11-40-5903.jpg' } };

  it('fills in what the catalog left out', () => {
    expect(toIndexRecord(source)).toEqual({
      collection: 'apollo',
      id: 'AS11-40-5903',
      title: 'Aldrin on the Moon',
      creators: ['Armstrong, Neil'],
      language: '',
      year: 0,
      kind: 'image',
      mediaType: '',
      size: -1,
      cid: EMPTY_DIR_V1,
      path: 'AS11-40-5903.jpg',
      subjects: [],
      extra: [],
    });
  });

  it('keeps what the catalog gave', () => {
    const full = toIndexRecord({ ...source, language: 'en', year: 1969, mediaType: 'image/jpeg', size: 1234, subjects: ['Moon'], extra: { album: 'Magazine 40/S', roll: '40' }, rank: 3 });
    expect(full).toMatchObject({ language: 'en', year: 1969, mediaType: 'image/jpeg', size: 1234, subjects: ['Moon'] });
    expect(full.extra).toEqual([['album', 'Magazine 40/S'], ['roll', '40']]);
    // Rank decides the order records are numbered in. It is not stored.
    expect(full).not.toHaveProperty('rank');
  });

  it('writes any CID as version 1 text', () => {
    fc.assert(
      fc.property(fc.oneof(cidV0, cidV1), (cid) => {
        expect(toIndexRecord({ ...source, address: { cid: cid.toString() } }).cid).toBe(cid.toV1().toString());
      }),
      { numRuns: 50 },
    );
  });

  it('takes a record addressed by path alone', () => {
    expect(toIndexRecord({ ...source, address: { path: 'wiki/Luna.html' } })).toMatchObject({ cid: '', path: 'wiki/Luna.html' });
  });

  it('refuses a record with no address, no id, no collection or an unknown kind', () => {
    expect(() => toIndexRecord({ ...source, address: {} })).toThrow('has no address');
    expect(() => toIndexRecord({ ...source, id: '' })).toThrow('needs a collection and an id');
    expect(() => toIndexRecord({ ...source, collection: '' })).toThrow('needs a collection and an id');
    expect(() => toIndexRecord({ ...source, kind: 'pamphlet' as SourceRecord['kind'] })).toThrow('unknown kind "pamphlet"');
    expect(() => toIndexRecord({ ...source, address: { cid: 'not a cid' } })).toThrow();
  });

  // Suspected gap in src/records.ts, toIndexRecord(): its comment says it throws
  // on anything the index cannot hold, but it passes on a year below zero (a
  // work dated BCE), a year or size with a fraction, and a size below -1. The
  // build then stops later, inside encodeRecordPage, with "varint out of range:
  // -750" and no word about which record it was.
  it('refuses a year or size the index cannot hold, and says which record', () => {
    expect(() => toIndexRecord({ ...source, year: -750 })).toThrow(`${source.collection}/${source.id}`);
    expect(() => toIndexRecord({ ...source, year: 1969.5 })).toThrow('year must be a whole number');
    expect(() => toIndexRecord({ ...source, size: -2 })).toThrow('size must be a whole number');
    expect(toIndexRecord({ ...source, year: 0 }).year).toBe(0);
  });

  it('leaves it to the page encoder to stop a year below zero', () => {
    expect(() => encodeRecordPage([{ ...toIndexRecord(source), year: -750 }])).toThrow('varint out of range: -750');
    expect(() => encodeRecordPage([{ ...toIndexRecord(source), size: 0.5 }])).toThrow(RangeError);
  });
});
