import { describe, expect, it } from 'vitest';
import { setPointer } from '../src/pointer.ts';

const config = { rpc: 'https://rpc.example', resolver: '0x00', name: 'open-stacks.paseo', key: 'index-root' };

describe('pointer write', () => {
  it('does nothing when the name already points at the root', async () => {
    let ran = 0;
    const result = await setPointer('bafnew', { config, read: async () => 'bafnew', run: async () => ({ code: ran++, output: '' }) });
    expect(result).toEqual({ before: 'bafnew', after: 'bafnew', changed: false, attempts: 0 });
    expect(ran).toBe(0);
  });

  it('writes the record with the pinned tool and confirms by reading it back', async () => {
    let value: string | null = 'bafold';
    const calls: string[][] = [];
    const result = await setPointer('bafnew', {
      config,
      waitMs: 0,
      read: async () => value,
      run: async (command, args) => {
        calls.push([command, ...args]);
        value = 'bafnew';
        return { code: 0, output: 'ok' };
      },
    });
    expect(result).toEqual({ before: 'bafold', after: 'bafnew', changed: true, attempts: 1 });
    expect(calls[0]).toEqual(['npx', '-y', '@parity/dotns-cli@3.0.1', 'text', 'set', 'open-stacks', 'index-root', 'bafnew', '--env', 'paseo-v2', '--allow-dev-account']);
  });

  it('tries again after losing a race for the shared key', async () => {
    let value: string | null = null;
    let tries = 0;
    const result = await setPointer('bafnew', {
      config,
      waitMs: 0,
      read: async () => value,
      run: async () => {
        if (++tries < 3) return { code: 1, output: 'Invalid: Stale' };
        value = 'bafnew';
        return { code: 0, output: 'ok' };
      },
    });
    expect(result.attempts).toBe(3);
    expect(result.changed).toBe(true);
  });

  it('fails when the record never changes', async () => {
    await expect(
      setPointer('bafnew', { config, waitMs: 0, attempts: 2, read: async () => 'bafold', run: async () => ({ code: 1, output: 'no' }) }),
    ).rejects.toThrow('still points at bafold');
  });
});
