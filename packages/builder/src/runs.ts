// Postings are collected in memory up to a limit, written to disk as a sorted
// run, and the runs are merged at the end. Docs arrive in ascending order, so a
// later run only ever holds higher docs than an earlier one, and merging a
// term is a matter of reading its runs in order.

import { closeSync, openSync, readSync, rmSync, writeSync } from 'node:fs';
import { compareTerms, fromUtf8, utf8 } from '@open-stacks/format';

export interface TermRun {
  term: string;
  docs: ArrayLike<number>;
  /** One byte per doc, or null for filter terms. */
  payload: ArrayLike<number> | null;
}

interface Collected {
  docs: number[];
  payload: number[] | null;
}

class FileWriter {
  private readonly fd: number;
  private readonly buf = new Uint8Array(1 << 20);
  private len = 0;

  constructor(path: string) {
    this.fd = openSync(path, 'w');
  }

  private room(n: number): void {
    if (this.len + n > this.buf.length) this.flush();
  }

  flush(): void {
    if (this.len > 0) writeSync(this.fd, this.buf, 0, this.len);
    this.len = 0;
  }

  u8(v: number): void {
    this.room(1);
    this.buf[this.len++] = v;
  }

  varint(value: number): void {
    this.room(8);
    let v = value;
    while (v >= 0x80) {
      this.buf[this.len++] = (v % 0x80) | 0x80;
      v = Math.floor(v / 0x80);
    }
    this.buf[this.len++] = v;
  }

  bytes(b: Uint8Array): void {
    if (b.length > this.buf.length) {
      this.flush();
      writeSync(this.fd, b, 0, b.length);
      return;
    }
    this.room(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }

  close(): void {
    this.flush();
    closeSync(this.fd);
  }
}

class FileReader {
  private readonly fd: number;
  private readonly buf = new Uint8Array(1 << 20);
  private pos = 0;
  private len = 0;
  private eof = false;

  constructor(path: string) {
    this.fd = openSync(path, 'r');
  }

  private fill(): boolean {
    if (this.eof) return false;
    this.len = readSync(this.fd, this.buf, 0, this.buf.length, null);
    this.pos = 0;
    if (this.len === 0) this.eof = true;
    return this.len > 0;
  }

  atEnd(): boolean {
    return this.pos >= this.len && !this.fill();
  }

  u8(): number {
    if (this.pos >= this.len && !this.fill()) throw new Error('run file ended early');
    return this.buf[this.pos++]!;
  }

  varint(): number {
    let value = 0;
    let scale = 1;
    for (;;) {
      const b = this.u8();
      value += (b & 0x7f) * scale;
      if (b < 0x80) return value;
      scale *= 0x80;
    }
  }

  bytes(n: number): Uint8Array {
    const out = new Uint8Array(n);
    let got = 0;
    while (got < n) {
      if (this.pos >= this.len && !this.fill()) throw new Error('run file ended early');
      const take = Math.min(n - got, this.len - this.pos);
      out.set(this.buf.subarray(this.pos, this.pos + take), got);
      this.pos += take;
      got += take;
    }
    return out;
  }

  close(): void {
    closeSync(this.fd);
  }
}

/** Reads one run file, a term at a time. */
class RunReader {
  current: TermRun | null = null;
  private readonly file: FileReader;

  constructor(path: string) {
    this.file = new FileReader(path);
    this.advance();
  }

  advance(): void {
    if (this.file.atEnd()) {
      this.current = null;
      this.file.close();
      return;
    }
    const term = fromUtf8(this.file.bytes(this.file.varint()));
    const hasPayload = this.file.u8() === 1;
    const count = this.file.varint();
    const docs = new Uint32Array(count);
    let doc = 0;
    for (let i = 0; i < count; i++) {
      doc += this.file.varint();
      docs[i] = doc;
    }
    this.current = { term, docs, payload: hasPayload ? this.file.bytes(count) : null };
  }
}

export class PostingRuns {
  postings = 0;
  private readonly limit: number;
  private readonly workDir: string;
  private map = new Map<string, Collected>();
  private held = 0;
  private readonly files: string[] = [];

  /** `limit` is how many postings to hold in memory before writing a run to `workDir`. */
  constructor(workDir: string, limit = 12_000_000) {
    this.workDir = workDir;
    this.limit = limit;
  }

  /** `payload` is a byte, or -1 for a filter term. Docs must not decrease from one call to the next. */
  add(term: string, doc: number, payload: number): void {
    let entry = this.map.get(term);
    if (!entry) {
      entry = { docs: [], payload: payload < 0 ? null : [] };
      this.map.set(term, entry);
    }
    entry.docs.push(doc);
    if (entry.payload) entry.payload.push(payload);
    this.postings++;
    if (++this.held >= this.limit) this.spill();
  }

  private sortedTerms(): string[] {
    return [...this.map.keys()].sort(compareTerms);
  }

  private spill(): void {
    const path = `${this.workDir}/run-${this.files.length}.bin`;
    const out = new FileWriter(path);
    for (const term of this.sortedTerms()) {
      const entry = this.map.get(term)!;
      const bytes = utf8(term);
      out.varint(bytes.length);
      out.bytes(bytes);
      out.u8(entry.payload ? 1 : 0);
      out.varint(entry.docs.length);
      let previous = 0;
      for (const doc of entry.docs) {
        out.varint(doc - previous);
        previous = doc;
      }
      if (entry.payload) out.bytes(Uint8Array.from(entry.payload));
    }
    out.close();
    this.files.push(path);
    this.map = new Map();
    this.held = 0;
  }

  /**
   * Every term in order, with its postings delivered as one or more pieces whose
   * docs ascend across pieces. `onTerm` is called once per term, then `onPiece`
   * for each piece, then `onEnd`.
   */
  merge(onTerm: (term: string, hasPayload: boolean) => void, onPiece: (piece: TermRun) => void, onEnd: () => void): void {
    if (this.files.length === 0) {
      for (const term of this.sortedTerms()) {
        const entry = this.map.get(term)!;
        onTerm(term, entry.payload !== null);
        onPiece({ term, docs: entry.docs, payload: entry.payload });
        onEnd();
      }
      this.map = new Map();
      return;
    }
    if (this.held > 0) this.spill();
    const readers = this.files.map((path) => new RunReader(path));
    for (;;) {
      let smallest: string | null = null;
      for (const reader of readers) {
        const t = reader.current?.term;
        if (t !== undefined && (smallest === null || compareTerms(t, smallest) < 0)) smallest = t;
      }
      if (smallest === null) break;
      let started = false;
      // Readers are in run order, which is doc order.
      for (const reader of readers) {
        const piece = reader.current;
        if (!piece || piece.term !== smallest) continue;
        if (!started) {
          onTerm(smallest, piece.payload !== null);
          started = true;
        }
        onPiece(piece);
        reader.advance();
      }
      onEnd();
    }
    for (const path of this.files) rmSync(path, { force: true });
  }
}
