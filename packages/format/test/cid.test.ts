import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CODEC_DAG_PB,
  CODEC_RAW,
  KEY_BITS,
  MH_BLAKE2B_256,
  MH_SHA2_256,
  blake2b256,
  bytesEqual,
  cidBytes,
  cidFromBytes,
  cidKey,
  digestKey,
  idKey,
  packCid,
  packDigest,
  packDigestOf,
  parseCid,
  sameContent,
  toHex,
  toV1,
  utf8,
} from '../src/index.ts';
import { bytesOf, cidV0, cidV1, digest, makeCid, text } from './helpers.ts';

// The empty UnixFS directory, a CID most IPFS tools know by heart, in both versions.
const EMPTY_DIR_V0 = 'QmUNLLsPACCz1vLxQVkXqqLX5R1X345qqfHbsf67hvA3Nn';
const EMPTY_DIR_V1 = 'bafybeiczsscdsbs7ffqz55asqdf3smv6klcw3gofszvwlyarci47bgf354';
// blake2b-256 of no bytes at all.
const BLAKE2B_EMPTY = '0e5751c026e543b2e8ab2eb06099daa1d1e5df47778f7787faab45cdf12fe3a8';

describe('reading CIDs', () => {
  it('accepts version 0 and version 1, with stray whitespace around them', () => {
    const v0 = parseCid(EMPTY_DIR_V0);
    expect(v0.version).toBe(0);
    expect(v0.code).toBe(CODEC_DAG_PB);
    expect(v0.multihash.code).toBe(MH_SHA2_256);
    const v1 = parseCid(`  ${EMPTY_DIR_V1}\n`);
    expect(v1.version).toBe(1);
    expect(v1.toString()).toBe(EMPTY_DIR_V1);
  });

  it('refuses text that is not a CID', () => {
    expect(() => parseCid('')).toThrow();
    expect(() => parseCid('not a cid')).toThrow();
    expect(() => parseCid(EMPTY_DIR_V0.slice(0, -1))).toThrow();
  });

  it('re-encodes version 0 as version 1 without touching the hash', () => {
    expect(toV1(parseCid(EMPTY_DIR_V0)).toString()).toBe(EMPTY_DIR_V1);
    fc.assert(
      fc.property(cidV0, (cid) => {
        const v1 = toV1(parseCid(cid.toString()));
        expect(v1.version).toBe(1);
        expect(v1.code).toBe(CODEC_DAG_PB);
        expect(v1.multihash.digest).toEqual(cid.multihash.digest);
        expect(v1.toString().startsWith('bafy')).toBe(true);
      }),
      { numRuns: 50 },
    );
  });

  it('leaves a version 1 CID as it is', () => {
    fc.assert(
      fc.property(cidV1, (cid) => {
        expect(toV1(cid)).toBe(cid);
        expect(parseCid(cid.toString()).equals(cid)).toBe(true);
      }),
      { numRuns: 50 },
    );
  });
});

describe('binary CIDs', () => {
  it('come back as the version 1 form of the text they were made from', () => {
    fc.assert(
      fc.property(fc.oneof(cidV0, cidV1), (cid) => {
        const bytes = cidBytes(cid.toString());
        expect(cidFromBytes(bytes).toString()).toBe(toV1(cid).toString());
        expect(cidFromBytes(bytes).version).toBe(1);
        expect(cidBytes(cidFromBytes(bytes).toString())).toEqual(bytes);
      }),
      { numRuns: 100 },
    );
  });

  it('are the same for a version 0 CID and its version 1 form', () => {
    expect(cidBytes(EMPTY_DIR_V0)).toEqual(cidBytes(EMPTY_DIR_V1));
    fc.assert(
      fc.property(cidV0, (cid) => {
        expect(cidBytes(cid.toString())).toEqual(cidBytes(cid.toV1().toString()));
      }),
      { numRuns: 50 },
    );
  });

  it('refuse bytes that are not a CID', () => {
    expect(() => cidFromBytes(Uint8Array.of(1, 2, 3))).toThrow();
    expect(() => cidFromBytes(Uint8Array.of(...cidBytes(EMPTY_DIR_V1), 0))).toThrow();
  });
});

describe('sameContent', () => {
  it('is true for a version 0 CID and its version 1 form', () => {
    expect(sameContent(parseCid(EMPTY_DIR_V0), parseCid(EMPTY_DIR_V1))).toBe(true);
    fc.assert(
      fc.property(cidV0, (cid) => {
        expect(sameContent(cid, cid.toV1())).toBe(true);
      }),
      { numRuns: 50 },
    );
  });

  it('looks at the hash only, so two codecs over the same hash match', () => {
    fc.assert(
      fc.property(cidV1, (cid) => {
        const otherCodec = cid.code === CODEC_RAW ? CODEC_DAG_PB : CODEC_RAW;
        expect(sameContent(cid, cidFromBytes(cid.bytes))).toBe(true);
        expect(sameContent(cid, makeCid(otherCodec, cid.multihash.code, cid.multihash.digest))).toBe(true);
      }),
      { numRuns: 50 },
    );
  });

  it('is false for different hashes, and for the same bytes under a different hash function', () => {
    fc.assert(
      fc.property(bytesOf(32), bytesOf(32), (a, b) => {
        fc.pre(!bytesEqual(a, b));
        expect(sameContent(makeCid(CODEC_RAW, MH_SHA2_256, a), makeCid(CODEC_RAW, MH_SHA2_256, b))).toBe(false);
        expect(sameContent(makeCid(CODEC_RAW, MH_SHA2_256, a), makeCid(CODEC_RAW, MH_BLAKE2B_256, a))).toBe(false);
      }),
      { numRuns: 50 },
    );
  });
});

describe('pack digests and pack CIDs', () => {
  it('name a pack by the blake2b-256 of its bytes', () => {
    expect(packDigest(new Uint8Array())).toBe(BLAKE2B_EMPTY);
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 200 }), (bytes) => {
        expect(packDigest(bytes)).toBe(toHex(blake2b256(bytes)));
        expect(packDigest(bytes)).toMatch(/^[0-9a-f]{64}$/);
      }),
      { numRuns: 50 },
    );
  });

  it('turn a digest into a CID and back', () => {
    fc.assert(
      fc.property(digest, (hex) => {
        const cid = parseCid(packCid(hex));
        expect(cid.version).toBe(1);
        expect(cid.code).toBe(CODEC_RAW);
        expect(cid.multihash.code).toBe(MH_BLAKE2B_256);
        expect(packDigestOf(packCid(hex))).toBe(hex);
      }),
      { numRuns: 100 },
    );
  });

  it('give the CID a block of those bytes has on Bulletin', () => {
    // Every raw blake2b-256 CID in base32 starts this way.
    expect(packCid(BLAKE2B_EMPTY)).toBe('bafk2bzaceahfouoae3suhmxivmxlayez3kq5dzo7i53y654h7kvultprf7r2q');
    expect(packDigestOf(packCid(packDigest(utf8('a pack'))))).toBe(packDigest(utf8('a pack')));
  });

  it('refuse to read a digest out of a CID made with another hash', () => {
    expect(() => packDigestOf(EMPTY_DIR_V0)).toThrow('not a blake2b-256 CID');
    expect(() => packDigestOf(EMPTY_DIR_V1)).toThrow('not a blake2b-256 CID');
    // Right hash function, wrong length.
    expect(() => packDigestOf(packCid('abcd'))).toThrow('not a blake2b-256 CID');
  });
});

describe('lookup keys', () => {
  it('are the same for a version 0 CID and its version 1 form', () => {
    expect(cidKey(parseCid(EMPTY_DIR_V0))).toBe(cidKey(parseCid(EMPTY_DIR_V1)));
    fc.assert(
      fc.property(cidV0, (cid) => {
        expect(cidKey(cid)).toBe(cidKey(cid.toV1()));
        expect(cidKey(parseCid(cid.toString()))).toBe(cidKey(cid));
      }),
      { numRuns: 50 },
    );
  });

  it('are the first 40 bits of the hash', () => {
    fc.assert(
      fc.property(fc.oneof(cidV0, cidV1), (cid) => {
        const key = cidKey(cid);
        expect(Number.isSafeInteger(key)).toBe(true);
        expect(key).toBeGreaterThanOrEqual(0);
        expect(key).toBeLessThan(2 ** KEY_BITS);
        expect(key.toString(16).padStart(10, '0')).toBe(toHex(cid.multihash.digest.subarray(0, 5)));
        expect(digestKey(cid.multihash.digest)).toBe(key);
      }),
      { numRuns: 100 },
    );
    expect(() => digestKey(Uint8Array.of(1, 2, 3, 4))).toThrow('too short');
  });

  it('for a collection and id stay in 40 bits and keep the two parts apart', () => {
    fc.assert(
      fc.property(text, text, (collection, id) => {
        const key = idKey(collection, id);
        expect(key).toBeGreaterThanOrEqual(0);
        expect(key).toBeLessThan(2 ** KEY_BITS);
        expect(idKey(collection, id)).toBe(key);
      }),
      { numRuns: 50 },
    );
    // Without a separator between the parts these two would be the same entry.
    expect(idKey('ab', 'c')).not.toBe(idKey('a', 'bc'));
  });
});
