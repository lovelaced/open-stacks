// Talks to a Bulletin chain node: reads what is stored and sends transactions.
//
// Calls go through polkadot-api's untyped interface on purpose. The testnet's
// runtime changes often, and generated types would pin this to one version of it.

import { createClient, Enum } from 'polkadot-api';
import type { PolkadotClient } from 'polkadot-api';
import { getTxCreator } from 'polkadot-api/tx-creator';
import { getWsProvider } from 'polkadot-api/ws';
import { sr25519CreateDerive } from '@polkadot-labs/hdkd';
import { DEV_PHRASE, entropyToMiniSecret, mnemonicToEntropy, ss58Address, ss58Decode } from '@polkadot-labs/hdkd-helpers';
import type { Allowance, Held } from './plan.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

export interface Account {
  /** Derivation path from the public development phrase, for example "//Eve". */
  path: string;
  address: string;
  signer: Loose;
}

/**
 * An account derived from the well-known development phrase. Anyone can derive
 * the same key, which is fine on a testnet that hands out free storage and means
 * no secret has to be kept anywhere.
 */
export function devAccount(path: string): Account {
  const derive = sr25519CreateDerive(entropyToMiniSecret(mnemonicToEntropy(DEV_PHRASE)));
  const keypair = derive(path);
  return {
    path,
    address: ss58Address(keypair.publicKey),
    signer: getTxCreator(keypair.publicKey, 'Sr25519', (input: Uint8Array) => keypair.sign(input)),
  };
}

export type At = 'best' | 'finalized';

/** Whether two addresses are the same account. Chains print one key in different address formats. */
export function sameAccount(a: string, b: string): boolean {
  try {
    const [keyA] = ss58Decode(a);
    const [keyB] = ss58Decode(b);
    return keyA.length === keyB.length && keyA.every((byte, i) => byte === keyB[i]);
  } catch {
    return false;
  }
}

export interface Registration {
  digest: string;
  /** True until the first renewal, paid for at registration, has happened. The chain refuses to cancel before that. */
  prepaid: boolean;
}

export interface Sent {
  block: number;
  seconds: number;
}

const hex = (digest: string): string => (digest.startsWith('0x') ? digest : `0x${digest}`);

function describe(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? v.toString() : v));
}

export class Chain {
  private readonly client: PolkadotClient;
  private readonly api: Loose;

  private constructor(client: PolkadotClient) {
    this.client = client;
    this.api = client.getUnsafeApi();
  }

  static connect(ws: string): Chain {
    return new Chain(createClient(getWsProvider(ws)));
  }

  close(): void {
    this.client.destroy();
  }

  async head(at: At): Promise<number> {
    if (at === 'finalized') return (await this.client.getFinalizedBlock()).number;
    const best = await this.client.getBestBlocks();
    return best[0]!.number;
  }

  async retention(): Promise<number> {
    return Number(await this.api.query.TransactionStorage.RetentionPeriod.getValue());
  }

  /** Which of these blocks the chain holds, and whether each is set to renew. */
  async held(digests: string[], at: At): Promise<Map<string, Held>> {
    const out = new Map<string, Held>();
    const step = 64;
    for (let i = 0; i < digests.length; i += step) {
      const part = digests.slice(i, i + step);
      const found = await Promise.all(
        part.map(async (digest) => {
          const [entry, renewal] = await Promise.all([
            this.api.query.TransactionStorage.TransactionByContentHash.getValue(hex(digest), { at }),
            this.api.query.DataRenewal.Renewals.getValue(hex(digest), { at }),
          ]);
          return { digest, entry, renewal };
        }),
      );
      for (const { digest, entry, renewal } of found) {
        if (entry === undefined || entry === null) continue;
        out.set(digest, { block: Number(entry[0]), renewedBy: renewal ? String(renewal.account) : null });
      }
    }
    return out;
  }

  /** Every block an account has set to renew. Reads the chain's whole renewal list. */
  async renewalsOf(address: string, at: At): Promise<Registration[]> {
    const entries: Loose[] = await this.api.query.DataRenewal.Renewals.getEntries({ at });
    const out: Registration[] = [];
    for (const entry of entries) {
      if (!sameAccount(String(entry.value.account), address)) continue;
      const key = entry.keyArgs[0];
      const text: string = typeof key === 'string' ? key : key.asHex();
      out.push({ digest: text.replace(/^0x/, ''), prepaid: Boolean(entry.value.paid) });
    }
    return out;
  }

  cancelRenewalTx(digest: string): Loose {
    return this.api.tx.DataRenewal.disable_auto_renew({ content_hash: hex(digest) });
  }

  async allowance(address: string, at: At): Promise<Allowance | null> {
    const found = await this.api.query.TransactionStorage.Authorizations.getValue(Enum('Account', address), { at });
    if (!found) return null;
    return {
      expiration: Number(found.expiration),
      transactions: Number(found.extent.transactions),
      transactionsAllowance: Number(found.extent.transactions_allowance),
      bytes: BigInt(found.extent.bytes),
      bytesAllowance: BigInt(found.extent.bytes_allowance),
    };
  }

  async nextNonce(address: string): Promise<number> {
    return Number(await this.client._request('system_accountNextIndex', [address]));
  }

  storeTx(bytes: Uint8Array): Loose {
    return this.api.tx.TransactionStorage.store({ data: bytes });
  }

  registerRenewalTx(digest: string): Loose {
    return this.api.tx.DataRenewal.enable_auto_renew({ content_hash: hex(digest) });
  }

  authorizeTx(who: string, transactions: number, bytes: bigint): Loose {
    return this.api.tx.TransactionStorage.authorize_account({ who, transactions, bytes });
  }

  refreshTx(who: string): Loose {
    return this.api.tx.TransactionStorage.refresh_account_authorization({ who });
  }

  /** Send a transaction and wait until it is in a best block ("included") or final. */
  send(tx: Loose, account: Account, label: string, options: { nonce?: number; until?: 'inBestBlock' | 'finalized'; timeoutMs?: number } = {}): Promise<Sent> {
    const until = options.until ?? 'inBestBlock';
    const timeoutMs = options.timeoutMs ?? 240_000;
    const started = Date.now();
    return new Promise<Sent>((resolve, reject) => {
      // eslint-disable-next-line prefer-const
      let subscription: { unsubscribe(): void } | undefined;
      const timer = setTimeout(() => {
        subscription?.unsubscribe();
        reject(new Error(`${label}: no ${until === 'finalized' ? 'finality' : 'inclusion'} after ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      subscription = tx.createSubmitAndWatch(account.signer, options.nonce === undefined ? {} : { nonce: options.nonce }).subscribe({
        next: (event: Loose) => {
          if (event.type !== until) return;
          clearTimeout(timer);
          subscription?.unsubscribe();
          if (event.ok === false) {
            reject(new Error(`${label}: refused by the chain: ${describe(event.dispatchError)}`));
            return;
          }
          resolve({ block: Number(event.block?.number), seconds: (Date.now() - started) / 1000 });
        },
        error: (error: Loose) => {
          clearTimeout(timer);
          reject(new Error(`${label}: ${error?.message ?? describe(error)}`));
        },
      });
    });
  }

  /** Wait until the finalized chain has reached `block`. */
  async finalizedPast(block: number, timeoutMs = 180_000): Promise<void> {
    const started = Date.now();
    while ((await this.head('finalized')) < block) {
      if (Date.now() - started > timeoutMs) throw new Error(`block ${block} was not finalized within ${Math.round(timeoutMs / 1000)} s`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}
