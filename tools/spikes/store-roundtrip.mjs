// Spike 2: store blocks on Paseo Next Bulletin and read them back by CID.
//
// Stores three blocks from a throwaway dev account:
//   1. a small blob in Bulletin's default format (blake2b-256, raw)
//   2. a directory block from a public domain book on public IPFS (sha2-256, dag-pb)
//   3. a file block from the same book (sha2-256, raw or dag-pb)
// Blocks 2 and 3 must come back under the exact CIDs they have on public IPFS.

import * as dagPB from '@ipld/dag-pb';
import { CID } from 'multiformats/cid';
import {
  BULLETIN_GATEWAY,
  CODEC_DAG_PB,
  CODEC_RAW,
  MH_BLAKE2B_256,
  MH_SHA2_256,
  authorization,
  chainEntry,
  cidFor,
  connect,
  devSigner,
  gatewayRange,
  gatewayRawBlock,
  rpcBlock,
  saveResult,
  sleep,
  storeTx,
  stringify,
  submit,
  summary,
} from './lib.mjs';

// "El Diablo Cojuelo" by Luis Vélez de Guevara (died 1644), from the Project
// Gutenberg Spanish set published by ipfs-shipyard/gutenberg-to-ipfs.
const BOOK_DIR = CID.parse('bafybeihed26taimp56vqnlxexlmxbbofukxh4j2rm7wftvpggmmp3iw2r4');
const PUBLIC_SOURCES = ['https://main2.ezpdpz.net', 'https://ipfs.filebase.io'];
const MAX_BLOCK = 2 * 1024 * 1024;

async function publicBlock(cid) {
  for (const origin of PUBLIC_SOURCES) {
    const got = await gatewayRawBlock(origin, cid);
    console.log(`  ${origin} -> ${got.ok ? `${got.size} bytes` : `failed (${got.status ?? got.error})`} in ${got.ms} ms`);
    if (got.ok) return { bytes: got.bytes, origin, ms: got.ms };
  }
  throw new Error(`no public source returned a valid block for ${cid}`);
}

async function main() {
  const result = { startedAt: new Date().toISOString(), blocks: [] };
  const { client, api } = connect();
  try {
    const [chain, version] = await Promise.all([
      client._request('system_chain', []),
      client._request('state_getRuntimeVersion', []),
    ]);
    result.chain = { chain, specName: version.specName, specVersion: version.specVersion };
    console.log(`Connected: ${chain}, ${version.specName} ${version.specVersion}`);

    const authorizer = devSigner('//Eve');
    const storer = devSigner('//OpenStacks//spike');
    result.accounts = { authorizer: authorizer.address, storer: storer.address };
    console.log(`Authorizer ${authorizer.address}\nStorer     ${storer.address}`);

    console.log('\nFetching two blocks of a public domain book from public IPFS');
    const dir = await publicBlock(BOOK_DIR);
    const dirNode = dagPB.decode(dir.bytes);
    const links = dirNode.Links.map((l) => ({ name: l.Name, cid: l.Hash.toString(), size: l.Tsize }));
    console.log('  directory entries:', links.map((l) => `${l.name} (${l.size})`).join(', '));
    const fileLink = dirNode.Links.find((l) => l.Name === 'index.html') ?? dirNode.Links[0];
    const file = await publicBlock(fileLink.Hash);
    result.source = { dir: BOOK_DIR.toString(), links, fileBlock: fileLink.Hash.toString() };

    const blob = new TextEncoder().encode(`open-stacks stage 0 spike, ${result.startedAt}`);
    const plan = [
      { label: 'default blob', bytes: blob, codec: CODEC_RAW, mh: MH_BLAKE2B_256, nativeCid: null },
      { label: 'book directory', bytes: dir.bytes, codec: CODEC_DAG_PB, mh: MH_SHA2_256, nativeCid: BOOK_DIR },
      { label: 'book file block', bytes: file.bytes, codec: fileLink.Hash.code, mh: MH_SHA2_256, nativeCid: fileLink.Hash },
    ];
    for (const item of plan) {
      if (item.bytes.length > MAX_BLOCK) throw new Error(`${item.label} is larger than one Bulletin block`);
      item.cid = cidFor(item.bytes, item.codec, item.mh);
      if (item.nativeCid && !item.cid.equals(item.nativeCid)) {
        throw new Error(`${item.label}: computed ${item.cid} but public IPFS calls it ${item.nativeCid}`);
      }
    }

    console.log('\nAuthorization');
    const before = await authorization(api, storer.address);
    console.log('  before:', stringify(before));
    result.authorizationBefore = before;
    if (before == null) {
      const tx = api.tx.TransactionStorage.authorize_account({
        who: storer.address,
        transactions: 50,
        bytes: BigInt(8 * 1024 * 1024),
      });
      await submit(tx, authorizer, 'authorize_account');
      result.authorizationAfter = await authorization(api, storer.address);
      console.log('  after:', stringify(result.authorizationAfter));
    }

    console.log('\nStoring');
    for (const item of plan) {
      const sent = await submit(storeTx(api, item.bytes, item.codec, item.mh), storer, `store ${item.label}`);
      item.block = sent.block?.number;
      item.storeSeconds = sent.seconds;
    }

    console.log('\nReading back');
    await sleep(3000);
    for (const item of plan) {
      const entry = await chainEntry(api, item.cid);
      const viaGateway = await gatewayRawBlock(BULLETIN_GATEWAY, item.cid);
      const viaRpc = await rpcBlock(item.cid);
      const range = await gatewayRange(BULLETIN_GATEWAY, CID.createV1(CODEC_RAW, item.cid.multihash), 0, 15);
      const rangeMatches =
        range.ok && Buffer.from(range.bytes).equals(Buffer.from(item.bytes.subarray(0, 16)));
      const row = {
        label: item.label,
        cid: item.cid.toString(),
        size: item.bytes.length,
        storedInBlock: item.block,
        storeSeconds: item.storeSeconds,
        chainEntry: entry,
        gateway: summary(viaGateway),
        rpc: summary(viaRpc),
        gatewayRange: { ...summary(range), matches: rangeMatches },
      };
      result.blocks.push(row);
      console.log(
        `  ${item.label}: ${row.cid}\n` +
          `    chain entry ${entry ? 'present' : 'MISSING'}, ` +
          `gateway ${viaGateway.ok ? 'ok' : 'FAILED'} (${viaGateway.ms} ms), ` +
          `rpc ${viaRpc.ok ? 'ok' : 'FAILED'} (${viaRpc.ms} ms), ` +
          `range ${rangeMatches ? 'ok' : 'FAILED'} (${range.status}, ${range.ms} ms)`,
      );
    }

    result.authorizationEnd = await authorization(api, storer.address);
    result.ok = result.blocks.every((b) => b.chainEntry && b.gateway.ok && b.rpc.ok && b.gatewayRange.matches);
    console.log(`\n${result.ok ? 'All checks passed' : 'Some checks FAILED'}`);
  } finally {
    result.finishedAt = new Date().toISOString();
    saveResult('store-roundtrip', result);
    client.destroy();
  }
  process.exit(result.ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
