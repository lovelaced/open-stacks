// Puts records into the order they are numbered in: most prominent first.
// `orderRecords` sorts in memory, for records already in hand. `orderRecordFiles`
// reads catalogs from disk and sorts there, for catalogs of any size.

import { once } from 'node:events';
import { createReadStream, createWriteStream, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { compareProminence, titleTermCount, toIndexRecord } from '@open-stacks/format';
import type { IndexRecord, SourceRecord } from '@open-stacks/format';

export function orderRecords(sources: Iterable<SourceRecord>): IndexRecord[] {
  const keyed: { rank: number; titleTerms: number; collection: string; id: string; record: IndexRecord }[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const record = toIndexRecord(source);
    const identity = `${record.collection}\u0000${record.id}`;
    if (seen.has(identity)) throw new Error(`duplicate record ${record.collection}/${record.id}`);
    seen.add(identity);
    const rank = source.rank ?? 0;
    if (!Number.isSafeInteger(rank) || rank < 0) throw new Error(`rank must be a whole number of zero or more (${record.collection}/${record.id})`);
    keyed.push({ rank, titleTerms: titleTermCount(record.title), collection: record.collection, id: record.id, record });
  }
  keyed.sort(compareProminence);
  return keyed.map((k) => k.record);
}

// The same ordering for catalogs too big to hold in memory: sorted runs are
// written to disk and merged, so memory use is set by `runBytes` and not by
// how many records there are.

interface Keyed {
  rank: number;
  titleTerms: number;
  collection: string;
  id: string;
  source: SourceRecord;
}

export interface OrderFilesOptions {
  /** A folder for temporary files. An `order` folder is made inside it and removed at the end. */
  workDir: string;
  /** About how many bytes of input are sorted in memory at a time. */
  runBytes?: number;
  /** Most runs merged in one pass. */
  fanIn?: number;
  /** Called once for every record read, before any is handed out. */
  onRecord?: (collection: string) => void;
}

function keyed(source: SourceRecord, where: string): Keyed {
  const record = toIndexRecord(source);
  const rank = source.rank ?? 0;
  if (!Number.isSafeInteger(rank) || rank < 0) throw new Error(`rank must be a whole number of zero or more (${where})`);
  return { rank, titleTerms: titleTermCount(record.title), collection: record.collection, id: record.id, source };
}

async function writeRun(path: string, records: Iterable<Keyed> | AsyncIterable<Keyed>): Promise<void> {
  const out = createWriteStream(path);
  for await (const k of records) {
    if (!out.write(`${JSON.stringify([k.rank, k.titleTerms, k.source])}\n`)) await once(out, 'drain');
  }
  out.end();
  await once(out, 'finish');
}

async function* readRun(path: string): AsyncGenerator<Keyed> {
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
    if (line === '') continue;
    const [rank, titleTerms, source] = JSON.parse(line) as [number, number, SourceRecord];
    yield { rank, titleTerms, collection: source.collection, id: source.id, source };
  }
}

/** Merge sorted runs into one sorted stream. Ties go to the earlier run, so the result does not depend on timing. */
async function* mergeRuns(paths: string[]): AsyncGenerator<Keyed> {
  const readers = paths.map((path) => readRun(path));
  const heads: (Keyed | undefined)[] = [];
  for (const reader of readers) heads.push((await reader.next()).value);
  const before = (a: number, b: number): boolean => {
    const order = compareProminence(heads[a]!, heads[b]!);
    return order < 0 || (order === 0 && a < b);
  };
  // A binary heap of run numbers, smallest head on top.
  const heap: number[] = [];
  const sink = (at: number): void => {
    for (;;) {
      const left = 2 * at + 1;
      const right = left + 1;
      let top = at;
      if (left < heap.length && before(heap[left]!, heap[top]!)) top = left;
      if (right < heap.length && before(heap[right]!, heap[top]!)) top = right;
      if (top === at) return;
      [heap[at], heap[top]] = [heap[top]!, heap[at]!];
      at = top;
    }
  };
  heads.forEach((head, run) => {
    if (head !== undefined) heap.push(run);
  });
  for (let at = (heap.length >> 1) - 1; at >= 0; at--) sink(at);
  while (heap.length > 0) {
    const run = heap[0]!;
    yield heads[run]!;
    heads[run] = (await readers[run]!.next()).value;
    if (heads[run] === undefined) {
      const last = heap.pop()!;
      if (heap.length > 0) heap[0] = last;
    }
    if (heap.length > 0) sink(0);
  }
}

/**
 * Read catalogs (one JSON record per line) and hand their records out in the
 * order they are numbered in, most prominent first.
 *
 * Two records with the same collection and id are an error. They are always
 * caught when both fall in the same run or come out next to each other, which
 * covers exact repeats. A repeat with a different rank or title in a catalog
 * larger than one run can slip through, so the step that writes the catalog is
 * expected to keep ids unique.
 */
export async function* orderRecordFiles(
  inputs: { path: string; collection: string }[],
  options: OrderFilesOptions,
): AsyncGenerator<IndexRecord> {
  const runBytes = options.runBytes ?? 64 * 1024 * 1024;
  const fanIn = Math.max(2, options.fanIn ?? 64);
  const dir = join(options.workDir, 'order');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  let made = 0;
  const nextPath = (): string => join(dir, `run-${made++}.ndjson`);
  const same = (a: Keyed, b: Keyed): boolean => a.collection === b.collection && a.id === b.id;

  try {
    let runs: string[] = [];
    let buffer: Keyed[] = [];
    let held = 0;
    const flush = async (): Promise<void> => {
      if (buffer.length === 0) return;
      const seen = new Set<string>();
      for (const k of buffer) {
        const identity = `${k.collection}\u0000${k.id}`;
        if (seen.has(identity)) throw new Error(`duplicate record ${k.collection}/${k.id}`);
        seen.add(identity);
      }
      buffer.sort(compareProminence);
      const path = nextPath();
      await writeRun(path, buffer);
      runs.push(path);
      buffer = [];
      held = 0;
    };

    for (const input of inputs) {
      let lineNumber = 0;
      for await (const line of createInterface({ input: createReadStream(input.path), crlfDelay: Infinity })) {
        lineNumber++;
        if (line.trim() === '') continue;
        const source = JSON.parse(line) as SourceRecord;
        if (source.collection !== input.collection) {
          throw new Error(`${input.path}:${lineNumber} belongs to "${source.collection}", not "${input.collection}"`);
        }
        buffer.push(keyed(source, `${input.path}:${lineNumber}`));
        options.onRecord?.(input.collection);
        held += line.length;
        if (held >= runBytes) await flush();
      }
    }
    await flush();

    // Too many runs to read at once: merge them in groups into longer runs first.
    while (runs.length > fanIn) {
      const merged: string[] = [];
      for (let i = 0; i < runs.length; i += fanIn) {
        const group = runs.slice(i, i + fanIn);
        const path = nextPath();
        await writeRun(path, mergeRuns(group));
        for (const used of group) rmSync(used);
        merged.push(path);
      }
      runs = merged;
    }

    let previous: Keyed | undefined;
    for await (const k of mergeRuns(runs)) {
      if (previous && same(previous, k)) throw new Error(`duplicate record ${k.collection}/${k.id}`);
      previous = k;
      yield toIndexRecord(k.source);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
