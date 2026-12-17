// The search box and its results.

import { useEffect, useRef, useState } from 'preact/hooks';
import { LIVE_UNKNOWN, fold, parseCid, tokenize } from '@open-stacks/format';
import type { CollectionInfo, LiveStatus } from '@open-stacks/format';
import type { Hit, StacksIndex } from '@open-stacks/reader';
import { RESULTS_PER_PAGE } from './config.ts';
import { Marked, Status, remember } from './parts.tsx';
import { addressHref, itemHref } from './route.ts';
import type { SearchParams } from './route.ts';
import { ago, byline, extra, formatBytes, formatCount, kindName, languageName } from './text.ts';

interface Props {
  index: StacksIndex | null;
  /** Why the catalog could not be opened, when it could not. */
  failed: string | null;
  onRetry: () => void;
  params: SearchParams;
  onParams: (params: SearchParams) => void;
  /** "collection/id" of the entry that is open, if any. */
  selected: string | null;
}

interface Found {
  hits: Hit[];
  found: number;
  complete: boolean;
  /** Set when the search text was a file address. */
  address: string | null;
}

/** A file address (CID) pasted into the search box, or null. */
function asAddress(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length < 46 || /\s/.test(trimmed) || !/^(Qm|b)/.test(trimmed)) return null;
  try {
    parseCid(trimmed);
    return trimmed;
  } catch {
    return null;
  }
}

const NOUNS: Record<string, [string, string]> = {
  book: ['book', 'books'],
  image: ['photo', 'photos'],
  article: ['article', 'articles'],
  audio: ['recording', 'recordings'],
  video: ['video', 'videos'],
};

function RowStatus({ index, hit }: { index: StacksIndex; hit: Hit }) {
  const [status, setStatus] = useState<LiveStatus | null>(null);
  useEffect(() => {
    let alive = true;
    setStatus(null);
    index.liveness(hit.segment, hit.doc).then(
      (l) => alive && setStatus(l.status),
      () => alive && setStatus(LIVE_UNKNOWN),
    );
    return () => {
      alive = false;
    };
  }, [index, hit.segment, hit.doc]);
  // Keep the row's height steady while the answer is on its way.
  return status === null ? <span class="status status-wait" aria-hidden="true" /> : <Status status={status} />;
}

export function SearchView({ index, failed, onRetry, params, onParams, selected }: Props) {
  const [found, setFound] = useState<Found | null>(null);
  const [busy, setBusy] = useState(false);
  const [trouble, setTrouble] = useState(false);
  const [limit, setLimit] = useState(RESULTS_PER_PAGE);
  const [again, setAgain] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const first = useRef(true);

  const collections: CollectionInfo[] = index?.root.collections ?? [];
  const within = collections.find((c) => c.id === params.collection) ?? null;
  const words = tokenize(params.q);
  const typing = params.q !== '' && !/\s$/.test(params.q) ? (words.pop() ?? null) : null;

  // A new question starts from the first page again.
  useEffect(() => setLimit(RESULTS_PER_PAGE), [params.q, params.collection]);

  useEffect(() => {
    if (!index) return;
    const controller = new AbortController();
    const wait = first.current || params.q === '' ? 0 : 140;
    first.current = false;
    setBusy(true);
    const timer = setTimeout(async () => {
      try {
        const address = asAddress(params.q);
        if (address) {
          const hits = await index.byCid(address, controller.signal);
          remember(index, hits);
          if (!controller.signal.aborted) setFound({ hits, found: hits.length, complete: true, address });
        } else {
          const result = await index.search(params.q, {
            limit,
            asYouType: true,
            signal: controller.signal,
            ...(params.collection ? { collection: params.collection } : {}),
          });
          remember(index, result.hits);
          if (!controller.signal.aborted) setFound({ hits: result.hits, found: result.found, complete: result.complete, address: null });
        }
        if (!controller.signal.aborted) setTrouble(false);
      } catch {
        if (!controller.signal.aborted) setTrouble(true);
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    }, wait);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [index, params.q, params.collection, limit, again]);

  const asked = params.q.trim() !== '';
  const overlay = index?.root.overlay ?? null;

  return (
    <div class="search">
      <form
        class="search-form"
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          input.current?.blur();
        }}
      >
        <label class="visually-hidden" for="q">
          Search the catalog
        </label>
        <input
          id="q"
          ref={input}
          class="search-input"
          type="search"
          value={params.q}
          placeholder={within ? `Search ${within.name}` : 'Search titles, authors and subjects'}
          autocomplete="off"
          autocapitalize="off"
          spellcheck={false}
          enterkeyhint="search"
          onInput={(event) => onParams({ ...params, q: (event.target as HTMLInputElement).value })}
        />
        <span class={`search-busy ${busy && asked ? 'is-on' : ''}`} aria-hidden="true" />
      </form>

      {within && (
        <p class="within">
          Searching only {within.name}.{' '}
          <button class="link" type="button" onClick={() => onParams({ ...params, collection: '' })}>
            Search everything
          </button>
        </p>
      )}

      {!index && !failed && <p class="quiet">Opening the catalog…</p>}

      {failed && (
        <div class="notice">
          <p>
            The catalog could not be opened. It is stored on a test network that is sometimes out of reach or being reset.
          </p>
          <button class="button" type="button" onClick={onRetry}>
            Try again
          </button>
        </div>
      )}

      {index && !asked && !within && (
        <>
          <p class="quiet">
            {formatCount(index.docCount)} files to search.{' '}
            {overlay ? `Availability last checked ${ago(overlay.asOf)}.` : 'Availability has not been checked yet.'}
          </p>
          <h2 class="section-title">Browse a shelf</h2>
          <ul class="shelves">
            {collections.map((c) => (
              <li key={c.id}>
                <button class="shelf" type="button" onClick={() => onParams({ q: '', collection: c.id })}>
                  <span class="shelf-name">{c.name}</span>
                  <span class="shelf-count">{formatCount(c.count)}</span>
                  <span class="shelf-about">{c.description}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}

      {index && trouble && (
        <div class="notice">
          <p>The search could not reach the catalog just now.</p>
          <button class="button" type="button" onClick={() => setAgain((n) => n + 1)}>
            Try again
          </button>
        </div>
      )}

      {index && found && !trouble && (
        <section aria-live="polite" aria-busy={busy}>
          <h2 class="section-title">{heading(found, asked, within, params.q)}</h2>

          {found.address && found.hits.length === 0 && (
            <div class="notice">
              <p>This address is not in the catalog. You can still try to fetch the file it points to.</p>
              <a class="button" href={addressHref(found.address)}>
                Try this address
              </a>
            </div>
          )}

          {!found.address && found.hits.length === 0 && asked && (
            <p class="quiet">
              {found.complete
                ? 'Check the spelling, or try fewer words.'
                : 'Nothing among the best known entries matched. Adding a word usually narrows it down.'}
            </p>
          )}

          <ol class="rows">
            {found.hits.map((hit) => {
              const r = hit.record;
              const by = byline(r);
              const note = extra(r, 'description');
              const meta = [kindName(r.kind), languageName(r.language), r.size >= 0 ? formatBytes(r.size) : ''].filter((part) => part !== '').join(', ');
              const key = `${r.collection}/${r.id}`;
              return (
                <li key={key}>
                  <a class="row" href={itemHref(r.collection, r.id)} aria-current={selected === key ? 'true' : undefined}>
                    <span class="row-title">
                      <Marked text={r.title} words={words} prefix={typing} />
                    </span>
                    {by !== '' && (
                      <span class="row-by">
                        <Marked text={by} words={words} prefix={typing} />
                      </span>
                    )}
                    {note !== '' && <span class="row-note">{note}</span>}
                    <span class="row-foot">
                      <span class="row-meta">{meta}</span>
                      <RowStatus index={index} hit={hit} />
                    </span>
                  </a>
                </li>
              );
            })}
          </ol>

          {(found.hits.length < found.found || (!found.complete && found.hits.length > 0)) && (
            <button class="button button-quiet more" type="button" disabled={busy} onClick={() => setLimit((n) => n + RESULTS_PER_PAGE)}>
              {busy ? 'Looking…' : 'Show more'}
            </button>
          )}
        </section>
      )}
    </div>
  );
}

function heading(found: Found, asked: boolean, within: CollectionInfo | null, q: string): string {
  const shown = found.hits.length;
  if (found.address) return shown === 0 ? 'No entry has this address' : shown === 1 ? 'The entry with this address' : `${shown} entries share this address`;
  if (!asked) {
    if (!within) return 'A few to start with';
    const noun = NOUNS[found.hits[0]?.record.kind ?? '']?.[1] ?? 'files';
    return `${formatCount(within.count)} ${noun}, best known first`;
  }
  if (shown === 0) return `Nothing matches “${q.trim()}”`;
  if (found.complete) return found.found === 1 ? '1 result' : `${formatCount(found.found)} results`;
  if (found.found > shown) return `${formatCount(shown)} of at least ${formatCount(found.found)} matches, best known first`;
  return `${formatCount(shown)} matches so far, best known first`;
}

/** Used by the tests: the folded words a query is made of. */
export function queryWords(q: string): string[] {
  return tokenize(q).map(fold);
}
