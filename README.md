<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/mark-dark.svg">
    <img src="docs/images/mark-light.svg" alt="Three stacked books, the middle one yellow" width="90">
  </picture>
</p>

<h1 align="center">Open stacks</h1>

<p align="center">
  A searchable library of public domain books and photos.<br>
  The site and its search index live on a Polkadot chain, and the files come straight from IPFS.
</p>

<p align="center">
  <a href="https://github.com/lovelaced/open-stacks/actions/workflows/ci.yml"><img src="https://github.com/lovelaced/open-stacks/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--or--later-16223a" alt="License: AGPL-3.0-or-later"></a>
</p>

<p align="center"><b><a href="https://open-stacks.paseo.li">Open the library at open-stacks.paseo.li</a></b></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/home-dark.png">
    <img src="docs/images/home-light.png" alt="The first screen: a search box, two shelves to browse, and a few entries marked Available" width="144">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/search-dark.png">
    <img src="docs/images/search-light.png" alt="Seven results for the search cervantes, with the matched word marked in yellow in titles and authors" width="144">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/entry-dark.png">
    <img src="docs/images/entry-light.png" alt="The entry for Meditaciones del Quijote after a download, saying all 3 pieces match the file's address" width="144">
  </picture>
</p>

Open stacks is an experiment in running a library that has no server of its own. It runs on Paseo Next, a Polkadot test network that can be reset at any time, and lists 14,789 files from two collections.

## Find a file and fetch it

- **Search.** Type a title, an author or a subject. The search runs in your browser, which reads only the few pages of the index it needs.
- **See what can be fetched.** Each entry says whether its file could be fetched at the last check, and from where. A scheduled job checks every file twice a week, and **Check again** asks right now.
- **Download and verify.** **Get this file** fetches the file from whoever is sharing it and checks every piece against the file's address before you can save it.
- **Look up an address.** Paste a file's IPFS address (its CID) into the search box. The site finds the entry if the catalog has one, and can fetch and check the file either way.

## What is on the shelves

| Shelf | Files | Rights |
| :---- | :---- | :----- |
| Project Gutenberg, Spanish shelf | 572 books, each a web page you can save | Public domain in the United States |
| Project Apollo Archive | 14,217 photos from the Apollo missions | Public domain |

Both were already on IPFS. The books were put there by the [gutenberg-to-ipfs](https://github.com/ipfs-shipyard/gutenberg-to-ipfs) project, and the photos are in the IPFS community's [dataset list](https://github.com/ipfs/awesome-ipfs). This project lists them and stores none of them.

## How it works

Four parties are involved. A scheduled job builds the index and stores it on the Bulletin chain, a Polkadot chain built for holding data. Your browser reads the site and the index from that chain, and the files come from whichever IPFS hosts have them.

```text
┌──────────────────────┐                        ┌──────────────────────┐
│   a scheduled job    │  index, twice a week   │  the Bulletin chain  │
│   (GitHub Actions)   │───────────────────────►│     (Paseo Next)     │
└──────────┬───────────┘                        └──────────┬───────────┘
           │ asks whether each                the site and │
           │ file is still there        pages of the index │
           ▼                                               ▼
┌──────────────────────┐                        ┌──────────────────────┐
│      IPFS hosts      │   pieces of the file   │     your browser     │
│ (whoever has a file) │───────────────────────►│ (searches, verifies) │
└──────────────────────┘                        └──────────────────────┘
```

Your browser takes nothing on trust. The index is cut into pages of at most 64 KiB, packed into blocks the chain can hold, and every page and block is checked against a hash before it is used. A file arrives as blocks too, and each one is checked against the address you asked for. A text record on the name `open-stacks.paseo` says which index is the current one.

The index is read with byte-range requests to the chain's public IPFS gateway. If the gateway does not answer, the site fetches whole blocks through the chain's RPC instead, which works but downloads whole blocks of up to about 0.5 MB each.

## How big it gets

The live index is 2.56 MB, or 173 bytes an entry. A first visit reads about 38 KiB of it, and a search for an author's name read about 35 KiB more.

That catalog is small, so the design was also measured on made-up catalogs, whose entries carry less text than the real ones. Download figures are the median for one query in a browser that has nothing cached.

| Entries | Index size | Per entry | Look up an address | Search for an exact title |
| :------ | :--------- | :-------- | :----------------- | :------------------------ |
| 1 million | 111 MB | 111 bytes | 30 KiB | 44 KiB |
| 10 million | 1.08 GB | 108 bytes | 22 KiB | 101 KiB |
| 100 million | 10.6 GB | 106 bytes | 43 KiB | 183 KiB |

Lookups stay small because they follow one path down a tree. Text search costs more as the catalog grows, and it has a long tail: at 100 million entries, one title search in ten downloaded more than 800 KiB. The 100 million entry index took 37 minutes to build on one core of a recent laptop, using about 2.4 GB of memory.

These runs served the index from local disk with 20 ms added to every request. Nothing larger than the live catalog has been stored on the chain. To repeat the smallest run, which takes about a minute and a half on that laptop:

```bash
node tools/scale/src/build.ts 1000000 tools/scale/out/s1m
node tools/scale/src/bench.ts tools/scale/out/s1m --rtt 20 --queries 30
```

## Status and limits

Working today: search, browsing a shelf, availability, verified downloads, and looking up an address. It has been tested in Chrome at desktop and phone screen sizes, and little anywhere else.

- It is read-only. There are no accounts and no uploads.
- It lives on a test network. After a reset, the index and the site have to be published again from this repo.
- Search covers titles, authors and subjects, not the text of the books.
- A file is only as available as the hosts sharing it. The site shows when each one was last checked and claims nothing beyond that.
- Books download as web pages to open from disk. The site does not display them.
- It has not been tested inside the Polkadot desktop or mobile apps.

## Run it yourself

You need Node 22.18 or newer, because the tools run TypeScript files directly.

```bash
git clone https://github.com/lovelaced/open-stacks
cd open-stacks
npm ci
npm test                                  # about 10 seconds
node packages/builder/src/cli.ts build    # index data/ into out/, under a second
VITE_LOCAL_INDEX=1 npm run dev --workspace apps/web
```

The last command serves the site at `http://localhost:5173` and the index you built from the same port, so it works with no network. Availability reads "has not been checked yet" there, because the check has not run on your copy.

| Folder | What it holds |
| :----- | :------------ |
| `apps/web` | The site |
| `packages/format` | The index format: page and block layout, text handling, address helpers |
| `packages/builder` | Builds an index from the catalogs in `data/` |
| `packages/reader` | Reads the index in a browser and answers searches |
| `packages/fetcher` | Fetches a file from IPFS hosts over HTTPS and checks every block |
| `packages/probe` | Checks which files can be fetched and writes the result into the index |
| `packages/publisher` | Stores an index on the chain, keeps it renewing, and points the name at it |
| `tools/ingest` | Turns the source listings into the catalogs in `data/` |
| `tools/scale` | Builds made-up catalogs of any size and measures queries against them |
| `tools/spikes` | Scripts and notes from testing what the chain and the public IPFS network allow |

Publishing is done by two GitHub Actions workflows, [publish index](.github/workflows/publish-index.yml) and [deploy site](.github/workflows/deploy-site.yml). They write to the test network with its public development accounts, so they need no secrets. They also write to this project's name, so a copy of the repo has to use a name of its own before running them.

## Credits and license

The catalog data comes from [Project Gutenberg](https://www.gutenberg.org) and the Project Apollo Archive. The site is set in Atkinson Hyperlegible Next, under the SIL Open Font License.

Open stacks is free software under the [GNU Affero General Public License](LICENSE), version 3 or later.
