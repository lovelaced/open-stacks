// Finds the current index root: a text record on the site's own .paseo name,
// read with one HTTPS call to the chain's Ethereum-style RPC. The value is only
// a hint about which root is newest. The root block itself is checked against
// its CID when it is fetched.

import { keccak_256 } from '@noble/hashes/sha3';
import { fromHex, toHex } from '@open-stacks/format';
import type { FetchLike } from './source.ts';

export interface PointerConfig {
  /** Ethereum-style JSON-RPC endpoint of the chain that holds the names. */
  rpc: string;
  /** Address of the resolver contract that stores text records. */
  resolver: string;
  /** Full name, for example "open-stacks.paseo". */
  name: string;
  /** Text record key. */
  key: string;
}

export const PASEO_NEXT_POINTER: PointerConfig = {
  rpc: 'https://eth-rpc-paseo-next.polkadot.io',
  resolver: '0x7f74d7cd50f5a834270e2ad395a01b01891ab37d',
  name: 'open-stacks.paseo',
  key: 'index-root',
};

/** Where the Bulletin chain's blocks can be read on Paseo Next. */
export const PASEO_NEXT_BULLETIN = {
  gateway: 'https://paseo-bulletin-next-ipfs.polkadot.io',
  rpc: 'https://paseo-bulletin-next-rpc.polkadot.io',
};

const encoder = new TextEncoder();
const word = (n: number): string => n.toString(16).padStart(64, '0');
const selector = (signature: string): string => toHex(keccak_256(encoder.encode(signature)).subarray(0, 4));

/** The name service's id for a name: labels hashed right to left, as in ENS. */
export function namehash(name: string): Uint8Array {
  let node: Uint8Array = new Uint8Array(32);
  if (name === '') return node;
  for (const label of name.split('.').reverse()) {
    const both = new Uint8Array(64);
    both.set(node, 0);
    both.set(keccak_256(encoder.encode(label)), 32);
    node = keccak_256(both);
  }
  return node;
}

/** Call data for `text(bytes32 node, string key)`. */
export function textCallData(name: string, key: string): string {
  const keyBytes = encoder.encode(key);
  const padded = toHex(keyBytes).padEnd(Math.ceil(keyBytes.length / 32) * 64, '0');
  return `0x${selector('text(bytes32,string)')}${toHex(namehash(name))}${word(64)}${word(keyBytes.length)}${padded}`;
}

/** Decode a single returned `string`. Anything malformed reads as empty. */
export function decodeString(result: string): string {
  const bytes = fromHex(result.replace(/^0x/, ''));
  if (bytes.length < 64) return '';
  const offset = Number(BigInt(`0x${toHex(bytes.subarray(0, 32))}`));
  if (offset + 32 > bytes.length) return '';
  const length = Number(BigInt(`0x${toHex(bytes.subarray(offset, offset + 32))}`));
  if (offset + 32 + length > bytes.length) return '';
  return new TextDecoder().decode(bytes.subarray(offset + 32, offset + 32 + length));
}

/** The record's value, or null when it is not set. Throws when the endpoint cannot be reached. */
export async function readPointer(
  config: PointerConfig = PASEO_NEXT_POINTER,
  fetchFn: FetchLike = (input, init) => fetch(input, init),
  signal?: AbortSignal,
): Promise<string | null> {
  const res = await fetchFn(config.rpc, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_call',
      params: [{ to: config.resolver, data: textCallData(config.name, config.key) }, 'latest'],
    }),
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) throw new Error(`name lookup answered ${res.status}`);
  const body = (await res.json()) as { result?: unknown; error?: { message?: string } };
  if (body.error || typeof body.result !== 'string') throw new Error(`name lookup failed: ${body.error?.message ?? 'no result'}`);
  const value = decodeString(body.result).trim();
  return value === '' ? null : value;
}
