// Reads the live chain's capacity figures: block time, retention, the chain-wide
// cap on renewed data and how much of it is in use. Read-only.
import { connect, stringify } from './lib.mjs';

const { client, api } = await connect();
try {
  const head = await client.getFinalizedBlock();
  const back = 2000;
  const oldHash = await client._request('chain_getBlockHash', [head.number - back]);
  const [now, then] = await Promise.all([
    api.query.Timestamp.Now.getValue({ at: head.hash }),
    api.query.Timestamp.Now.getValue({ at: oldHash }),
  ]);
  const blockMs = Number(now - then) / back;
  const retention = await api.query.TransactionStorage.RetentionPeriod.getValue();
  const out = {
    block: head.number,
    blockSeconds: blockMs / 1000,
    retentionBlocks: retention,
    retentionDays: (retention * blockMs) / 86_400_000,
  };
  for (const [pallet, name] of [
    ['DataRenewal', 'MaxPermanentStorageSize'],
    ['TransactionStorage', 'MaxBlockTransactions'],
    ['TransactionStorage', 'MaxTransactionSize'],
    ['TransactionStorage', 'AuthorizationPeriod'],
  ]) {
    try { out[`${pallet}.${name}`] = await api.constants[pallet][name](); } catch (e) { out[`${pallet}.${name}`] = `n/a (${e.message.slice(0, 60)})`; }
  }
  for (const [pallet, name] of [['DataRenewal', 'PermanentStorageUsed'], ['DataRenewal', 'MaxPermanentStorageSize']]) {
    try { out[`storage ${pallet}.${name}`] = await api.query[pallet][name].getValue(); } catch (e) { out[`storage ${pallet}.${name}`] = `n/a (${e.message.slice(0, 60)})`; }
  }
  try {
    const len = await api.constants.System.BlockLength();
    out.blockLength = len;
  } catch (e) { out.blockLength = `n/a (${e.message.slice(0, 60)})`; }
  // How full have recent blocks been? Sum stored bytes over the last 200 blocks.
  let bytes = 0, txs = 0, busiest = 0;
  const sample = 200;
  const hashes = await Promise.all(Array.from({ length: sample }, (_, i) => client._request('chain_getBlockHash', [head.number - i])));
  const lists = await Promise.all(hashes.map((h, i) => api.query.TransactionStorage.Transactions.getValue(head.number - i, { at: head.hash }).catch(() => null)));
  for (const list of lists) {
    if (!list) continue;
    let b = 0;
    for (const t of list) { b += Number(t.size ?? 0); txs++; }
    bytes += b; busiest = Math.max(busiest, b);
  }
  out.recent = { blocks: sample, storedTransactions: txs, storedBytes: bytes, busiestBlockBytes: busiest };
  console.log(stringify(out));
} finally {
  client.destroy();
}
