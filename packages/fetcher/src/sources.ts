/**
 * How each kind of source is asked for one raw block. Nothing here checks
 * the bytes: that happens in `blocks.ts` for every kind alike.
 */
import type { CID } from './cid.ts';
import { MAX_BLOCK_BYTES, v1Text } from './cid.ts';
import type { Net } from './net.ts';
import { Failure, httpFailure, readCapped, request } from './net.ts';
import type { Source, SourceKind } from './types.ts';

export const RAW_BLOCK_TYPE = 'application/vnd.ipld.raw';

/**
 * Trims an origin to a form that can be compared and prefixed to a path.
 * Returns undefined for anything that is not an http(s) URL.
 */
export function cleanOrigin(text: string): string | undefined {
  try {
    const url = new URL(text.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    return url.origin + url.pathname.replace(/\/+$/, '');
  } catch {
    return undefined;
  }
}

/** Cleans a list of origins, dropping bad entries and repeats. */
export function toSources(origins: readonly string[] | undefined, kind: SourceKind): Source[] {
  const seen = new Set<string>();
  const out: Source[] = [];
  for (const text of origins ?? []) {
    const origin = cleanOrigin(text);
    if (!origin || seen.has(origin)) continue;
    seen.add(origin);
    out.push({ origin, kind });
  }
  return out;
}

export function blockUrl(origin: string, cid: string): string {
  return `${origin}/ipfs/${cid}?format=raw`;
}

function gatewayGet(net: Net, origin: string, cid: string, signal: AbortSignal | undefined): Promise<Uint8Array> {
  return request(net, blockUrl(origin, cid), { headers: { Accept: RAW_BLOCK_TYPE } }, signal, async (res, bump) => {
    if (!res.ok) throw httpFailure(res);
    return readCapped(res, MAX_BLOCK_BYTES, bump);
  });
}

function hexToBytes(text: string): Uint8Array | undefined {
  const hex = text.startsWith('0x') ? text.slice(2) : text;
  if (hex.length % 2 !== 0 || /[^0-9a-fA-F]/.test(hex)) return undefined;
  // Digits are 48 to 57. Folding letters to lower case puts a to f at 97 to 102.
  const nibble = (code: number): number => (code <= 57 ? code - 48 : (code | 32) - 87);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = (nibble(hex.charCodeAt(i * 2)) << 4) | nibble(hex.charCodeAt(i * 2 + 1));
  }
  return out;
}

function rpcGet(net: Net, url: string, cid: string, signal: AbortSignal | undefined): Promise<Uint8Array> {
  const init: RequestInit = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'bitswap_v1_get', params: [cid] }),
  };
  return request(net, url, init, signal, async (res, bump) => {
    if (!res.ok) throw httpFailure(res);
    // The block comes back as hex inside JSON, so the reply is a bit over twice the block size.
    const raw = await readCapped(res, MAX_BLOCK_BYTES * 2 + 4096, bump);
    let reply: { result?: unknown; error?: { message?: unknown } } | null;
    try {
      reply = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      throw new Failure('bad-response', 'Sent a reply that is not JSON', res.status);
    }
    const result = reply?.result;
    if (typeof result !== 'string') {
      const said = typeof reply?.error?.message === 'string' ? reply.error.message : 'no block in the reply';
      throw new Failure('rpc-error', `Chain node said: ${said}`, res.status);
    }
    const bytes = hexToBytes(result);
    if (!bytes) throw new Failure('bad-response', 'Sent a block that is not valid hex', res.status);
    if (bytes.length > MAX_BLOCK_BYTES) throw new Failure('too-large', 'Sent more than 2 MiB', res.status);
    return bytes;
  });
}

/** Asks one source for one block. Rejects with a `Failure`. */
export function fetchBlockFrom(net: Net, source: Source, cid: CID, signal: AbortSignal | undefined): Promise<Uint8Array> {
  switch (source.kind) {
    case 'gateway':
      return gatewayGet(net, source.origin, cid.toString(), signal);
    case 'bulletin-gateway':
      return gatewayGet(net, source.origin, v1Text(cid), signal);
    case 'bulletin-rpc':
      return rpcGet(net, source.origin, v1Text(cid), signal);
  }
}
