import { describe, expect, it } from 'vitest';
import { storePage } from '@open-stacks/format';
import type { Ref } from '@open-stacks/format';
import { PageStore } from '../src/index.ts';
import type { BlockSource } from '../src/index.ts';

/** A source holding `count` one-page packs, with hooks to watch and break it. */
function fake(count: number) {
  const pages = Array.from({ length: count }, (_, i) => storePage(new TextEncoder().encode(`page ${i} `.repeat(20))));
  const refs: Ref[] = pages.map((p, i) => [`pack${i}`, 0, p.bytes.length, p.hash]);
  const state = { open: 0, most: 0, calls: 0, failFirst: 0, failAll: false };
  const source: BlockSource = {
    name: 'fake',
    async range(digest) {
      state.calls++;
      state.open++;
      state.most = Math.max(state.most, state.open);
      await new Promise((r) => setTimeout(r, 2));
      state.open--;
      if (state.failAll || state.failFirst-- > 0) throw new Error('connection dropped');
      return pages[Number(digest.slice(4))]!.bytes;
    },
    async block() {
      throw new Error('not used');
    },
  };
  return { refs, state, source };
}

const text = (raw: Uint8Array): string => new TextDecoder().decode(raw);

describe('page store', () => {
  it('never has more requests open than its limit, and still fetches everything', async () => {
    const { refs, state, source } = fake(60);
    const store = new PageStore(source, 1 << 20, 5);
    const got = await Promise.all(refs.map((ref) => store.get(ref, text)));
    expect(got.map((g) => g.slice(0, 7))).toEqual(refs.map((_, i) => `page ${i} `.slice(0, 7)));
    expect(state.most).toBe(5);
    expect(store.stats.fetches).toBe(60);
  });

  it('tries a dropped request once more', async () => {
    const { refs, state, source } = fake(1);
    state.failFirst = 1;
    const store = new PageStore(source);
    expect(await store.get(refs[0]!, text)).toContain('page 0');
    expect(state.calls).toBe(2);
  });

  it('gives up after the second failure and frees the slot', async () => {
    const { refs, state, source } = fake(3);
    const store = new PageStore(source, 1 << 20, 1);
    state.failAll = true;
    await expect(store.get(refs[0]!, text)).rejects.toThrow('connection dropped');
    state.failAll = false;
    expect(await store.get(refs[1]!, text)).toContain('page 1');
    expect(await store.get(refs[0]!, text)).toContain('page 0');
  });

  it('asks once for a page wanted twice at the same time', async () => {
    const { refs, state, source } = fake(1);
    const store = new PageStore(source);
    await Promise.all([store.get(refs[0]!, text), store.get(refs[0]!, text)]);
    expect(state.calls).toBe(1);
  });
});
