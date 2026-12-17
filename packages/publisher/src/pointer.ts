// Points the site's name at a new index root. The record is written with the
// name service's own command line tool, signed by the shared development key
// that also owns the name, so no secret is involved.

import { spawn } from 'node:child_process';
import { PASEO_NEXT_POINTER, readPointer } from '@open-stacks/reader';
import type { PointerConfig } from '@open-stacks/reader';

export interface PointerOptions {
  config?: PointerConfig;
  /** Name service environment the tool should talk to. */
  env?: string;
  /** Pinned version of the tool. */
  tool?: string;
  attempts?: number;
  log?: (line: string) => void;
  /** Replaces the real command in tests. */
  run?: (command: string, args: string[]) => Promise<{ code: number; output: string }>;
  read?: () => Promise<string | null>;
  waitMs?: number;
}

function runCommand(command: string, args: string[]): Promise<{ code: number; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => (output += String(chunk)));
    child.stderr.on('data', (chunk) => (output += String(chunk)));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, output }));
  });
}

export interface PointerResult {
  before: string | null;
  after: string | null;
  changed: boolean;
  attempts: number;
}

/**
 * Make the name's record say `rootCid`. Does nothing when it already does. The
 * shared key is used by other people too, so a write can lose a race and is
 * tried again; success is judged by reading the record back.
 */
export async function setPointer(rootCid: string, options: PointerOptions = {}): Promise<PointerResult> {
  const config = options.config ?? PASEO_NEXT_POINTER;
  const log = options.log ?? (() => undefined);
  const run = options.run ?? runCommand;
  const read = options.read ?? (() => readPointer(config));
  const waitMs = options.waitMs ?? 5000;
  const label = config.name.replace(/\.[^.]+$/, '');
  const before = await read();
  if (before === rootCid) return { before, after: before, changed: false, attempts: 0 };

  const attempts = options.attempts ?? 4;
  let after = before;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const { code, output } = await run('npx', [
      '-y',
      options.tool ?? '@parity/dotns-cli@3.0.1',
      'text',
      'set',
      label,
      config.key,
      rootCid,
      '--env',
      options.env ?? 'paseo-v2',
      '--allow-dev-account',
    ]);
    const lastLine = output.trim().split('\n').pop() ?? '';
    log(`  pointer write, try ${attempt}: ${code === 0 ? 'sent' : `failed (${lastLine.slice(0, 160)})`}`);
    // The record can take a few blocks to show up.
    for (let i = 0; i < 6; i++) {
      after = await read();
      if (after === rootCid) return { before, after, changed: true, attempts: attempt };
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw new Error(`the name still points at ${after ?? 'nothing'} after ${attempts} tries`);
}
