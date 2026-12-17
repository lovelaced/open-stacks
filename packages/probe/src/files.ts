// The two files a check leaves in the build folder, and how they are read
// and written. Both commands go through here so they agree on the details.
//
// liveness.ndjson         one line per doc that has a result, ascending by doc
// liveness-summary.json   when the check ran and what it cost

import { closeSync, openSync, readSync, renameSync, writeSync } from 'node:fs';
import { LIVE_GONE, LIVE_OK, LIVE_UNKNOWN, LIVE_UNREACHABLE } from '@open-stacks/format';
import type { LiveCounts, LiveStatus } from '@open-stacks/format';
import type { Finding } from './decide.ts';
import type { DroppedHost, HostStats } from './polite.ts';

export const LIVENESS_FILE = 'liveness.ndjson';
export const SUMMARY_FILE = 'liveness-summary.json';

export interface Summary {
  /** When the check ran, ISO 8601. */
  asOf: string;
  /**
   * The index the doc numbers belong to. Docs are numbered through the
   * segments in this order: the first segment's docs, then the second's.
   */
  segments: { id: string; docCount: number }[];
  /** Most docs the run was allowed to check. */
  budget: number;
  /** Docs picked for this run. */
  chosen: number;
  /** Docs whose hosts were asked. */
  checked: number;
  /** Picked docs that have no CID of their own, which are left unknown. */
  skipped: number;
  /** Picked docs that could not be read or asked about because of an error. */
  failed: number;
  /** What this run found, over every doc it checked. A doc it could not settle counts as unknown. */
  counts: LiveCounts;
  /** Lines in liveness.ndjson. */
  lines: number;
  /** Of those, lines that repeat an earlier check's finding. */
  carried: number;
  /** Daily runs it takes to pass every doc once at this budget, or null when the walk has no budget. */
  cycleDays: number | null;
  /** Requests and bytes for every host that was sent anything. */
  hosts: Record<string, HostStats>;
  /** Hosts left alone after three refusals in a row. */
  dropped: DroppedHost[];
  /**
   * Per collection, how its files did. When the run covered the whole index
   * this counts every doc. Otherwise it counts the random sample only, so the
   * figures are not tilted toward the prominent entries that are checked every run.
   */
  collections: Record<string, { checked: number; counts: LiveCounts }>;
  /** True when `collections` counts the random sample only. */
  sampled: boolean;
  /** Set when `--limit` cut the run short on purpose. */
  limit?: number;
  /** Why the run ended early, when it did. */
  stopped?: string;
  seconds: number;
}

export function emptyCounts(): LiveCounts {
  return { ok: 0, unreachable: 0, gone: 0, unknown: 0 };
}

export function count(counts: LiveCounts, status: LiveStatus): void {
  if (status === LIVE_OK) counts.ok++;
  else if (status === LIVE_UNREACHABLE) counts.unreachable++;
  else if (status === LIVE_GONE) counts.gone++;
  else counts.unknown++;
}

/** True when there is something to write down for a doc. */
export function worthALine(finding: Finding): boolean {
  return finding.status !== LIVE_UNKNOWN || finding.lastSeenDays !== undefined || finding.providers.length > 0;
}

/** One line of liveness.ndjson, without the line break. Fields always come in the same order. */
export function encodeLine(doc: number, finding: Finding): string {
  let line = `{"doc":${doc},"status":${finding.status}`;
  if (finding.providers.length > 0) line += `,"providers":${JSON.stringify(finding.providers)}`;
  if (finding.lastSeenDays !== undefined) line += `,"lastSeenDays":${finding.lastSeenDays}`;
  return `${line}}`;
}

export function decodeLine(line: string): { doc: number; finding: Finding } {
  const value = JSON.parse(line) as { doc?: unknown; status?: unknown; providers?: unknown; lastSeenDays?: unknown };
  const { doc, status, providers, lastSeenDays } = value;
  if (typeof doc !== 'number' || !Number.isInteger(doc) || doc < 0) throw new Error('doc must be a whole number of zero or more');
  if (status !== LIVE_UNKNOWN && status !== LIVE_GONE && status !== LIVE_UNREACHABLE && status !== LIVE_OK) throw new Error('status must be 0, 1, 2 or 3');
  const finding: Finding = { status, providers: [] };
  if (providers !== undefined) {
    if (!Array.isArray(providers) || providers.some((p) => typeof p !== 'string')) throw new Error('providers must be a list of strings');
    finding.providers = providers as string[];
  }
  if (lastSeenDays !== undefined) {
    if (typeof lastSeenDays !== 'number' || !Number.isFinite(lastSeenDays) || lastSeenDays < 0) throw new Error('lastSeenDays must be zero or more');
    finding.lastSeenDays = lastSeenDays;
  }
  return { doc, finding };
}

/**
 * The lines of a text file, read a block at a time without loading the whole
 * file. Synchronous, because the overlay builder takes its entries from a
 * plain iterator.
 */
export function* readLines(path: string): Generator<string> {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(1 << 20);
    const decoder = new TextDecoder();
    let rest = '';
    for (;;) {
      const got = readSync(fd, buffer, 0, buffer.length, null);
      if (got === 0) break;
      const text = rest + decoder.decode(buffer.subarray(0, got), { stream: true });
      const lines = text.split('\n');
      rest = lines.pop()!;
      for (const line of lines) if (line !== '') yield line;
    }
    rest += decoder.decode();
    if (rest !== '') yield rest;
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes lines to `<path>.tmp` and moves the file into place when `close` is
 * called, so a run that dies halfway leaves the earlier file as it was.
 */
export class LineWriter {
  lines = 0;
  private readonly path: string;
  private readonly fd: number;
  private held: string[] = [];
  private heldBytes = 0;

  constructor(path: string) {
    this.path = path;
    this.fd = openSync(`${path}.tmp`, 'w');
  }

  write(line: string): void {
    this.held.push(line);
    this.heldBytes += line.length + 1;
    this.lines++;
    if (this.heldBytes >= 1 << 20) this.flush();
  }

  private flush(): void {
    if (this.held.length > 0) writeSync(this.fd, this.held.join('\n') + '\n');
    this.held = [];
    this.heldBytes = 0;
  }

  close(): void {
    this.flush();
    closeSync(this.fd);
    renameSync(`${this.path}.tmp`, this.path);
  }
}
