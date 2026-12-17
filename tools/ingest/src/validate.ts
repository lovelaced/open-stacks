// Checks the two output files before the index builder reads them.
//
//   node tools/ingest/src/validate.ts
//
// Exits with 1 and lists what is wrong when a file breaks any of the rules in
// `checkFile`. Otherwise prints, per collection, the number of records and how
// many of them lack each optional field.

import { existsSync, readFileSync } from 'node:fs';
import { CID } from 'multiformats/cid';
import { KINDS } from './format.ts';
import { APOLLO_OUT, GUTENBERG_OUT, isMain } from './paths.ts';
import { OPTIONAL_KEYS, RECORD_KEYS, REQUIRED_KEYS, byNumber, byString } from './records.ts';

export interface FileRules {
  collection: string;
  /** How ids are ordered in the file. */
  order: 'number' | 'string';
  /** The number of records the file has to hold. Left out, any number passes. */
  expected?: number;
}

export interface FileReport {
  collection: string;
  count: number;
  /** Records without each optional field. */
  lacking: Record<string, number>;
  /** Records without each key seen inside `extra`. */
  lackingExtra: Record<string, number>;
  problems: string[];
}

const KNOWN: readonly string[] = RECORD_KEYS;
const KIND_LIST: readonly string[] = KINDS;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parsesAsCid(value: string): boolean {
  try {
    CID.parse(value);
    return true;
  } catch {
    return false;
  }
}

/** Everything wrong with one record, as short phrases. */
export function checkRecord(record: unknown, rules: FileRules): string[] {
  if (!isObject(record)) return ['not a JSON object'];
  const wrong: string[] = [];
  const keys = Object.keys(record);

  for (const key of keys) if (!KNOWN.includes(key)) wrong.push(`unknown key "${key}"`);
  for (const key of REQUIRED_KEYS) if (!(key in record)) wrong.push(`missing required field "${key}"`);
  const known = keys.filter((key) => KNOWN.includes(key));
  if (known.join() !== KNOWN.filter((key) => known.includes(key)).join()) wrong.push('keys are not in the order of the SourceRecord interface');

  if ('collection' in record && record['collection'] !== rules.collection) wrong.push(`collection is not "${rules.collection}"`);
  if ('id' in record && !isText(record['id'])) wrong.push('id is not a non-empty string');
  if ('title' in record && !isText(record['title'])) wrong.push('title is not a non-empty string');
  if ('creators' in record && !(Array.isArray(record['creators']) && record['creators'].every(isText))) {
    wrong.push('creators is not a list of non-empty strings');
  }
  if ('language' in record && !isText(record['language'])) wrong.push('language is not a non-empty string');
  if ('year' in record && !(typeof record['year'] === 'number' && Number.isSafeInteger(record['year']))) wrong.push('year is not a whole number');
  if ('kind' in record && !(typeof record['kind'] === 'string' && KIND_LIST.includes(record['kind']))) {
    wrong.push(`kind ${JSON.stringify(record['kind'])} is not one of ${KIND_LIST.join(', ')}`);
  }
  if ('mediaType' in record && !isText(record['mediaType'])) wrong.push('mediaType is not a non-empty string');
  if ('size' in record && !isCount(record['size'])) wrong.push('size is not a whole number of bytes');
  if ('rank' in record && !isCount(record['rank'])) wrong.push('rank is not a whole number of zero or more');

  if ('address' in record) {
    const address = record['address'];
    if (!isObject(address)) {
      wrong.push('address is not an object');
    } else {
      for (const key of Object.keys(address)) if (key !== 'cid' && key !== 'path') wrong.push(`unknown key "address.${key}"`);
      if (!('cid' in address) && !('path' in address)) wrong.push('address has neither cid nor path');
      if ('cid' in address && !(isText(address['cid']) && parsesAsCid(address['cid']))) wrong.push(`address.cid ${JSON.stringify(address['cid'])} is not a CID`);
      if ('path' in address && !isText(address['path'])) wrong.push('address.path is not a non-empty string');
    }
  }

  if ('subjects' in record && !(Array.isArray(record['subjects']) && record['subjects'].length > 0 && record['subjects'].every(isText))) {
    wrong.push('subjects is not a non-empty list of non-empty strings');
  }
  if ('extra' in record) {
    const extra = record['extra'];
    if (!isObject(extra) || Object.keys(extra).length === 0 || !Object.values(extra).every(isText)) {
      wrong.push('extra is not a non-empty object of non-empty strings');
    } else if ('sidecar' in extra && !parsesAsCid(extra['sidecar'] as string)) {
      wrong.push(`extra.sidecar ${JSON.stringify(extra['sidecar'])} is not a CID`);
    }
  }
  return wrong;
}

/** Checks the text of one output file against its rules. */
export function checkFile(text: string, rules: FileRules): FileReport {
  const report: FileReport = {
    collection: rules.collection,
    count: 0,
    lacking: Object.fromEntries(OPTIONAL_KEYS.map((key) => [key, 0])),
    lackingExtra: {},
    problems: [],
  };
  if (text.includes('\r')) report.problems.push('file has CR characters; line endings must be LF');
  if (text !== '' && !text.endsWith('\n')) report.problems.push('last line does not end with LF');

  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const seen = new Set<string>();
  const extraPresent: Record<string, number> = {};
  let previous: string | undefined;

  lines.forEach((line, index) => {
    const where = `line ${index + 1}`;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      report.problems.push(`${where}: not valid JSON`);
      return;
    }
    report.count++;
    for (const problem of checkRecord(record, rules)) report.problems.push(`${where}: ${problem}`);
    if (!isObject(record)) return;
    if (JSON.stringify(record) !== line) report.problems.push(`${where}: not written as compact JSON`);

    for (const key of OPTIONAL_KEYS) if (!(key in record)) report.lacking[key]!++;
    if (isObject(record['extra'])) for (const key of Object.keys(record['extra'])) extraPresent[key] = (extraPresent[key] ?? 0) + 1;

    const id = record['id'];
    if (!isText(id)) return;
    if (seen.has(id)) report.problems.push(`${where}: duplicate id "${id}"`);
    seen.add(id);
    if (rules.order === 'number' && !/^(?:0|[1-9][0-9]*)$/.test(id)) {
      report.problems.push(`${where}: id "${id}" is not a number`);
      return;
    }
    if (previous !== undefined) {
      const compared = rules.order === 'number' ? byNumber(previous, id) : byString(previous, id);
      if (compared > 0) report.problems.push(`${where}: id "${id}" comes after "${previous}", so the file is out of order`);
    }
    previous = id;
  });

  for (const key of Object.keys(extraPresent).sort(byString)) report.lackingExtra[key] = report.count - extraPresent[key]!;
  if (rules.expected !== undefined && report.count !== rules.expected) {
    report.problems.push(`${report.count} records, expected ${rules.expected}`);
  }
  return report;
}

const FILES: { path: string; rules: FileRules }[] = [
  { path: GUTENBERG_OUT, rules: { collection: 'gutenberg-es', order: 'number', expected: 572 } },
  { path: APOLLO_OUT, rules: { collection: 'apollo', order: 'string', expected: 14_217 } },
];

function main(): number {
  let failed = false;
  for (const { path, rules } of FILES) {
    if (!existsSync(path)) {
      console.log(`${rules.collection}: ${path} does not exist`);
      failed = true;
      continue;
    }
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
    } catch {
      console.log(`${rules.collection}: ${path} is not valid UTF-8`);
      failed = true;
      continue;
    }
    const report = checkFile(text, rules);
    console.log(`${report.collection}: ${report.count} records in ${path}`);
    console.log(`  without each optional field: ${OPTIONAL_KEYS.map((key) => `${key} ${report.lacking[key]}`).join(', ')}`);
    const extras = Object.entries(report.lackingExtra).map(([key, n]) => `${key} ${n}`);
    console.log(`  without each key of extra:   ${extras.join(', ')}`);
    if (report.problems.length > 0) {
      failed = true;
      console.log(`  ${report.problems.length} problems:`);
      for (const problem of report.problems.slice(0, 40)) console.log(`    ${problem}`);
      if (report.problems.length > 40) console.log(`    and ${report.problems.length - 40} more`);
    }
  }
  console.log(failed ? 'FAILED' : 'OK');
  return failed ? 1 : 0;
}

if (isMain(import.meta.url)) {
  process.exitCode = main();
}
