// node packages/publisher/src/cli.ts [--dir out] [--dry-run] [--no-pointer] [--no-follow]
//
// Numbers the built root after the one the site's name points at, stores the
// index on Paseo Next Bulletin, sets it to renew, reads it back, and then points
// the name at it. Exits with 1 when anything is left undone.
//
// --dry-run changes nothing on the chain. It still renumbers root.json in the
// build folder, so the root it reports is the one a real run would publish.

import { resolve } from 'node:path';
import { follow } from './follow.ts';
import { setPointer } from './pointer.ts';
import { publish, retire } from './publish.ts';

const args = process.argv.slice(2);
const option = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
};
const log = (line: string): void => console.log(line);

if (!args.includes('--no-follow')) {
  await follow({
    dir: resolve(option('dir', 'out')),
    gateway: option('gateway', 'https://paseo-bulletin-next-ipfs.polkadot.io'),
    rpc: option('rpc', 'https://paseo-bulletin-next-rpc.polkadot.io'),
    log,
  });
}

const report = await publish({
  dir: resolve(option('dir', 'out')),
  ws: option('ws', 'wss://paseo-bulletin-next-rpc.polkadot.io'),
  gateway: option('gateway', 'https://paseo-bulletin-next-ipfs.polkadot.io'),
  rpc: option('rpc', 'https://paseo-bulletin-next-rpc.polkadot.io'),
  storer: option('storer', '//OpenStacks//index'),
  authorizer: option('authorizer', '//Eve'),
  dryRun: args.includes('--dry-run'),
  log,
});

const dryRun = args.includes('--dry-run');
let pointerFailed = false;
let pointsHere = false;
if (!dryRun && !args.includes('--no-pointer') && report.failures.length === 0 && report.readBack?.rpc) {
  try {
    const pointer = await setPointer(report.rootCid, { log });
    pointsHere = true;
    log(pointer.changed ? `the name now points at ${pointer.after}` : 'the name already points at this root');
  } catch (error) {
    pointerFailed = true;
    log(`pointer: ${(error as Error).message}`);
  }
}

// Old versions are only let go once the name has moved on from them.
if (pointsHere || dryRun) {
  const cleanup = await retire({ dir: resolve(option('dir', 'out')), ws: option('ws', 'wss://paseo-bulletin-next-rpc.polkadot.io'), storer: option('storer', '//OpenStacks//index'), dryRun, log });
  report.failures.push(...cleanup.failures.map((f) => `cleanup: ${f}`));
}

for (const failure of report.failures) log(`PROBLEM: ${failure}`);
log(`done in ${report.seconds.toFixed(0)} s: stored ${report.stored} blocks (${report.storedBytes} bytes), set ${report.registered} to renew`);
process.exit(report.failures.length > 0 || pointerFailed ? 1 : 0);
