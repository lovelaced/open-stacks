/**
 * Where blocks come from during one `open` call and the streams made from it.
 *
 * Order for a block:
 *
 * 1. Sticky: the source that answered the root. Many nodes only announce
 *    root CIDs, so whoever had the root is the best bet for the children,
 *    and asking one source keeps traffic down. If it merely lacks a block
 *    (HTTP 404, or the chain node saying so) it stays first in line. If it
 *    fails any other way (throttling, timeout, wrong bytes), whoever fills
 *    in takes its place.
 * 2. The caller's hints, plus the Bulletin gateway when the record is
 *    mirrored there.
 * 3. The Bulletin RPC endpoint, same condition.
 * 4. The configured recursive gateways. The provider lookup for the root CID
 *    starts alongside this step, since by now either there were no hints or
 *    none of them answered.
 * 5. The HTTPS providers the routers listed for the root CID.
 *
 * Each step races its sources and the next step only starts when the whole
 * step failed. An origin is asked at most once per block.
 */
import type { Env, Won } from './blocks.ts';
import { classify, raceBlock } from './blocks.ts';
import type { CID } from './cid.ts';
import { HASH_IDENTITY, MAX_BLOCK_BYTES } from './cid.ts';
import type { Attempt } from './errors.ts';
import { FetchError, throwIfAborted } from './errors.ts';
import type { ProviderLookup } from './routing.ts';
import { lookupProviders } from './routing.ts';
import type { Source } from './types.ts';

export interface Plan {
  hints: Source[];
  bulletinGateways: Source[];
  bulletinRpc: Source[];
  gateways: Source[];
  routers: string[];
  routerTimeoutMs: number;
}

export class Session {
  /** Origins that have served checked blocks, in order of first use. */
  readonly used: string[] = [];
  readonly signal: AbortSignal | undefined;
  private readonly env: Env;
  private readonly plan: Plan;
  private readonly root: CID;
  private sticky: Source[] = [];
  private providers: Promise<{ lookup: ProviderLookup; sources: Source[] }> | undefined;

  constructor(env: Env, plan: Plan, root: CID, signal: AbortSignal | undefined) {
    this.env = env;
    this.plan = plan;
    this.root = root;
    this.signal = signal;
  }

  /** Looks up providers for the root CID once per session. Never rejects. */
  private findProviders(): Promise<{ lookup: ProviderLookup; sources: Source[] }> {
    this.providers ??= lookupProviders(
      { fetch: this.env.net.fetch, timeoutMs: this.plan.routerTimeoutMs },
      this.plan.routers,
      this.root.toString(),
      this.signal,
    )
      // The lookup can finish after its result stopped mattering, so it must not be able to reject unseen.
      .catch((): ProviderLookup => ({ https: [], total: 0, answered: 0, attempts: [] }))
      .then((lookup) => ({
        lookup,
        sources: lookup.https.map((p): Source => ({ origin: p.origin, kind: 'gateway' })),
      }));
    return this.providers;
  }

  /** Fetches and checks one block. `signal` defaults to the session's. */
  async get(cid: CID, signal: AbortSignal | undefined = this.signal): Promise<Uint8Array> {
    const text = cid.toString();
    throwIfAborted(signal, text);
    if (cid.multihash.code === HASH_IDENTITY) {
      // The CID carries the bytes itself, so there is nothing to fetch or check.
      if (cid.multihash.digest.length > MAX_BLOCK_BYTES) throw new FetchError('too-large', { cid: text });
      return cid.multihash.digest;
    }

    const { plan } = this;
    const attempts: Attempt[] = [];
    const asked = new Set<string>();
    const race = (sources: readonly Source[]): Promise<Won | undefined> => {
      const fresh = sources.filter((s) => !asked.has(s.origin));
      for (const s of fresh) asked.add(s.origin);
      return raceBlock(this.env, cid, fresh, signal, attempts);
    };

    // A CID whose hash cannot be checked is refused by the first race, before any request.
    const sticky = this.sticky;
    let won = await race(sticky);
    const stickyJustLacksIt =
      !won && sticky.length > 0 && attempts.every((a) => a.status === 404 || a.status === 410 || a.outcome === 'rpc-error');
    won ??= await race([...plan.hints, ...plan.bulletinGateways]);
    won ??= await race(plan.bulletinRpc);

    let lookup: ProviderLookup | undefined;
    if (!won) {
      const pending = this.findProviders();
      won = await race(plan.gateways);
      if (!won) {
        const found = await pending;
        throwIfAborted(signal, text);
        lookup = found.lookup;
        won = await race(found.sources);
      }
    }

    if (!won) {
      throw classify(cid, attempts, lookup && { ...lookup, servedBefore: this.used.length > 0 });
    }
    const winner = won.source;
    const filledIn = !sticky.some((s) => s.origin === winner.origin);
    // Replacing instead of adding keeps it to one source asked first, not two.
    if (filledIn && !stickyJustLacksIt) this.sticky = [winner];
    if (!this.used.includes(winner.origin)) this.used.push(winner.origin);
    return won.bytes;
  }
}
