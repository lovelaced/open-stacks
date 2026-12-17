// Read-only: what the chain's allowed authorizers may still hand out.
import { connect, stringify } from './lib.mjs';
const { client, api } = await connect();
try {
  const entries = await api.query.TransactionStorage.AllowedAuthorizers.getEntries();
  const head = await client.getFinalizedBlock();
  console.log('block', head.number, 'authorizers', entries.length);
  for (const { keyArgs, value } of entries) console.log(keyArgs[0], stringify(value).replace(/\s+/g, ' '));
} finally { client.destroy(); }
