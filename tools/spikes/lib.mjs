// Shared helpers for the stage 0 spikes. Everything here talks to the public
// Paseo Next testnet with public dev keys, so nothing in this folder is secret.

import { createClient, Enum } from 'polkadot-api';
import { getWsProvider } from 'polkadot-api/ws';
import { getTxCreator } from 'polkadot-api/tx-creator';
import { sr25519CreateDerive } from '@polkadot-labs/hdkd';
import {
  DEV_PHRASE,
  entropyToMiniSecret,
  mnemonicToEntropy,
  ss58Address,
} from '@polkadot-labs/hdkd-helpers';
import { CID } from 'multiformats/cid';
import * as Digest from 'multiformats/hashes/digest';
import { sha256 } from '@noble/hashes/sha2';
import { blake2b } from '@noble/hashes/blake2b';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BULLETIN_WS = 'wss://paseo-bulletin-next-rpc.polkadot.io';
export const BULLETIN_HTTP = 'https://paseo-bulletin-next-rpc.polkadot.io';
export const BULLETIN_GATEWAY = 'https://paseo-bulletin-next-ipfs.polkadot.io';

export const MH_SHA2_256 = 0x12;
export const MH_BLAKE2B_256 = 0xb220;
export const CODEC_RAW = 0x55;
export const CODEC_DAG_PB = 0x70;

const HASHING_ENUM = { [MH_SHA2_256]: 'Sha2_256', [MH_BLAKE2B_256]: 'Blake2b256' };

export const toHex = (bytes) => '0x' + Buffer.from(bytes).toString('hex');
export const fromHex = (hex) => new Uint8Array(Buffer.from(hex.replace(/^0x/, ''), 'hex'));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function hashFor(mhCode, bytes) {
  if (mhCode === MH_SHA2_256) return sha256(bytes);
  if (mhCode === MH_BLAKE2B_256) return blake2b(bytes, { dkLen: 32 });
  throw new Error(`unsupported multihash code 0x${mhCode.toString(16)}`);
}

export function cidFor(bytes, codec = CODEC_RAW, mhCode = MH_BLAKE2B_256) {
  return CID.createV1(codec, Digest.create(mhCode, hashFor(mhCode, bytes)));
}

/** True when `bytes` hashes to the digest inside `cid`. */
export function matchesCid(bytes, cid) {
  const got = hashFor(cid.multihash.code, bytes);
  return Buffer.from(got).equals(Buffer.from(cid.multihash.digest));
}

/** A signer derived from the well-known dev phrase, for example "//Eve". */
export function devSigner(path) {
  const derive = sr25519CreateDerive(entropyToMiniSecret(mnemonicToEntropy(DEV_PHRASE)));
  const keypair = derive(path);
  return {
    path,
    publicKey: keypair.publicKey,
    address: ss58Address(keypair.publicKey),
    signer: getTxCreator(keypair.publicKey, 'Sr25519', (input) => keypair.sign(input)),
  };
}

export function connect() {
  const client = createClient(getWsProvider(BULLETIN_WS));
  return { client, api: client.getUnsafeApi() };
}

/** Submit a transaction and resolve once it reaches `until` ("inBestBlock" or "finalized"). */
export function submit(tx, account, label, until = 'finalized', txOpts = {}, timeoutMs = 240_000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    let sub;
    const timer = setTimeout(() => {
      sub?.unsubscribe();
      reject(new Error(`${label}: timed out after ${timeoutMs} ms waiting for ${until}`));
    }, timeoutMs);
    sub = tx.createSubmitAndWatch(account.signer, txOpts).subscribe({
      next: (ev) => {
        if (ev.type !== until) return;
        clearTimeout(timer);
        sub.unsubscribe();
        const seconds = ((Date.now() - started) / 1000).toFixed(1);
        if (ev.ok === false) {
          reject(new Error(`${label}: dispatch failed: ${stringify(ev.dispatchError)}`));
          return;
        }
        console.log(`  ${label}: ${until} in block #${ev.block?.number} after ${seconds} s`);
        resolve({ block: ev.block, events: ev.events, seconds: Number(seconds) });
      },
      error: (err) => {
        clearTimeout(timer);
        reject(new Error(`${label}: ${err?.message ?? stringify(err)}`));
      },
    });
  });
}

export function storeTx(api, bytes, codec = CODEC_RAW, mhCode = MH_BLAKE2B_256) {
  if (codec === CODEC_RAW && mhCode === MH_BLAKE2B_256) {
    return api.tx.TransactionStorage.store({ data: bytes });
  }
  return api.tx.TransactionStorage.store_with_cid_config({
    cid: { codec: BigInt(codec), hashing: { type: HASHING_ENUM[mhCode] } },
    data: bytes,
  });
}

export async function authorization(api, address) {
  return api.query.TransactionStorage.Authorizations.getValue(Enum('Account', address));
}

/** The chain's record for a content hash: undefined when the data is not indexed. */
export async function chainEntry(api, cid) {
  return api.query.TransactionStorage.TransactionByContentHash.getValue(toHex(cid.multihash.digest));
}

async function timed(fn) {
  const started = Date.now();
  try {
    const value = await fn();
    return { ...value, ms: Date.now() - started };
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err), ms: Date.now() - started };
  }
}

/** One raw block from an IPFS-style HTTP gateway, checked against the CID. */
export function gatewayRawBlock(origin, cid, { timeoutMs = 20_000 } = {}) {
  return timed(async () => {
    const res = await fetch(`${origin}/ipfs/${cid}?format=raw`, {
      headers: { accept: 'application/vnd.ipld.raw' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, status: res.status };
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { ok: matchesCid(bytes, cid), status: res.status, size: bytes.length, bytes };
  });
}

/** A byte range of the content behind a CID from an IPFS-style HTTP gateway. */
export function gatewayRange(origin, cid, first, last, { timeoutMs = 20_000 } = {}) {
  return timed(async () => {
    const res = await fetch(`${origin}/ipfs/${cid}`, {
      headers: { range: `bytes=${first}-${last}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const bytes = new Uint8Array(await res.arrayBuffer());
    return {
      ok: res.status === 206,
      status: res.status,
      size: bytes.length,
      contentRange: res.headers.get('content-range'),
      cors: res.headers.get('access-control-allow-origin'),
      bytes,
    };
  });
}

/** One block from a Bulletin node over plain HTTPS JSON-RPC, checked against the CID. */
export function rpcBlock(cid, { timeoutMs = 20_000 } = {}) {
  return timed(async () => {
    const res = await fetch(BULLETIN_HTTP, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'bitswap_v1_get', params: [cid.toString()] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await res.json();
    if (body.error) return { ok: false, status: res.status, rpcError: body.error };
    const bytes = fromHex(body.result);
    return { ok: matchesCid(bytes, cid), status: res.status, size: bytes.length, bytes };
  });
}

/** Drop byte payloads so a result object can be printed and saved. */
export function summary(result) {
  const { bytes, ...rest } = result;
  return rest;
}

export function stringify(value) {
  return JSON.stringify(
    value,
    (_k, v) => {
      if (typeof v === 'bigint') return v.toString();
      if (v instanceof Uint8Array) return toHex(v);
      return v;
    },
    2,
  );
}

export function saveResult(name, value) {
  const dir = join(dirname(fileURLToPath(import.meta.url)), 'out');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.json`);
  writeFileSync(file, stringify(value) + '\n');
  console.log(`\nSaved ${file}`);
}
