# Stage 0 results

Checks run against Paseo Next (`bulletin-paseo` 1000030) with public dev keys. Raw output of each run is written to `tools/spikes/out/` (not committed).

## Spike 1: what a page can reach from inside the paseo.li frame (2026-12-16) — confirmed in headless Chrome, real phone pending

Page: `page/index.html`, deployed to `https://open-stacks-spike.paseo.li/`. Checked with `check-page.mjs` (Chrome 159, headless) at 390 and 1280 wide. 18 of 18 checks passed at both sizes.

| Area | Result |
|---|---|
| Public IPFS providers | `main2.ezpdpz.net`, `a-fil-http.aur.lu`, `trustless.filebase.io` and `gateway-v1.pinata.cloud` each returned a raw block that matched its hash, in 1.2 to 3.0 s |
| Recursive gateways | `ipfs.filebase.io` and `ipfs.orbitor.dev` returned a hash-matching raw block in 1.3 to 2.8 s |
| Provider lookup | `delegated-ipfs.dev` listed 18 providers (2 with HTTPS), `cid.contact` listed 6 (2 with HTTPS) |
| Bulletin gateway | Whole block under a public IPFS CID: ok. Byte range: HTTP 206 |
| Bulletin node | One block over HTTPS (`bitswap_v1_get`): ok. WebSocket: ok |
| Name lookup endpoint | `eth_chainId` on `eth-rpc-paseo-next.polkadot.io`: ok |
| Browser storage | Local storage, IndexedDB, Cache storage and the private file system all work, and all are empty again after a reload |
| Workers | A background worker starts |

What this settles:

- Outbound `fetch` and WebSocket from the product frame are not restricted on `paseo.li`.
- Nothing persists across a reload. The product frame is `credentialless`. Caches are in-memory only.
- The page is served from `https://<label>.app.paseo.li/` inside a frame with `sandbox="allow-scripts allow-same-origin allow-forms allow-pointer-lock allow-downloads allow-popups"`. Downloads and new tabs are allowed. `crossOriginIsolated` is false.

Things to design around:

- **Cold start is slow and it is the host's doing.** In its default mode the host looks the name up through a light client. In headless Chrome that took about 45 s before the product frame appeared, for a 13 KB page. The alternate link form `https://paseo.li/<label>?network=paseo-next-v2&chainBackend=rpc-gateway` should be measured before we choose which link to share.
- **On a phone the host puts a bar at the bottom** and, on first visit, a "Get Polkadot Desktop" banner above it. Page content needs bottom padding so nothing important sits under them.
- **Name ownership:** this machine has a `bulletin-deploy login` session, so the tool handed `open-stacks-spike.paseo` to that signed-in account after registering it. CI has no session, so names registered there stay with the shared dev key.

Still to do: Erin opens the page on the Pixel and confirms the same 18 checks and the download button.

## Spike 4: the pointer to the current index (2026-12-16) — confirmed, and simpler than planned

Scripts: `pointer-read.mjs` for reads, `@parity/dotns-cli@3.0.1` for writes.

- `open-stacks.paseo` is registered and owned by the shared dev account (`5DfhGyQd…`, EVM `0x35cd…8d20`), which is the same account `bulletin-deploy` uses when nobody is signed in.
- A **text record** on that name works as the pointer: `dotns text set open-stacks index-root <cid> --env paseo-v2 --allow-dev-account` finalized in 34 s, and the page-style read (`eth_call` of `text(bytes32,string)` on the content resolver over HTTPS) returned the value in 0.3 s. **No second name is needed.** The site is the name's contenthash and the index root is its `index-root` text record.
- Reading a contenthash the same way works too: `open-stacks-spike.paseo` resolved to its site CID in 1.4 s.
- Contract addresses and endpoints come from the signed stack descriptor at `https://stack-paseo-next.parity-testnet.parity.io/.well-known/trinity-stack.json` (served with open CORS): content resolver `0x7f74d7cd50f5a834270e2ad395a01b01891ab37d`, name lookup endpoint `https://eth-rpc-paseo-next.polkadot.io`.

Things to design around:

- **The shared dev account is busy.** The first registration attempt failed as `Invalid: Stale` because someone else used the account's transaction counter at the same moment. `dotns register retry open-stacks` finished it. Every name service write needs a retry, and a dedicated key would remove the problem.
- **Deploying from this machine would change the owner.** With a `bulletin-deploy login` session present, a deploy ends by handing the name to the signed-in account, after which CI could no longer update it. Setting `XDG_STATE_HOME` does not hide the session on macOS. Until that is solved, deploy `open-stacks.paseo` from CI only.

## Spike 2: store and read round trip (2026-12-16) — confirmed

Script: `store-roundtrip.mjs`. Account `//OpenStacks//spike`, authorized by `//Eve`.

| Block | CID | Stored as | Chain entry | Gateway | RPC | Range read |
|---|---|---|---|---|---|---|
| Small blob | `bafk2bzacedwcvtrl4ilcpfherlgzgmshuemkvsamlpbpknx6w2jo4pojt3xye` | blake2b-256, raw (default `store`) | yes | ok | ok | 206 |
| Book directory from public IPFS | `bafybeihed26taimp56vqnlxexlmxbbofukxh4j2rm7wftvpggmmp3iw2r4` | sha2-256, dag-pb | yes | ok | ok | 206 |
| Book file root from public IPFS | `bafybeig6owg4dthc7rzve5x7k6xfqn3usyogvrxomusx2sklkc5elcodey` | sha2-256, dag-pb | yes | ok | ok | 206 |

- A block copied from public IPFS and stored with `store_with_cid_config` is served by Bulletin under its native CID.
- Reads took 0.4 to 1.9 s through the gateway and 0.4 to 1.1 s through `bitswap_v1_get` over HTTPS.
- Waiting for finality costs about 37 s per transaction. Inclusion in a best block takes about 4 s.
- An authorization looks like `{ transactions, transactions_allowance, bytes, extra, bytes_allowance }` plus an `expiration` block 201,600 blocks ahead. `extra` appears to be the permanent (renewed) byte count.

## Spike 5: storing many blocks quickly (2026-12-16) — batching replaced by explicit nonces

Script: `renew-and-batch.mjs`.

- `Utility.batch_all` of two `store` calls is rejected as `Invalid: Payment`. The feeless rule covers a direct `store` only, and the account holds no balance. **One store per transaction.**
- Three stores sent together with explicit nonces `n`, `n+1`, `n+2` landed in the same chain block 4.2 s later, and all three are indexed and retrievable. **The publisher manages nonces itself and sends stores in parallel.**
- Chain state queries read the finalized block by default. A store is visible there about 30 s after inclusion, so "stored" checks must wait for finality or read at the best block.

## Spike 3: renewal (2026-12-16) — works, with one thing still to observe

- `DataRenewal.enable_auto_renew(content_hash)` succeeded and created a registration `{ recurring: true, paid: true }`.
- `DataRenewal.renew(ContentHash)` succeeded and created a one-shot registration `{ recurring: false, paid: true }`.
- `DataRenewal.force_renew(ContentHash)` renewed at once: the chain entry moved from block 3212218 to 3212232.
- All three are feeless and draw on the same authorization as `store`.

Consequences for the publisher:

- Store each pack once, then register auto-renew for it. No re-upload on a schedule.
- The first renewal cycle is prepaid. Later cycles charge the owner's authorization, and a registration is dropped if the authorization has expired or run out. **The account's authorization has to be refreshed before it expires (every 14 days), and its byte allowance has to cover everything kept alive.**

Not yet observed: an auto-renewal firing at the end of a retention period. The first registered blob reaches that point around block 3413788 (about 2026-12-31). Check `TransactionByContentHash` for `bafk2bzacedwcvtrl4ilcpfherlgzgmshuemkvsamlpbpknx6w2jo4pojt3xye` after that date.

## Spike 6: keeping an authorization alive (2026-12-17) — confirmed

Script: `refresh-authorization.mjs`, against the spike account `//OpenStacks//spike`, signed by `//Eve` (one of the three authorizers).

| Step | Result |
|---|---|
| Before | expires at block 3,413,782 (200,767 blocks left); 10 of 50 transactions and 457 of 8,388,608 bytes used |
| `refresh_account_authorization` | finalized in 35.8 s. Expiry moved to 3,414,621, which is the block it ran in plus 201,600. Counters and allowances unchanged |
| `authorize_account` with 5 transactions and 1,024 bytes | finalized in 36.9 s. Allowances grew to 55 and 8,389,632. Expiry did not move |

What this means for the publisher:

- An authorization can be kept alive forever by refreshing it more often than every 14 days. Renewals are charged to the account's authorization when they fire, so a lapsed authorization is how renewed data gets dropped. The publisher refreshes on every run and fails loudly when fewer than 5 days are left.
- A top-up adds to the allowance and does not extend the expiry, so growing the index needs both calls.
- Both calls are free for the authorizers on this testnet.
