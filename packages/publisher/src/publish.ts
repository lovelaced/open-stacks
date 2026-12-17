// One publish run. Safe to run again at any time: it looks at what the chain
// holds, does only what is missing, and checks the result by reading it back the
// way a browser would.

import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { blake2b256, packCid, packDigest, toHex } from '@open-stacks/format';
import { GatewaySource, RpcSource, StacksIndex } from '@open-stacks/reader';
import type { Account } from './chain.ts';
import { Chain, devAccount } from './chain.ts';
import { BLOCKS_PER_DAY, planPublish, waves } from './plan.ts';
import type { ChainState, Needed, Plan } from './plan.ts';

export interface PublishOptions {
  /** Build output: packs/, packs.txt, root.json. */
  dir: string;
  ws: string;
  /** IPFS gateway of the same chain, for reading back. */
  gateway: string;
  /** HTTPS JSON-RPC endpoint of the same chain, for reading back. */
  rpc: string;
  /** Development key that stores the data. */
  storer: string;
  /** Development key allowed to hand out storage allowances. */
  authorizer: string;
  /** Only report what would be done. */
  dryRun?: boolean;
  /** Passes over the plan before giving up. */
  rounds?: number;
  log?: (line: string) => void;
}

export interface PublishReport {
  rootCid: string;
  blocks: number;
  bytes: number;
  stored: number;
  storedBytes: number;
  registered: number;
  toppedUp: boolean;
  refreshed: boolean;
  /** Blocks until the storage allowance lapses, as of the end of the run. */
  allowanceBlocksLeft: number | null;
  /** True when every block is on the finalized chain and set to renew. */
  settled: boolean;
  readBack: { gateway: boolean; rpc: boolean; entries: number } | null;
  failures: string[];
  seconds: number;
}

/** The blocks a build needs on the chain: every pack, then the root. */
export function neededBlocks(dir: string): { needed: Needed[]; rootCid: string; rootDigest: string } {
  const root = new Uint8Array(readFileSync(join(dir, 'root.json')));
  const rootDigest = packDigest(root);
  const needed: Needed[] = readFileSync(join(dir, 'packs.txt'), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((digest) => ({ digest, size: statSync(join(dir, 'packs', digest)).size }));
  needed.push({ digest: rootDigest, size: root.length });
  return { needed, rootCid: packCid(rootDigest), rootDigest };
}

function load(dir: string, item: Needed, rootDigest: string): Uint8Array {
  const bytes = new Uint8Array(readFileSync(item.digest === rootDigest ? join(dir, 'root.json') : join(dir, 'packs', item.digest)));
  if (toHex(blake2b256(bytes)) !== item.digest) throw new Error(`${item.digest} on disk does not match its name`);
  return bytes;
}

async function readState(chain: Chain, needed: Needed[], storer: Account, at: 'best' | 'finalized'): Promise<ChainState> {
  const [block, retention, held, allowance] = await Promise.all([
    chain.head(at),
    chain.retention(),
    chain.held(needed.map((n) => n.digest), at),
    chain.allowance(storer.address, at),
  ]);
  return { block, retention, held, allowance };
}

function describePlan(plan: Plan): string {
  const parts = [
    `${plan.store.length} to store (${plan.bytesToStore} bytes)`,
    `${plan.register.length} to set renewing`,
    `${plan.settled} already settled`,
  ];
  if (plan.topUp) parts.push(`allowance short by ${plan.topUp.transactions} transactions and ${plan.topUp.bytes} bytes`);
  if (plan.refresh) parts.push('allowance due for an extension');
  return parts.join(', ');
}

/** Send every transaction of a group at once with consecutive nonces. Returns the highest block and what failed. */
async function sendGroup(
  chain: Chain,
  account: Account,
  items: { label: string; tx: unknown }[],
): Promise<{ block: number; failed: string[]; ok: number }> {
  const nonce = await chain.nextNonce(account.address);
  const results = await Promise.allSettled(items.map((item, i) => chain.send(item.tx, account, item.label, { nonce: nonce + i })));
  let block = 0;
  let ok = 0;
  const failed: string[] = [];
  for (const result of results) {
    if (result.status === 'fulfilled') {
      ok++;
      block = Math.max(block, result.value.block);
    } else failed.push(String(result.reason?.message ?? result.reason));
  }
  return { block, failed, ok };
}

export async function publish(options: PublishOptions): Promise<PublishReport> {
  const log = options.log ?? (() => undefined);
  const started = Date.now();
  const { needed, rootCid, rootDigest } = neededBlocks(options.dir);
  const storer = devAccount(options.storer);
  const authorizer = devAccount(options.authorizer);
  const report: PublishReport = {
    rootCid,
    blocks: needed.length,
    bytes: needed.reduce((sum, n) => sum + n.size, 0),
    stored: 0,
    storedBytes: 0,
    registered: 0,
    toppedUp: false,
    refreshed: false,
    allowanceBlocksLeft: null,
    settled: false,
    readBack: null,
    failures: [],
    seconds: 0,
  };
  log(`root ${rootCid}: ${report.blocks} blocks, ${report.bytes} bytes; storing as ${storer.address} (${storer.path})`);

  const chain = Chain.connect(options.ws);
  try {
    let lastBlock = 0;
    const rounds = options.rounds ?? 4;
    for (let round = 1; round <= rounds; round++) {
      const state = await readState(chain, needed, storer, 'best');
      const plan = planPublish(needed, state);
      log(`round ${round} at block ${state.block}: ${describePlan(plan)}`);
      for (const item of plan.atRisk) log(`  warning: ${item.digest} lapses within a day and was not renewing`);
      if (plan.idle) break;
      if (options.dryRun) {
        log('dry run: nothing sent');
        report.seconds = (Date.now() - started) / 1000;
        return report;
      }
      if (round === rounds) {
        report.failures.push(`still not settled after ${rounds - 1} passes`);
        break;
      }

      if (plan.topUp) {
        const sent = await chain.send(chain.authorizeTx(storer.address, plan.topUp.transactions, plan.topUp.bytes), authorizer, 'top up allowance');
        log(`  allowance topped up in block ${sent.block} (${sent.seconds.toFixed(1)} s)`);
        report.toppedUp = true;
        lastBlock = Math.max(lastBlock, sent.block);
      }
      if (plan.refresh) {
        const sent = await chain.send(chain.refreshTx(storer.address), authorizer, 'extend allowance');
        log(`  allowance extended in block ${sent.block} (${sent.seconds.toFixed(1)} s)`);
        report.refreshed = true;
        lastBlock = Math.max(lastBlock, sent.block);
      }

      const storedNow: Needed[] = [];
      for (const [i, group] of waves(plan.store).entries()) {
        const sent = await sendGroup(
          chain,
          storer,
          group.map((item) => ({ label: `store ${item.digest.slice(0, 12)}`, tx: chain.storeTx(load(options.dir, item, rootDigest)) })),
        );
        const bytes = group.reduce((sum, item) => sum + item.size, 0);
        log(`  stored group ${i + 1}: ${sent.ok} of ${group.length} blocks, ${bytes} bytes, up to block ${sent.block}`);
        for (const failure of sent.failed) log(`    failed: ${failure}`);
        lastBlock = Math.max(lastBlock, sent.block);
        if (sent.failed.length > 0) break; // later nonces are stuck behind the failure; plan again
        storedNow.push(...group);
        report.stored += group.length;
        report.storedBytes += bytes;
      }

      // Renewal can only be registered for data the chain already lists.
      const toRegister = [...storedNow, ...plan.register];
      if (toRegister.length > 0) {
        if (storedNow.length > 0) await chain.finalizedPast(lastBlock);
        for (const group of waves(toRegister.map((item) => ({ ...item, size: 1 })), 64, 64)) {
          const sent = await sendGroup(
            chain,
            storer,
            group.map((item) => ({ label: `renewal for ${item.digest.slice(0, 12)}`, tx: chain.registerRenewalTx(item.digest) })),
          );
          log(`  set ${sent.ok} of ${group.length} blocks to renew, up to block ${sent.block}`);
          for (const failure of sent.failed) log(`    failed: ${failure}`);
          lastBlock = Math.max(lastBlock, sent.block);
          report.registered += sent.ok;
          if (sent.failed.length > 0) break;
        }
      }
    }

    // The verdict comes from the finalized chain, not from what was sent.
    if (lastBlock > 0) await chain.finalizedPast(lastBlock);
    const final = await readState(chain, needed, storer, 'finalized');
    const after = planPublish(needed, final);
    report.settled = after.store.length === 0 && after.register.length === 0;
    if (!report.settled) report.failures.push(`${after.store.length} blocks missing and ${after.register.length} not renewing on the finalized chain`);
    report.allowanceBlocksLeft = final.allowance ? final.allowance.expiration - final.block : null;
    if (report.allowanceBlocksLeft === null) report.failures.push('the storing account has no storage allowance, so nothing will renew');
    else if (report.allowanceBlocksLeft < 5 * BLOCKS_PER_DAY) report.failures.push(`the storage allowance lapses in ${(report.allowanceBlocksLeft / BLOCKS_PER_DAY).toFixed(1)} days`);
    log(`finalized block ${final.block}: ${after.settled} of ${needed.length} blocks stored and renewing; allowance has ${report.allowanceBlocksLeft ?? 0} blocks left`);
  } finally {
    chain.close();
  }

  if (report.settled) {
    // Read it back as a visitor's browser would, through both routes.
    const readBack = { gateway: false, rpc: false, entries: 0 };
    for (const [name, source] of [
      ['gateway', new GatewaySource(options.gateway)],
      ['rpc', new RpcSource(options.rpc)],
    ] as const) {
      try {
        const index = await StacksIndex.open(source, rootCid);
        await index.warmup();
        const first = await index.search('', { limit: 5 });
        if (first.hits.length === 0 && index.docCount > 0) throw new Error('no entries came back');
        readBack[name] = true;
        readBack.entries = index.docCount;
        log(`read back through the ${name}: ${index.docCount} entries, first is "${first.hits[0]?.record.title ?? ''}"`);
      } catch (error) {
        report.failures.push(`reading back through the ${name} failed: ${(error as Error).message}`);
      }
    }
    report.readBack = readBack;
  }

  report.seconds = (Date.now() - started) / 1000;
  writeFileSync(join(options.dir, 'publish-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

export interface RetireReport {
  /** Blocks the account renews that the current index does not use. */
  unused: number;
  cancelled: number;
  /** Unused blocks whose first renewal has not happened yet. The chain only lets them go after it has. */
  waiting: number;
  failures: string[];
}

/**
 * Stop renewing blocks that the current index no longer uses, so old versions
 * drain away instead of piling up. Run it only after the name points at the new
 * root. A block can be let go once its first renewal has happened, which is 14
 * days after it was stored, so this catches up over later runs.
 */
export async function retire(options: Pick<PublishOptions, 'dir' | 'ws' | 'storer' | 'dryRun' | 'log'>): Promise<RetireReport> {
  const log = options.log ?? (() => undefined);
  const { needed } = neededBlocks(options.dir);
  const wanted = new Set(needed.map((n) => n.digest));
  const storer = devAccount(options.storer);
  const report: RetireReport = { unused: 0, cancelled: 0, waiting: 0, failures: [] };
  const chain = Chain.connect(options.ws);
  try {
    const unused = (await chain.renewalsOf(storer.address, 'finalized')).filter((r) => !wanted.has(r.digest));
    const ready = unused.filter((r) => !r.prepaid);
    report.unused = unused.length;
    report.waiting = unused.length - ready.length;
    if (options.dryRun || ready.length === 0) {
      log(`cleanup: ${unused.length} unused blocks renewing, ${ready.length} can be let go now, ${report.waiting} must wait for their first renewal`);
      return report;
    }
    for (const group of waves(ready.map((r) => ({ ...r, size: 1 })), 64, 64)) {
      const sent = await sendGroup(
        chain,
        storer,
        group.map((r) => ({ label: `stop renewing ${r.digest.slice(0, 12)}`, tx: chain.cancelRenewalTx(r.digest) })),
      );
      report.cancelled += sent.ok;
      report.failures.push(...sent.failed);
      if (sent.failed.length > 0) break;
    }
    log(`cleanup: stopped renewing ${report.cancelled} of ${ready.length} unused blocks, ${report.waiting} must wait for their first renewal`);
    return report;
  } finally {
    chain.close();
  }
}
