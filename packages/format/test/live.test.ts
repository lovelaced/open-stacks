import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  LIVE_DOCS_PER_PAGE,
  LIVE_GONE,
  LIVE_OK,
  LIVE_UNKNOWN,
  LIVE_UNREACHABLE,
  PAGE_RAW_TARGET,
  PROVIDER_SETS_MAX,
  decodeDocList,
  decodeLivePage,
  emptyLivePage,
  encodeDocList,
  encodeLivePage,
  liveStatus,
  loadPage,
  storePage,
} from '../src/index.ts';
import type { LivePage } from '../src/index.ts';
import { noise } from './helpers.ts';

const livePage: fc.Arbitrary<LivePage> = fc
  .array(fc.tuple(fc.constantFrom(LIVE_UNKNOWN, LIVE_GONE, LIVE_UNREACHABLE, LIVE_OK), fc.nat(PROVIDER_SETS_MAX - 1), fc.nat(255)), { maxLength: 70 })
  .map((docs) => ({
    status: Uint8Array.from(docs.map(([status]) => status)),
    providerSet: Uint16Array.from(docs.map(([, set]) => set)),
    lastSeenDays: Uint8Array.from(docs.map(([, , days]) => days)),
  }));

describe('liveness pages', () => {
  it('give back the status, provider set and last sighting of every doc', () => {
    fc.assert(
      fc.property(livePage, (page) => {
        expect(decodeLivePage(encodeLivePage(page))).toEqual(page);
      }),
      { numRuns: 150 },
    );
  });

  it('pack four statuses to a byte', () => {
    for (const count of [0, 1, 4, 5, 8]) {
      const raw = encodeLivePage(emptyLivePage(count));
      // The count, the packed statuses, then one byte of provider set and one of days for each doc.
      expect(raw.length).toBe(1 + Math.ceil(count / 4) + count + count);
    }
  });

  it('start out as unknown, with no providers and never seen', () => {
    const page = decodeLivePage(encodeLivePage(emptyLivePage(9)));
    expect(Array.from(page.status)).toEqual(new Array(9).fill(LIVE_UNKNOWN));
    expect(Array.from(page.providerSet)).toEqual(new Array(9).fill(0));
    expect(Array.from(page.lastSeenDays)).toEqual(new Array(9).fill(255));
  });

  it('report a doc past the end of the page as unknown', () => {
    const page = emptyLivePage(3);
    page.status[1] = LIVE_OK;
    page.status[2] = LIVE_GONE;
    expect([0, 1, 2, 3, 99].map((doc) => liveStatus(page, doc))).toEqual([LIVE_UNKNOWN, LIVE_OK, LIVE_GONE, LIVE_UNKNOWN, LIVE_UNKNOWN]);
  });

  it('fit the page limit when full of data that does not compress', () => {
    // The page size was chosen so this holds. If a constant moves, this is where it shows.
    const random = noise(LIVE_DOCS_PER_PAGE * 4, 7);
    const page = emptyLivePage(LIVE_DOCS_PER_PAGE);
    for (let i = 0; i < LIVE_DOCS_PER_PAGE; i++) {
      page.status[i] = random[i * 4]! & 3;
      page.providerSet[i] = ((random[i * 4 + 1]! << 8) | random[i * 4 + 2]!) % PROVIDER_SETS_MAX;
      page.lastSeenDays[i] = random[i * 4 + 3]!;
    }
    const raw = encodeLivePage(page);
    expect(raw.length).toBeLessThanOrEqual(PAGE_RAW_TARGET);
    const stored = storePage(raw);
    expect(decodeLivePage(loadPage(stored.bytes, stored.hash))).toEqual(page);
  });

  it('refuse a page that was cut short', () => {
    const raw = encodeLivePage(emptyLivePage(6));
    expect(() => decodeLivePage(raw.subarray(0, raw.length - 1))).toThrow('read past end');
  });
});

describe('doc lists', () => {
  const ascending = fc.uniqueArray(fc.oneof(fc.nat(300), fc.nat(0xffffffff)), { maxLength: 100 }).map((docs) => [...docs].sort((a, b) => a - b));

  it('give back the docs they were made from', () => {
    fc.assert(
      fc.property(ascending, (docs) => {
        expect(Array.from(decodeDocList(encodeDocList(docs)))).toEqual(docs);
        expect(encodeDocList(Uint32Array.from(docs))).toEqual(encodeDocList(docs));
      }),
      { numRuns: 150 },
    );
  });

  it('refuse docs that repeat or go backwards', () => {
    expect(() => encodeDocList([4, 4])).toThrow('doc list must ascend');
    expect(() => encodeDocList([4, 2])).toThrow('doc list must ascend');
    expect(Array.from(decodeDocList(encodeDocList([0])))).toEqual([0]);
  });
});
