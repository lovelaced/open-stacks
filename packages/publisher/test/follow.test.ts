import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeRoot, emptyRoot, encodeRoot, packCid, packDigest, rootAfter } from '@open-stacks/format';
import type { RootManifest } from '@open-stacks/format';
import { follow } from '../src/follow.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const cidOf = (root: RootManifest): string => packCid(packDigest(encodeRoot(root)));

/** A build folder holding just a root, as the builder leaves it. */
function folder(root: RootManifest): string {
  const dir = mkdtempSync(join(tmpdir(), 'open-stacks-follow-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'root.json'), encodeRoot(root));
  writeFileSync(join(dir, 'root.cid'), `${cidOf(root)}\n`);
  return dir;
}

const onDisk = (dir: string): { root: RootManifest; cid: string; named: string } => {
  const bytes = new Uint8Array(readFileSync(join(dir, 'root.json')));
  return { root: decodeRoot(bytes), cid: packCid(packDigest(bytes)), named: readFileSync(join(dir, 'root.cid'), 'utf8').trim() };
};

const built = (builtAt: string): RootManifest => ({ ...emptyRoot(builtAt), sequence: 1 });
const never = async (): Promise<RootManifest> => {
  throw new Error('the published root should not be read');
};

describe('follow', () => {
  it('leaves the first root alone when the name points at nothing', async () => {
    const root = built('2026-12-01T00:00:00Z');
    const dir = folder(root);
    const result = await follow({ dir, pointer: async () => null, published: never });
    expect(result).toEqual({ published: null, before: cidOf(root), after: cidOf(root), outcome: 'first' });
    expect(onDisk(dir).cid).toBe(cidOf(root));
  });

  it('does nothing when the name already points at this root', async () => {
    const root = built('2026-12-01T00:00:00Z');
    const dir = folder(root);
    const result = await follow({ dir, pointer: async () => cidOf(root), published: never });
    expect(result.outcome).toBe('same');
    expect(onDisk(dir).cid).toBe(cidOf(root));
  });

  it('numbers a new root after the published one and names it as replaced', async () => {
    const published = rootAfter(built('2026-12-01T00:00:00Z'), { cid: 'bafolder', sequence: 6 });
    const fresh = built('2026-12-05T00:00:00Z');
    const dir = folder(fresh);
    const result = await follow({ dir, pointer: async () => cidOf(published), published: async () => published });
    const now = onDisk(dir);
    expect(result).toEqual({ published: cidOf(published), before: cidOf(fresh), after: now.cid, outcome: 'follows' });
    expect(now.named).toBe(now.cid);
    expect(now.root).toEqual({ ...fresh, sequence: 8, previous: cidOf(published) });
    // Keys stay in the order every root is written in.
    expect(Object.keys(now.root)).toEqual(['type', 'format', 'encoder', 'sequence', 'builtAt', 'previous', 'docCount', 'collections', 'segments', 'overlay']);

    // A second run before the name has moved gives the same root again.
    const again = await follow({ dir, pointer: async () => cidOf(published), published: async () => published });
    expect(again.after).toBe(now.cid);
    expect(onDisk(dir).cid).toBe(now.cid);
  });

  it('ignores the number and the replaced root a build already carries', async () => {
    const published = rootAfter(built('2026-12-01T00:00:00Z'), { cid: 'bafolder', sequence: 3 });
    // The overlay step numbers its root after a build that was never published.
    const fresh = rootAfter(built('2026-12-05T00:00:00Z'), { cid: 'bafneverpublished', sequence: 1 });
    const dir = folder(fresh);
    await follow({ dir, pointer: async () => cidOf(published), published: async () => published });
    expect(onDisk(dir).root).toMatchObject({ sequence: 5, previous: cidOf(published) });
  });

  it('keeps the published root when the build is the same index', async () => {
    const published = rootAfter(built('2026-12-01T00:00:00Z'), { cid: 'bafolder', sequence: 6 });
    const rebuilt = built('2026-12-01T00:00:00Z');
    const dir = folder(rebuilt);
    const result = await follow({ dir, pointer: async () => cidOf(published), published: async () => published });
    expect(result).toMatchObject({ outcome: 'already-published', after: cidOf(published) });
    expect(onDisk(dir)).toEqual({ root: published, cid: cidOf(published), named: cidOf(published) });
  });

  it('goes on with the build as it is when the published root cannot be read', async () => {
    const root = built('2026-12-01T00:00:00Z');
    const dir = folder(root);
    const logged: string[] = [];
    const result = await follow({
      dir,
      pointer: async () => 'bafgone',
      published: async () => {
        throw new Error('504');
      },
      log: (line) => logged.push(line),
    });
    expect(result.outcome).toBe('unreadable');
    expect(onDisk(dir).cid).toBe(cidOf(root));
    expect(logged.join('\n')).toContain('cannot be read (504)');
  });
});
