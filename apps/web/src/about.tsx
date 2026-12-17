// What the site is and how far to trust it, in plain words.

import type { StacksIndex } from '@open-stacks/reader';
import { ago, formatCount } from './text.ts';

export function About({ index, backHref }: { index: StacksIndex | null; backHref: string }) {
  const overlay = index?.root.overlay ?? null;
  return (
    <article class="item prose">
      <a class="back" href={backHref}>
        Back to results
      </a>
      <h1 class="item-title">How this works</h1>
      <p>
        Open stacks is a catalog of free books and photos that people share on IPFS, a network where files are passed along by whoever has a copy. You can
        search it, see what can be fetched right now, and download a file knowing it is the one that was listed.
      </p>

      <h2>The catalog has no server behind it</h2>
      <p>
        This site and its search index are stored on the Bulletin chain, a public network in the Polkadot family that is built for holding data. Searching
        happens in your browser: it downloads only the small parts of the index a search needs and looks through them itself. Your search words are not sent anywhere. Whoever serves the index can see which parts were asked
        for, but not what you typed.
      </p>

      <h2>The files stay with the people sharing them</h2>
      <p>
        When you get a file, your browser fetches it straight from computers that hold a copy. Every file has an address worked out from its contents, called
        a CID. Each piece that arrives is checked against that address, and a piece that does not match is thrown away. So it does not matter who sent it:
        what you end up with is exactly the file the catalog lists.
      </p>

      <h2>Availability is a snapshot</h2>
      <p>
        Every so often a check goes through the catalog and asks whether each file can be fetched.{' '}
        {overlay ? `The last one finished ${ago(overlay.asOf)}.` : 'None has run on this catalog yet.'} “Available” means the file could be fetched at that
        moment. Things change, so each entry has a button to check again on the spot.
      </p>

      {index && index.root.collections.length > 0 && (
        <>
          <h2>What is on the shelves</h2>
          <ul class="plain">
            {index.root.collections.map((c) => (
              <li key={c.id}>
                <strong>{c.name}</strong>, {formatCount(c.count)} files. {c.description} {c.licence}{' '}
                <a href={c.sourceUrl} target="_blank" rel="noopener noreferrer">
                  Where it comes from
                </a>
              </li>
            ))}
          </ul>
          <p>Only material that is free to share is listed.</p>
        </>
      )}

      <h2>What to expect</h2>
      <ul class="plain">
        <li>This runs on a test network. It can be reset, and when that happens the catalog is unreachable until it has been published again.</li>
        <li>Some files are shared by a single volunteer. If their computer is off, the file cannot be fetched until someone shares it again.</li>
        <li>Books are saved as web pages for you to open. The site does not display them itself.</li>
      </ul>
    </article>
  );
}

/** Shown beside the results on a wide screen when no entry is open. */
export function Welcome() {
  return (
    <div class="welcome prose">
      <h2>A library with no building</h2>
      <p>
        The catalog is stored on a blockchain. The books and photos are shared by people around the world, and your browser fetches them directly and
        checks every piece.
      </p>
      <p>
        Pick an entry on the left to see whether it can be fetched right now. <a href="#/about">How this works</a>
      </p>
    </div>
  );
}
