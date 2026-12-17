// Spikes 3 and 5: how to store many blocks quickly, and how to keep them alive.
//
//   A. Two stores inside one Utility.batch_all: are both blocks retrievable?
//   B. Three stores sent at once with explicit nonces: do they land in one chain block?
//   C. Renewal: enable_auto_renew, renew and force_renew on blocks this account stored.
//
// Each part records what happened, including errors, and the script keeps going.

import { existsSync, readFileSync } from 'node:fs';
import { CID } from 'multiformats/cid';
import {
  authorization,
  chainEntry,
  cidFor,
  connect,
  devSigner,
  rpcBlock,
  saveResult,
  sleep,
  storeTx,
  stringify,
  submit,
  summary,
  toHex,
} from './lib.mjs';

const stamp = new Date().toISOString();
const blob = (name) => new TextEncoder().encode(`open-stacks stage 0 spike, ${name}, ${stamp}`);

async function attempt(label, fn) {
  try {
    const value = await fn();
    return { ok: true, ...value };
  } catch (err) {
    console.log(`  ${label}: FAILED: ${err?.message ?? err}`);
    return { ok: false, error: err?.message ?? String(err) };
  }
}

async function readBack(api, bytes) {
  const cid = cidFor(bytes);
  const entry = await chainEntry(api, cid);
  const rpc = await rpcBlock(cid);
  return { cid: cid.toString(), chainEntry: entry, rpc: summary(rpc) };
}

async function main() {
  const result = { startedAt: stamp };
  const { client, api } = connect();
  const storer = devSigner('//OpenStacks//spike');
  try {
    result.authorizationStart = await authorization(api, storer.address);

    console.log('A. Two stores in one batch');
    const a1 = blob('batch one');
    const a2 = blob('batch two');
    result.batch = await attempt('batch', async () => {
      const tx = api.tx.Utility.batch_all({
        calls: [storeTx(api, a1).decodedCall, storeTx(api, a2).decodedCall],
      });
      const sent = await submit(tx, storer, 'batch_all of two stores');
      await sleep(3000);
      const first = await readBack(api, a1);
      const second = await readBack(api, a2);
      console.log(
        `  first: chain ${first.chainEntry ? 'present' : 'MISSING'}, rpc ${first.rpc.ok ? 'ok' : 'FAILED'}; ` +
          `second: chain ${second.chainEntry ? 'present' : 'MISSING'}, rpc ${second.rpc.ok ? 'ok' : 'FAILED'}`,
      );
      return { block: sent.block?.number, seconds: sent.seconds, first, second };
    });

    console.log('\nB. Three stores sent at once with explicit nonces');
    const many = [blob('nonce one'), blob('nonce two'), blob('nonce three')];
    result.explicitNonces = await attempt('explicit nonces', async () => {
      const nonce = await client._request('system_accountNextIndex', [storer.address]);
      const started = Date.now();
      const sent = await Promise.all(
        many.map((bytes, i) =>
          submit(storeTx(api, bytes), storer, `store with nonce ${nonce + i}`, 'inBestBlock', { nonce: nonce + i }),
        ),
      );
      const seconds = (Date.now() - started) / 1000;
      const blocks = sent.map((s) => s.block?.number);
      console.log(`  landed in blocks ${blocks.join(', ')} after ${seconds.toFixed(1)} s`);
      await sleep(15000);
      const reads = [];
      for (const bytes of many) reads.push(await readBack(api, bytes));
      console.log(`  retrievable: ${reads.map((r) => (r.chainEntry && r.rpc.ok ? 'yes' : 'NO')).join(', ')}`);
      return { startNonce: nonce, blocks, seconds, reads };
    });

    console.log('\nC. Renewal');
    const hashOf = (bytes) => toHex(cidFor(bytes).multihash.digest);
    const renewals = (hash) => api.query.DataRenewal.Renewals.getValue(hash);

    result.enableAutoRenew = await attempt('enable_auto_renew', async () => {
      const hash = hashOf(many[0]);
      const sent = await submit(api.tx.DataRenewal.enable_auto_renew({ content_hash: hash }), storer, 'enable_auto_renew');
      const registration = await renewals(hash);
      console.log('  registration:', stringify(registration));
      return { contentHash: hash, block: sent.block?.number, registration };
    });

    result.renewOnce = await attempt('renew', async () => {
      const hash = hashOf(many[1]);
      const tx = api.tx.DataRenewal.renew({ entry: { type: 'ContentHash', value: hash } });
      const sent = await submit(tx, storer, 'renew (one-shot, scheduled)');
      const registration = await renewals(hash);
      console.log('  registration:', stringify(registration));
      return { contentHash: hash, block: sent.block?.number, registration };
    });

    result.forceRenew = await attempt('force_renew', async () => {
      const cid = cidFor(many[2]);
      const hash = toHex(cid.multihash.digest);
      const before = await chainEntry(api, cid);
      const tx = api.tx.DataRenewal.force_renew({ entry: { type: 'ContentHash', value: hash } });
      const sent = await submit(tx, storer, 'force_renew (immediate)');
      const after = await chainEntry(api, cid);
      console.log(`  chain entry moved from ${stringify(before)} to ${stringify(after)}`);
      return { contentHash: hash, block: sent.block?.number, before, after };
    });

    // The blob from the first spike, if it is still around, gets auto-renew too so
    // there is something to look at when its retention period ends.
    const earlier = new URL('./out/store-roundtrip.json', import.meta.url);
    if (existsSync(earlier)) {
      const first = JSON.parse(readFileSync(earlier, 'utf8')).blocks?.[0];
      if (first?.cid) {
        result.earlierBlob = await attempt('enable_auto_renew on earlier blob', async () => {
          const hash = toHex(CID.parse(first.cid).multihash.digest);
          const sent = await submit(api.tx.DataRenewal.enable_auto_renew({ content_hash: hash }), storer, 'enable_auto_renew (earlier blob)');
          return { cid: first.cid, block: sent.block?.number, registration: await renewals(hash) };
        });
      }
    }

    result.authorizationEnd = await authorization(api, storer.address);
    console.log('\nAuthorization at the end:', stringify(result.authorizationEnd));
  } finally {
    result.finishedAt = new Date().toISOString();
    saveResult('renew-and-batch', result);
    client.destroy();
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
