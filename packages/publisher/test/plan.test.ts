import { describe, expect, it } from 'vitest';
import { BLOCKS_PER_DAY, planPublish, waves } from '../src/plan.ts';
import type { Allowance, ChainState, Held, Needed } from '../src/plan.ts';

const needed: Needed[] = [
  { digest: 'aa', size: 500_000 },
  { digest: 'bb', size: 400_000 },
  { digest: 'cc', size: 2_000 },
];
const RETENTION = 201_600;
const roomy: Allowance = { expiration: 1_000_000 + RETENTION, transactions: 0, transactionsAllowance: 1000, bytes: 0n, bytesAllowance: 100_000_000n };

function state(held: Record<string, Held>, allowance: Allowance | null = roomy, block = 1_000_000): ChainState {
  return { block, retention: RETENTION, held: new Map(Object.entries(held)), allowance };
}

describe('publish plan', () => {
  it('stores everything on an empty chain and asks for an allowance when there is none', () => {
    const plan = planPublish(needed, state({}, null));
    expect(plan.store).toEqual(needed);
    expect(plan.register).toEqual([]);
    expect(plan.bytesToStore).toBe(902_000);
    expect(plan.transactions).toBe(6); // three stores, three registrations
    expect(plan.topUp).toEqual({ transactions: 6 + 16, bytes: BigInt(902_000 + 902_000 + 1024 * 1024) });
    expect(plan.refresh).toBe(false);
    expect(plan.idle).toBe(false);
  });

  it('does nothing when every block is stored and renewing', () => {
    const held = Object.fromEntries(needed.map((n) => [n.digest, { block: 999_000, renewedBy: 'me' }]));
    const plan = planPublish(needed, state(held));
    expect(plan.idle).toBe(true);
    expect(plan.settled).toBe(3);
    expect(plan.topUp).toBeNull();
  });

  it('stores only what is missing and registers what is stored but not renewing', () => {
    const plan = planPublish(needed, state({ aa: { block: 999_000, renewedBy: 'me' }, bb: { block: 999_000, renewedBy: null } }));
    expect(plan.store.map((n) => n.digest)).toEqual(['cc']);
    expect(plan.register.map((n) => n.digest)).toEqual(['bb']);
    expect(plan.settled).toBe(1);
    expect(plan.atRisk).toEqual([]);
  });

  it('flags stored data that lapses within a day and is not renewing', () => {
    const almostGone = 1_000_000 - RETENTION + 1000;
    const plan = planPublish(needed, state({ aa: { block: almostGone, renewedBy: null }, bb: { block: almostGone, renewedBy: 'someone' } }));
    expect(plan.atRisk.map((n) => n.digest)).toEqual(['aa']);
  });

  it('tops up exactly the shortfall', () => {
    const tight: Allowance = { ...roomy, transactions: 990, bytes: 99_000_000n };
    const plan = planPublish(needed, state({}, tight));
    expect(plan.topUp).toEqual({ transactions: 22 - 10, bytes: BigInt(902_000 * 2 + 1024 * 1024) - 1_000_000n });
  });

  it('treats a lapsed allowance as none, and does not try to extend it', () => {
    const lapsed: Allowance = { ...roomy, expiration: 999_999 };
    const plan = planPublish(needed, state({}, lapsed));
    expect(plan.topUp?.transactions).toBe(22);
    expect(plan.refresh).toBe(false);
  });

  it('extends an allowance with under ten days left, even when nothing else is due', () => {
    const held = Object.fromEntries(needed.map((n) => [n.digest, { block: 999_000, renewedBy: 'me' }]));
    const soon: Allowance = { ...roomy, expiration: 1_000_000 + 9 * BLOCKS_PER_DAY };
    const later: Allowance = { ...roomy, expiration: 1_000_000 + 11 * BLOCKS_PER_DAY };
    expect(planPublish(needed, state(held, soon)).refresh).toBe(true);
    expect(planPublish(needed, state(held, soon)).idle).toBe(false);
    expect(planPublish(needed, state(held, later)).refresh).toBe(false);
  });

  it('keeps room in the allowance for the next renewal of everything kept', () => {
    const held = Object.fromEntries(needed.map((n) => [n.digest, { block: 999_000, renewedBy: 'me' }]));
    const used: Allowance = { ...roomy, bytes: roomy.bytesAllowance - 1000n };
    expect(planPublish(needed, state(held, used)).topUp?.bytes).toBe(BigInt(902_000 + 1024 * 1024) - 1000n);
  });

  it('counts a block listed twice once', () => {
    const plan = planPublish([...needed, needed[0]!], state({}));
    expect(plan.store.length).toBe(3);
    expect(plan.bytesKept).toBe(902_000);
  });
});

describe('waves', () => {
  it('fills each group up to the byte and count limits, in order', () => {
    const items = [5, 5, 5, 9, 1, 1, 1, 1].map((size, i) => ({ size, i }));
    expect(waves(items, 10, 3).map((g) => g.map((x) => x.i))).toEqual([[0, 1], [2], [3, 4], [5, 6, 7]]);
  });

  it('gives an oversized item a group to itself', () => {
    expect(waves([{ size: 50 }, { size: 1 }], 10, 3).map((g) => g.length)).toEqual([1, 1]);
    expect(waves([], 10, 3)).toEqual([]);
  });
});
