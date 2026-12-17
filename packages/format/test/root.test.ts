import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ENCODER_ID, FORMAT_VERSION, ROOT_MAX_BYTES, decodeRoot, emptyRoot, encodeRoot, fromUtf8, segmentId, toHex, utf8 } from '../src/index.ts';
import type { CollectionInfo, OverlayHeader, PackSummary, RootManifest, SegmentHeader, Tree } from '../src/index.ts';
import { bytesOf, digest, ref, text } from './helpers.ts';

const finishedRef = fc.tuple(digest, ref).map(([pack, r]) => [pack, r[1], r[2], r[3]] as Tree['root']);
const tree: fc.Arbitrary<Tree> = fc.record({ count: fc.nat(1_000_000), depth: fc.nat(5), fanout: fc.constantFrom(3, 256, 512), root: fc.oneof(fc.constant(null), finishedRef) });
const packs: fc.Arbitrary<PackSummary> = fc.record({ count: fc.nat(100_000), bytes: fc.maxSafeNat(), list: tree, tail: fc.array(digest, { maxLength: 2 }) });
const counts = fc.record({ ok: fc.nat(), unreachable: fc.nat(), gone: fc.nat(), unknown: fc.nat() });
const time = fc.constantFrom('2026-01-01T00:00:00Z', '2026-12-17T03:00:00Z');

const segment: fc.Arbitrary<SegmentHeader> = fc.record({
  id: bytesOf(16).map(toHex),
  docCount: fc.nat(1_000_000_000),
  collections: fc.array(fc.record({ id: text, count: fc.nat() }), { maxLength: 3 }),
  terms: tree,
  records: tree,
  keys: fc.record({ bits: fc.nat(32), count: fc.nat(), tree }),
  packs,
  stats: fc.record({ terms: fc.nat(), postings: fc.maxSafeNat(), pages: fc.nat() }),
});

// Optional fields are either there with a value or left out, the way the builder writes them.
const collection: fc.Arbitrary<CollectionInfo> = fc.record(
  { id: text, name: text, description: text, licence: text, licenceUrl: text, source: text, sourceUrl: text, itemUrl: text, root: text, count: fc.nat() },
  { requiredKeys: ['id', 'name', 'description', 'licence', 'source', 'sourceUrl', 'count'] },
);

const overlay: fc.Arbitrary<OverlayHeader> = fc.record({
  asOf: time,
  providers: fc.array(fc.constantFrom('https://one.example', 'bulletin'), { maxLength: 2 }),
  providerSets: fc.array(fc.array(fc.nat(3), { maxLength: 3 }), { maxLength: 4 }),
  segments: fc.dictionary(fc.constantFrom('00112233445566778899aabbccddeeff', 'ffeeddccbbaa99887766554433221100'), fc.record({ live: tree, removed: tree, removedCount: fc.nat() })),
  availability: fc.dictionary(fc.constantFrom('apollo', 'gutenberg-es'), fc.record({ checked: fc.nat(), counts })),
  packs,
});

const root: fc.Arbitrary<RootManifest> = fc.record(
  {
    type: fc.constant('open-stacks-root' as const),
    format: fc.constant(FORMAT_VERSION),
    encoder: fc.constant(ENCODER_ID),
    sequence: fc.nat(),
    builtAt: time,
    previous: text,
    docCount: fc.nat(1_000_000_000),
    collections: fc.array(collection, { maxLength: 3 }),
    segments: fc.array(segment, { maxLength: 3 }),
    overlay: fc.oneof(fc.constant(null), overlay),
  },
  { requiredKeys: ['type', 'format', 'encoder', 'sequence', 'builtAt', 'docCount', 'collections', 'segments', 'overlay'] },
);

const withJson = (value: unknown): Uint8Array => utf8(JSON.stringify(value));

describe('root manifest', () => {
  it('comes back as it was written', () => {
    fc.assert(
      fc.property(root, (manifest) => {
        const bytes = encodeRoot(manifest);
        expect(bytes.length).toBeLessThanOrEqual(ROOT_MAX_BYTES);
        expect(decodeRoot(bytes)).toEqual(manifest);
        // Same manifest, same bytes: the root's CID must not change when nothing in it did.
        expect(encodeRoot(decodeRoot(bytes))).toEqual(bytes);
      }),
      { numRuns: 100 },
    );
  });

  it('is plain JSON', () => {
    const manifest = emptyRoot('2026-01-01T00:00:00Z');
    expect(JSON.parse(fromUtf8(encodeRoot(manifest)))).toEqual(manifest);
  });

  it('starts out empty, at sequence zero, in this format', () => {
    expect(decodeRoot(encodeRoot(emptyRoot('2026-01-01T00:00:00Z')))).toEqual({
      type: 'open-stacks-root',
      format: FORMAT_VERSION,
      encoder: ENCODER_ID,
      sequence: 0,
      builtAt: '2026-01-01T00:00:00Z',
      docCount: 0,
      collections: [],
      segments: [],
      overlay: null,
    });
  });

  it('is refused when it is something else, or made for another format', () => {
    const good = emptyRoot('2026-01-01T00:00:00Z');
    expect(() => decodeRoot(utf8('not json'))).toThrow();
    expect(() => decodeRoot(withJson(null))).toThrow('not an index root');
    expect(() => decodeRoot(withJson([]))).toThrow('not an index root');
    expect(() => decodeRoot(withJson({ ...good, type: 'something-else' }))).toThrow('not an index root');
    expect(() => decodeRoot(withJson({ ...good, format: FORMAT_VERSION + 1 }))).toThrow(`index format ${FORMAT_VERSION + 1} is not supported`);
    expect(() => decodeRoot(withJson({ ...good, segments: undefined }))).toThrow('index root is missing parts');
    expect(() => decodeRoot(withJson({ ...good, collections: {} }))).toThrow('index root is missing parts');
  });

  it('is refused, written or read, when it is over the size limit', () => {
    const big = { ...emptyRoot('2026-01-01T00:00:00Z'), previous: 'x'.repeat(ROOT_MAX_BYTES) };
    expect(() => encodeRoot(big)).toThrow(`is over ${ROOT_MAX_BYTES}`);
    expect(() => decodeRoot(withJson(big))).toThrow('root manifest is over the size limit');
  });
});

describe('segmentId', () => {
  it('depends on everything in the header except the id itself', () => {
    fc.assert(
      fc.property(segment, (header) => {
        const id = segmentId(header);
        expect(id).toMatch(/^[0-9a-f]{32}$/);
        const renamed: SegmentHeader = { ...header, id: 'anything' };
        expect(segmentId(renamed)).toBe(id);
        expect(segmentId({ ...header, docCount: header.docCount + 1 })).not.toBe(id);
        expect(segmentId({ ...header, stats: { ...header.stats, pages: header.stats.pages + 1 } })).not.toBe(id);
      }),
      { numRuns: 50 },
    );
  });
});
