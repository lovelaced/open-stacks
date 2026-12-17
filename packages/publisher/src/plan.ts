// Decides what a publish run has to do, from what the index needs and what the
// chain already holds. No network here, so it can be tested on its own.

export interface Needed {
  /** blake2b-256 of the block, hex. This is also the chain's content hash for it. */
  digest: string;
  size: number;
}

export interface Held {
  /** Chain block the data was stored or last renewed in. */
  block: number;
  /** Account that registered automatic renewal, or null when nobody has. */
  renewedBy: string | null;
}

export interface Allowance {
  /** Block after which the allowance no longer counts. */
  expiration: number;
  transactions: number;
  transactionsAllowance: number;
  bytes: bigint;
  bytesAllowance: bigint;
}

export interface ChainState {
  /** The block this state was read at. */
  block: number;
  /** Blocks that stored data is kept for without renewal. */
  retention: number;
  held: Map<string, Held>;
  allowance: Allowance | null;
}

export interface PlanOptions {
  /** Extend the allowance when it has fewer blocks left than this. Default: 10 days. */
  refreshBelow?: number;
  /** Spare transactions and bytes to ask for on top of what the run needs. */
  spareTransactions?: number;
  spareBytes?: number;
}

export interface Plan {
  /** Not on the chain: store, then register renewal. */
  store: Needed[];
  /** On the chain with no renewal registered: register it. */
  register: Needed[];
  /** On the chain and renewing. */
  settled: number;
  /** Stored data that lapses within a day and is not renewing yet. Registration may come too late for these. */
  atRisk: Needed[];
  bytesToStore: number;
  /** Everything the index keeps on the chain. */
  bytesKept: number;
  /** Stores plus renewal registrations. */
  transactions: number;
  /** What to add to the allowance, or null when it already covers the run. */
  topUp: { transactions: number; bytes: bigint } | null;
  /** Whether to extend the allowance's expiry. */
  refresh: boolean;
  /** True when there is nothing to store, register, top up or extend. */
  idle: boolean;
}

export const BLOCKS_PER_DAY = 14_286; // 86,400 s at 6.048 s a block
const DEFAULTS = { refreshBelow: 10 * BLOCKS_PER_DAY, spareTransactions: 16, spareBytes: 1024 * 1024 };

export function planPublish(needed: Needed[], state: ChainState, options: PlanOptions = {}): Plan {
  const { refreshBelow, spareTransactions, spareBytes } = { ...DEFAULTS, ...options };
  const seen = new Set<string>();
  const store: Needed[] = [];
  const register: Needed[] = [];
  const atRisk: Needed[] = [];
  let settled = 0;
  let bytesKept = 0;
  for (const item of needed) {
    if (seen.has(item.digest)) continue;
    seen.add(item.digest);
    bytesKept += item.size;
    const held = state.held.get(item.digest);
    if (!held) store.push(item);
    else if (held.renewedBy === null) {
      register.push(item);
      if (held.block + state.retention - state.block < BLOCKS_PER_DAY) atRisk.push(item);
    } else settled++;
  }
  const bytesToStore = store.reduce((sum, item) => sum + item.size, 0);
  const transactions = store.length * 2 + register.length;

  // Renewals are charged to the allowance when they come due, so it has to cover
  // one more cycle of everything kept, on top of what this run stores.
  const wantTransactions = transactions + spareTransactions;
  const wantBytes = BigInt(bytesToStore) + BigInt(bytesKept) + BigInt(spareBytes);
  const live = state.allowance !== null && state.allowance.expiration > state.block ? state.allowance : null;
  const leftTransactions = live ? live.transactionsAllowance - live.transactions : 0;
  const leftBytes = live ? live.bytesAllowance - live.bytes : 0n;
  const shortTransactions = Math.max(0, wantTransactions - leftTransactions);
  const shortBytes = wantBytes > leftBytes ? wantBytes - leftBytes : 0n;
  const topUp = shortTransactions > 0 || shortBytes > 0n ? { transactions: shortTransactions, bytes: shortBytes } : null;
  // A lapsed or missing allowance is replaced by the top-up, which starts a full period.
  const refresh = live !== null && live.expiration - state.block < refreshBelow;

  return {
    store,
    register,
    settled,
    atRisk,
    bytesToStore,
    bytesKept,
    transactions,
    topUp,
    refresh,
    idle: store.length === 0 && register.length === 0 && topUp === null && !refresh,
  };
}

/**
 * Split stores into groups that fit in one chain block each, keeping the order.
 * Limits are below the chain's own (9 MiB and 512 stores a block) to leave room
 * for other people.
 */
export function waves<T extends { size: number }>(items: T[], maxBytes = 6 * 1024 * 1024, maxCount = 32): T[][] {
  const out: T[][] = [];
  let current: T[] = [];
  let bytes = 0;
  for (const item of items) {
    if (current.length > 0 && (bytes + item.size > maxBytes || current.length >= maxCount)) {
      out.push(current);
      current = [];
      bytes = 0;
    }
    current.push(item);
    bytes += item.size;
  }
  if (current.length > 0) out.push(current);
  return out;
}
