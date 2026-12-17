// node packages/probe/src/cli.ts check --dir out [--budget N] [--top N] [--per-host 8] [--routers 4]
//                                       [--as-of <ISO time>] [--previous <dir>|published] [--limit N]
//                                       [--max-bytes N] [--stop-on-drop] [--verbose]
// node packages/probe/src/cli.ts overlay --dir out [--built-at <ISO time>]
//
// `check` asks the network which of the index's files can be fetched and
// writes liveness.ndjson and liveness-summary.json into the build folder.
// `overlay` turns those two files into the index's overlay and a new root.
//
// `--previous published` carries over the results in the index the site's name
// points at now, read from the chain, so a scheduled run needs no saved files.
//
// `check` exits with 1 when it stopped early. Ctrl-C stops it and still writes
// what it has learned.

import { resolve } from 'node:path';
import { check } from './check.ts';
import { writeOverlay } from './overlay.ts';
import { Previous } from './previous.ts';

type Kind = 'text' | 'number' | 'flag';

const OPTIONS: Record<string, Record<string, Kind>> = {
  check: {
    dir: 'text',
    budget: 'number',
    top: 'number',
    'per-host': 'number',
    routers: 'number',
    'as-of': 'text',
    previous: 'text',
    limit: 'number',
    'max-bytes': 'number',
    'stop-on-drop': 'flag',
    verbose: 'flag',
  },
  overlay: { dir: 'text', 'built-at': 'text' },
};

function usage(problem?: string): never {
  if (problem) console.error(problem);
  console.error('usage: cli.ts check --dir out [--budget N] [--top N] [--per-host 8] [--routers 4] [--as-of <ISO time>] [--previous <dir>|published] [--limit N] [--max-bytes N] [--stop-on-drop] [--verbose]');
  console.error('       cli.ts overlay --dir out [--built-at <ISO time>]');
  process.exit(2);
}

function parse(argv: string[], known: Record<string, Kind>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const name = arg.startsWith('--') ? arg.slice(2) : '';
    const kind = known[name];
    if (kind === undefined) usage(`unknown argument: ${arg}`);
    if (kind === 'flag') {
      out[name] = true;
      continue;
    }
    const value = argv[++i];
    if (value === undefined) usage(`--${name} needs a value`);
    if (kind === 'text') {
      out[name] = value;
      continue;
    }
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) usage(`--${name} needs a number of zero or more`);
    out[name] = number;
  }
  return out;
}

function isoTime(value: string | number | boolean | undefined, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) usage(`--${name} needs an ISO 8601 time, for example 2026-12-17T00:00:00Z`);
  return value;
}

const command = process.argv[2] ?? '';
const known = OPTIONS[command];
if (!known) usage();
const args = parse(process.argv.slice(3), known);
const dir = resolve(typeof args['dir'] === 'string' ? args['dir'] : 'out');
const log = (line: string): void => console.log(line);
const number = (name: string): number | undefined => (typeof args[name] === 'number' ? args[name] : undefined);

if (command === 'check') {
  for (const name of ['per-host', 'routers']) if (args[name] === 0) usage(`--${name} must be above zero`);
  const asOf = isoTime(args['as-of'], 'as-of');
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort());
  process.once('SIGTERM', () => stop.abort());
  const budget = number('budget');
  const top = number('top');
  const perHost = number('per-host');
  const routerRate = number('routers');
  const limit = number('limit');
  const maxBytes = number('max-bytes');
  const summary = await check({
    dir,
    ...(budget === undefined ? {} : { budget }),
    ...(top === undefined ? {} : { top }),
    ...(perHost === undefined ? {} : { perHost }),
    ...(routerRate === undefined ? {} : { routerRate }),
    ...(asOf === undefined ? {} : { asOf }),
    ...(args['previous'] === 'published' ? { previous: await Previous.published(log) } : typeof args['previous'] === 'string' ? { previous: resolve(args['previous']) } : {}),
    ...(limit === undefined ? {} : { limit }),
    ...(maxBytes === undefined ? {} : { maxBytes }),
    stopOnDrop: args['stop-on-drop'] === true,
    verbose: args['verbose'] === true,
    signal: stop.signal,
    log,
  });
  for (const [host, stats] of Object.entries(summary.hosts)) {
    const answers = Object.entries(stats.statuses).map(([status, n]) => `${n} x ${status}`);
    const over = stats.connections === undefined ? '' : ` over ${stats.connections} ${stats.connections === 1 ? 'connection' : 'connections'}`;
    log(`  ${host}: ${stats.requests} requests${over}, ${stats.bytes} bytes (${answers.join(', ')})`);
  }
  for (const [id, tally] of Object.entries(summary.collections)) {
    const c = tally.counts;
    log(`  ${id}: ${tally.checked} ${summary.sampled ? 'sampled' : 'checked'}, ${c.ok} fetchable, ${c.unreachable} out of reach, ${c.gone} gone, ${c.unknown} not settled`);
  }
  process.exit(summary.stopped === undefined ? 0 : 1);
} else {
  const builtAt = isoTime(args['built-at'], 'built-at');
  writeOverlay({ dir, ...(builtAt === undefined ? {} : { builtAt }), log });
}
