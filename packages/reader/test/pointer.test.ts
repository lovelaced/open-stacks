import { describe, expect, it } from 'vitest';
import { toHex } from '@open-stacks/format';
import { decodeString, namehash, readPointer, textCallData } from '../src/index.ts';

const config = { rpc: 'https://rpc.example', resolver: '0x00000000000000000000000000000000000000aa', name: 'open-stacks.paseo', key: 'index-root' };

/** ABI encoding of one returned string. */
function abiString(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const word = (n: number) => n.toString(16).padStart(64, '0');
  return `0x${word(32)}${word(bytes.length)}${toHex(bytes).padEnd(Math.ceil(bytes.length / 32) * 64, '0')}`;
}

describe('pointer', () => {
  it('hashes names the way ENS does', () => {
    // Published ENS test vectors.
    expect(toHex(namehash(''))).toBe('00'.repeat(32));
    expect(toHex(namehash('eth'))).toBe('93cdeb708b7545dc668eb9280176169d1c33cfd8ed6f04690a0bcc88a93fc4ae');
    expect(toHex(namehash('foo.eth'))).toBe('de9b09fd7c5f901e23a3f19fecc54828e9c848539801e86591bd9801b019f84f');
  });

  it('builds the call for a text record', () => {
    const data = textCallData('foo.eth', 'index-root');
    // text(bytes32,string) has the well-known selector 59d1d43c.
    expect(data.slice(0, 10)).toBe('0x59d1d43c');
    expect(data.slice(10, 74)).toBe('de9b09fd7c5f901e23a3f19fecc54828e9c848539801e86591bd9801b019f84f');
    expect(data.length).toBe(10 + 64 * 4);
  });

  it('reads a value, and reads an unset record as null', async () => {
    const seen: string[] = [];
    const answer = (result: string) => async (_url: string, init?: RequestInit) => {
      seen.push(String(init?.body));
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
    };
    expect(await readPointer(config, answer(abiString('bafk2bzaceexample')))).toBe('bafk2bzaceexample');
    expect(await readPointer(config, answer(abiString('')))).toBeNull();
    expect(await readPointer(config, answer('0x'))).toBeNull();
    expect(JSON.parse(seen[0]!).params[0].to).toBe(config.resolver);
  });

  it('reads a damaged answer as empty and reports a failed lookup', async () => {
    expect(decodeString('0x' + 'ff'.repeat(64))).toBe('');
    await expect(readPointer(config, async () => new Response('{"error":{"message":"boom"}}'))).rejects.toThrow('boom');
    await expect(readPointer(config, async () => new Response('', { status: 502 }))).rejects.toThrow('502');
  });
});
