// Turns what the hosts and the routers said about one file into the status the
// index records for it. No network here, so every case can be tested directly.

import { LIVE_GONE, LIVE_OK, LIVE_UNREACHABLE } from '@open-stacks/format';
import type { LiveStatus } from '@open-stacks/format';

/** What one HTTPS host said when asked for the file's root block. */
export interface HostAnswer {
  origin: string;
  /** HTTP status. Left out when no answer came: a timeout, a network error, or a host that was not asked. */
  status?: number;
  /** The `access-control-allow-origin` header, when the host sent one. */
  allowOrigin?: string;
  /** True when the host was not asked, because it had been dropped for the rest of the run. */
  skipped?: boolean;
}

/** What the routers said, taken together. */
export interface RouterAnswer {
  /** Routers that gave an answer, including "nobody has it". */
  answered: number;
  /** Different providers they listed, over any kind of connection. */
  listed: number;
}

/** What is recorded for one file. The same fields as a line of liveness.ndjson, without the doc number. */
export interface Finding {
  status: LiveStatus;
  /** HTTPS origins a web page could fetch the file from. Sorted. */
  providers: string[];
  /** Days since the file was last seen on the network. Left out when it never was. */
  lastSeenDays?: number;
}

export interface Decision {
  /** What to record, or null when there is nothing to say about the file. */
  finding: Finding | null;
  /** False when this run could not tell, and `finding` is the earlier result carried forward. */
  settled: boolean;
}

/** An earlier finding moved forward by `days`: the same status and places, seen that much longer ago. */
export function carry(previous: Finding, days: number): Finding {
  const out: Finding = { status: previous.status, providers: previous.providers };
  if (previous.lastSeenDays !== undefined) out.lastSeenDays = previous.lastSeenDays + Math.max(0, days);
  return out;
}

function has(answer: HostAnswer): boolean {
  return answer.status !== undefined && answer.status >= 200 && answer.status < 300;
}

/** True when the host has the file and lets a web page on any site read it. */
export function readable(answer: HostAnswer): boolean {
  return has(answer) && answer.allowOrigin?.trim() === '*';
}

/**
 * The status for one file.
 *
 * `hosts` holds every HTTPS host that was a candidate: the ones known
 * beforehand and the ones a router named. `router` is null when the routers
 * were not asked. `previous` is the earlier finding, already moved forward to
 * today with `carry`, or null.
 *
 * In order:
 * 1. A host has the file and lets any web page read it: fetchable.
 * 2. A host answered 429 or could not be asked: that is the host managing its
 *    load, not news about the file, so nothing is decided and the earlier
 *    finding stands.
 * 3. No router answered: the same.
 * 4. A host has the file without letting web pages read it, or a router lists
 *    someone: on the network, but not within reach of a web page.
 * 5. A router answered and nobody has it: gone.
 */
export function decide(hosts: HostAnswer[], router: RouterAnswer | null, previous: Finding | null): Decision {
  const open = [...new Set(hosts.filter(readable).map((h) => h.origin))].sort();
  if (open.length > 0) return { finding: { status: LIVE_OK, providers: open, lastSeenDays: 0 }, settled: true };

  if (hosts.some((h) => h.skipped === true || h.status === 429)) return { finding: previous, settled: false };
  if (router === null || router.answered === 0) return { finding: previous, settled: false };

  // A host that cannot be read from a page is no use to the reader, so no places are listed.
  if (hosts.some(has) || router.listed > 0) return { finding: { status: LIVE_UNREACHABLE, providers: [], lastSeenDays: 0 }, settled: true };

  const gone: Finding = { status: LIVE_GONE, providers: [] };
  if (previous?.lastSeenDays !== undefined) gone.lastSeenDays = previous.lastSeenDays;
  return { finding: gone, settled: true };
}
