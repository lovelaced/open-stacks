// Spike 4 (read side): resolve a .paseo name to its contenthash and read a text
// record, using nothing but HTTPS JSON-RPC. This is the exact path the site will
// use in the browser to find the current index root.
//
// Usage: node pointer-read.mjs <name.paseo> [text-key]

import { keccak_256 } from '@noble/hashes/sha3';
import { CID } from 'multiformats/cid';

const ETH_RPC = 'https://eth-rpc-paseo-next.polkadot.io';
const CONTENT_RESOLVER = '0x7f74d7cd50f5a834270e2ad395a01b01891ab37d';

const enc = new TextEncoder();
const hex = (bytes) => Buffer.from(bytes).toString('hex');
const unhex = (text) => new Uint8Array(Buffer.from(text.replace(/^0x/, ''), 'hex'));
const word = (n) => BigInt(n).toString(16).padStart(64, '0');
const selector = (signature) => hex(keccak_256(enc.encode(signature)).subarray(0, 4));

export function namehash(name) {
  let node = new Uint8Array(32);
  for (const label of name.split('.').reverse()) {
    const both = new Uint8Array(64);
    both.set(node, 0);
    both.set(keccak_256(enc.encode(label)), 32);
    node = keccak_256(both);
  }
  return node;
}

async function ethCall(to, data) {
  const started = Date.now();
  const res = await fetch(ETH_RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data: '0x' + data }, 'latest'] }),
  });
  const body = await res.json();
  if (body.error) throw new Error(`eth_call failed: ${JSON.stringify(body.error)}`);
  return { bytes: unhex(body.result), ms: Date.now() - started };
}

/** Decode a single ABI `bytes` or `string` return value. */
function dynamic(bytes) {
  if (bytes.length < 64) return new Uint8Array();
  const offset = Number(BigInt('0x' + hex(bytes.subarray(0, 32))));
  const length = Number(BigInt('0x' + hex(bytes.subarray(offset, offset + 32))));
  return bytes.subarray(offset + 32, offset + 32 + length);
}

export async function contenthash(name) {
  const { bytes, ms } = await ethCall(CONTENT_RESOLVER, selector('contenthash(bytes32)') + hex(namehash(name)));
  const value = dynamic(bytes);
  if (value.length === 0) return { cid: null, ms };
  if (value[0] !== 0xe3 || value[1] !== 0x01) throw new Error(`unexpected contenthash prefix 0x${hex(value.subarray(0, 2))}`);
  return { cid: CID.decode(value.subarray(2)), ms };
}

export async function textRecord(name, key) {
  const keyBytes = enc.encode(key);
  const padded = hex(keyBytes).padEnd(Math.ceil(keyBytes.length / 32) * 64, '0');
  const data = selector('text(bytes32,string)') + hex(namehash(name)) + word(64) + word(keyBytes.length) + padded;
  const { bytes, ms } = await ethCall(CONTENT_RESOLVER, data);
  return { value: new TextDecoder().decode(dynamic(bytes)), ms };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const name = process.argv[2] ?? 'open-stacks-spike.paseo';
  const key = process.argv[3] ?? 'index-root';
  console.log(`namehash(${name}) = 0x${hex(namehash(name))}`);
  const content = await contenthash(name);
  console.log(`contenthash -> ${content.cid ?? '(none)'} (${content.ms} ms)`);
  const text = await textRecord(name, key);
  console.log(`text("${key}") -> ${text.value === '' ? '(empty)' : text.value} (${text.ms} ms)`);
}
