// Spike 6: can an authorization's expiry be pushed out before it lapses, and
// can its allowance be topped up? Both matter for keeping renewals alive.
import { Enum } from 'polkadot-api';
import { authorization, connect, devSigner, stringify, submit } from './lib.mjs';

const { client, api } = await connect();
try {
  const eve = devSigner('//Eve');
  const who = devSigner('//OpenStacks//spike');
  const show = async (label) => {
    const a = await authorization(api, who.address);
    const head = await client.getFinalizedBlock();
    console.log(label, stringify({ block: head.number, expiration: a?.expiration, blocksLeft: a ? a.expiration - head.number : null, extent: a?.extent }).replace(/\s+/g, ' '));
    return a;
  };
  const before = await show('before          ');
  await submit(api.tx.TransactionStorage.refresh_account_authorization({ who: who.address }), eve, 'refresh_account_authorization');
  const refreshed = await show('after refresh   ');
  await submit(api.tx.TransactionStorage.authorize_account({ who: who.address, transactions: 5, bytes: 1024n }), eve, 'authorize_account (+5 tx, +1024 B)');
  const topped = await show('after top-up    ');
  console.log(stringify({
    expiryMovedBy: refreshed.expiration - before.expiration,
    expiryAfterTopUp: topped.expiration - refreshed.expiration,
    allowanceGrewBy: (topped.extent.bytes_allowance - refreshed.extent.bytes_allowance).toString(),
    countersKept: topped.extent.transactions === before.extent.transactions,
  }));
} finally {
  client.destroy();
}
