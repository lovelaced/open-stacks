// Command line entry: node packages/builder/src/cli.ts build [--data data] [--out out] [--built-at <ISO time>]
//
// The build time goes into the root, so pass the same --built-at to get the same
// root twice. Packs do not depend on it.

import { resolve } from 'node:path';
import { buildCatalog } from './catalog.ts';

function option(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

const command = process.argv[2];
if (command !== 'build') {
  console.error('usage: cli.ts build [--data data] [--out out] [--built-at <ISO time>]');
  process.exit(2);
}

const started = Date.now();
const built = await buildCatalog({
  dataDir: resolve(option('data', 'data')),
  outDir: resolve(option('out', 'out')),
  builtAt: option('built-at', new Date().toISOString().replace(/\.\d+Z$/, 'Z')),
  log: (line) => console.log(line),
});
const bytes = built.segments.reduce((sum, s) => sum + s.packs.bytes, 0);
console.log(`${built.root.docCount} entries, ${bytes} bytes of packs (${(bytes / built.root.docCount).toFixed(1)} per entry), ${((Date.now() - started) / 1000).toFixed(1)} s`);
