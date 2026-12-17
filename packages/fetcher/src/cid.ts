import { CID } from 'multiformats/cid';
import { FetchError } from './errors.ts';

export type { CID };

export const CODEC_RAW = 0x55;
export const CODEC_DAG_PB = 0x70;
export const HASH_IDENTITY = 0x00;
export const HASH_SHA2_256 = 0x12;

/** No block larger than this is accepted from any source. */
export const MAX_BLOCK_BYTES = 2 * 1024 * 1024;

export function parseCid(text: string): CID {
  try {
    return CID.parse(text.trim());
  } catch {
    throw new FetchError('invalid-cid', { cid: text });
  }
}

export function cidFromBytes(bytes: Uint8Array): CID {
  return CID.decode(bytes);
}

/** The CIDv1 spelling of a CID. The hash is unchanged. Bulletin only accepts this form. */
export function v1Text(cid: CID): string {
  return cid.toV1().toString();
}

export function codecName(code: number): string {
  if (code === CODEC_RAW) return 'raw';
  if (code === CODEC_DAG_PB) return 'dag-pb';
  return `0x${code.toString(16)}`;
}

export function assertWalkable(cid: CID): void {
  if (cid.code !== CODEC_RAW && cid.code !== CODEC_DAG_PB) {
    throw new FetchError('unsupported', {
      cid: cid.toString(),
      message: `This content uses a data format this reader does not support (codec ${codecName(cid.code)}).`,
    });
  }
}
