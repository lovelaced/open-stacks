// Pages are raw DEFLATE streams made by a pinned pure-JS compressor, so the same
// input gives the same bytes on every machine and Node version. Node's zlib
// would not promise that across platforms.

import { deflateSync, inflateSync } from 'fflate';

export function compress(bytes: Uint8Array): Uint8Array {
  return deflateSync(bytes, { level: 9, mem: 9 });
}

export function decompress(bytes: Uint8Array): Uint8Array {
  return inflateSync(bytes);
}
