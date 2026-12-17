import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const INGEST_DIR = resolve(import.meta.dirname, '..');
export const REPO_ROOT = resolve(INGEST_DIR, '../..');
export const CACHE_DIR = resolve(INGEST_DIR, '.cache');
export const SOURCES_DIR = resolve(REPO_ROOT, 'data/sources');

export const GUTENBERG_OUT = resolve(REPO_ROOT, 'data/gutenberg-es.ndjson');
export const APOLLO_OUT = resolve(REPO_ROOT, 'data/apollo.ndjson');

/** One line per run of either ingest script: what was fetched, how long it took. */
export const RUN_LOG = resolve(CACHE_DIR, 'runs.ndjson');

export const USER_AGENT = 'open-stacks-ingest/0.1';

/** True when the module at `metaUrl` is the script node was started with. */
export function isMain(metaUrl: string): boolean {
  const entry = process.argv[1];
  return entry !== undefined && resolve(entry) === fileURLToPath(metaUrl);
}

/** `--name value` and bare `--flag` arguments. Anything else is an error. */
export function parseArgs(argv: string[], known: Record<string, 'flag' | 'number'>): Record<string, number | boolean> {
  const out: Record<string, number | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const name = arg.startsWith('--') ? arg.slice(2) : '';
    const type = known[name];
    if (type === undefined) throw new Error(`unknown argument: ${arg}`);
    if (type === 'flag') {
      out[name] = true;
      continue;
    }
    const value = Number(argv[++i]);
    if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} needs a positive number`);
    out[name] = value;
  }
  return out;
}
