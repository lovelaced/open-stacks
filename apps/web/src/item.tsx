// One entry: what it is, whether it can be fetched right now, and fetching it.

import { useEffect, useRef, useState } from 'preact/hooks';
import { LIVE_GONE, LIVE_OK, LIVE_UNKNOWN, LIVE_UNREACHABLE, parseCid } from '@open-stacks/format';
import type { CollectionInfo, IndexRecord, LiveStatus } from '@open-stacks/format';
import type { Hit, Liveness, StacksIndex } from '@open-stacks/reader';
import { download, fetcher, hostName } from './download.ts';
import type { Download, Wanted } from './download.ts';
import { Status, recall } from './parts.tsx';
import { itemHref } from './route.ts';
import { byline, checkedWords, extra, fileName, formatBytes, formatCount, kindName, languageName } from './text.ts';

function places(origins: string[]): string {
  const names = origins.map(hostName);
  if (names.length === 0) return '';
  if (names.length === 1) return names[0]!;
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]} and ${names.length - 1} other places`;
}

/** The bar that fills as pieces arrive and pass their check. One segment per piece, up to a limit. */
function Pieces({ bytes, total, done }: { bytes: number; total: number | undefined; done: boolean }) {
  const count = total === undefined ? 12 : Math.max(1, Math.min(40, Math.ceil(total / 262_144)));
  const filled = done ? count : total === undefined || total === 0 ? 0 : (bytes / total) * count;
  return (
    <div class={`pieces ${total === undefined && !done ? 'is-unknown' : ''} ${done ? 'is-done' : ''}`} aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <span class="piece" key={i}>
          <span class="piece-fill" style={{ '--i': i, transform: `scaleX(${Math.max(0, Math.min(1, filled - i))})` }} />
        </span>
      ))}
    </div>
  );
}

interface FetchPanelProps {
  wanted: Wanted;
  hints: string[];
  saveAs: string;
  /** Size in bytes when the catalog knows it, else -1. */
  size: number;
}

export function FetchPanel({ wanted, hints, saveAs, size }: FetchPanelProps) {
  const [state, setState] = useState<Download>({ phase: 'idle' });
  const [url, setUrl] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  const frame = useRef(0);
  const latest = useRef<Download>({ phase: 'idle' });

  // Start over when the panel is shown for a different file, and stop any download on the way out.
  useEffect(() => {
    setState({ phase: 'idle' });
    return () => {
      controller.current?.abort();
      cancelAnimationFrame(frame.current);
    };
  }, [wanted.cid, wanted.path]);

  useEffect(() => {
    if (state.phase !== 'done') {
      setUrl(null);
      return;
    }
    const made = URL.createObjectURL(state.blob);
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [state]);

  const start = (): void => {
    controller.current?.abort();
    const mine = new AbortController();
    controller.current = mine;
    void download(
      wanted,
      hints,
      (next) => {
        if (mine.signal.aborted && next.phase !== 'idle') return;
        latest.current = next;
        // Progress can arrive many times a second. Paint it once a frame.
        if (next.phase === 'fetching') {
          cancelAnimationFrame(frame.current);
          frame.current = requestAnimationFrame(() => setState(latest.current));
        } else {
          cancelAnimationFrame(frame.current);
          setState(next);
        }
      },
      mine.signal,
    );
  };

  const isImage = wanted.mediaType.startsWith('image/');
  const isPage = wanted.mediaType === 'text/html';
  const big = size > 50_000_000;

  return (
    <section class="fetch" aria-live="polite">
      {state.phase === 'idle' && (
        <>
          <button class="button button-main" type="button" onClick={start}>
            Get this file{size >= 0 ? `, ${formatBytes(size)}` : ''}
          </button>
          <p class="fine">
            {big ? 'This is a large download. ' : ''}
            It comes straight from whoever is sharing it, and every piece is checked against the file's address before it is kept.
          </p>
        </>
      )}

      {state.phase === 'finding' && (
        <>
          <Pieces bytes={0} total={undefined} done={false} />
          <p class="fetch-line">Looking for someone who has it…</p>
          <button class="button button-quiet" type="button" onClick={() => controller.current?.abort()}>
            Cancel
          </button>
        </>
      )}

      {state.phase === 'fetching' && (
        <>
          <Pieces bytes={state.bytes} total={state.total} done={false} />
          <p class="fetch-line">
            {formatBytes(state.bytes)}
            {state.total !== undefined ? ` of ${formatBytes(state.total)}` : ''}, {formatCount(state.pieces)} {state.pieces === 1 ? 'piece' : 'pieces'} checked
            {state.sources.length > 0 ? `, from ${places(state.sources)}` : ''}
          </p>
          <button class="button button-quiet" type="button" onClick={() => controller.current?.abort()}>
            Cancel
          </button>
        </>
      )}

      {state.phase === 'done' && (
        <>
          <Pieces bytes={state.blob.size} total={state.blob.size} done={true} />
          <p class="fetch-line fetch-ok">
            Checked. {state.pieces === 1 ? 'The one piece matches' : `All ${formatCount(state.pieces)} pieces match`} the file's address
            {state.sources.length > 0 ? `. It came from ${places(state.sources)}.` : '.'}
          </p>
          {url && isImage && <img class="preview" src={url} alt="" />}
          {url && (
            <a class="button button-main" href={url} download={saveAs}>
              Save {isImage ? 'photo' : 'file'}, {formatBytes(state.blob.size)}
            </a>
          )}
          {url && isPage && <p class="fine">Books are saved as web pages. Open the saved file in your browser to read it.</p>}
        </>
      )}

      {state.phase === 'failed' && (
        <div class="notice">
          <p>{state.message}</p>
          {state.canRetry && (
            <button class="button" type="button" onClick={start}>
              Try again
            </button>
          )}
        </div>
      )}
    </section>
  );
}

interface Checked {
  status: LiveStatus;
  origins: string[];
}

/** Ask right now who can serve the file, starting with the places the last check found. */
async function checkNow(cid: string, known: string[], signal: AbortSignal): Promise<Checked> {
  const first = known.length > 0 ? await fetcher.probe(cid, known, signal) : [];
  const answering = first.filter((p) => p.ok).map((p) => p.origin);
  if (answering.length > 0) return { status: LIVE_OK, origins: answering };
  let listed: string[];
  try {
    listed = [...new Set((await fetcher.findProviders(cid, signal)).map((p) => p.origin))];
  } catch {
    return { status: LIVE_UNKNOWN, origins: [] };
  }
  if (listed.length === 0) return { status: LIVE_GONE, origins: [] };
  const second = await fetcher.probe(cid, listed, signal);
  const ok = second.filter((p) => p.ok).map((p) => p.origin);
  return ok.length > 0 ? { status: LIVE_OK, origins: ok } : { status: LIVE_UNREACHABLE, origins: [] };
}

function Availability({ cid, liveness }: { cid: string; liveness: Liveness | null }) {
  const [fresh, setFresh] = useState<Checked | null>(null);
  const [checking, setChecking] = useState(false);
  const controller = useRef<AbortController | null>(null);

  useEffect(() => {
    setFresh(null);
    setChecking(false);
    return () => controller.current?.abort();
  }, [cid]);

  const check = async (): Promise<void> => {
    controller.current?.abort();
    const mine = new AbortController();
    controller.current = mine;
    setChecking(true);
    try {
      const result = await checkNow(cid, liveness?.providers ?? [], mine.signal);
      if (!mine.signal.aborted) setFresh(result);
    } catch {
      if (!mine.signal.aborted) setFresh({ status: LIVE_UNKNOWN, origins: [] });
    } finally {
      if (!mine.signal.aborted) setChecking(false);
    }
  };

  const status = fresh ? fresh.status : (liveness?.status ?? LIVE_UNKNOWN);
  const origins = fresh ? fresh.origins : (liveness?.providers ?? []);
  let when = '';
  if (fresh) when = fresh.status === LIVE_UNKNOWN ? 'The check could not be completed just now.' : 'Checked just now.';
  else if (liveness) when = checkedWords(liveness);

  return (
    <section class="availability">
      <p class="availability-status">
        {liveness === null && !fresh ? <span class="status status-wait" aria-hidden="true" /> : <Status status={status} long />}
      </p>
      <p class="fine">
        {origins.length > 0 ? `From ${places(origins)}. ` : ''}
        {when}{' '}
        <button class="link" type="button" disabled={checking} onClick={() => void check()}>
          {checking ? 'Checking…' : fresh || (liveness && liveness.status !== LIVE_UNKNOWN) ? 'Check again' : 'Check now'}
        </button>
      </p>
    </section>
  );
}

function sourceLink(collection: CollectionInfo | undefined, record: IndexRecord): string | null {
  const template = collection?.itemUrl;
  if (!template) return null;
  let missing = false;
  const url = template.replace(/\{([A-Za-z]+)\}/g, (_all, key: string) => {
    const value = key === 'id' ? record.id : extra(record, key);
    if (value === '') missing = true;
    return encodeURIComponent(value);
  });
  return missing ? null : url;
}

function CopyAddress({ cid }: { cid: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => setCopied(false), [cid]);
  return (
    <button
      class="link"
      type="button"
      onClick={() => {
        navigator.clipboard?.writeText(cid).then(
          () => setCopied(true),
          () => setCopied(false),
        );
      }}
    >
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

interface ItemProps {
  index: StacksIndex;
  collection: string;
  id: string;
  backHref: string;
}

export function ItemView({ index, collection, id, backHref }: ItemProps) {
  const [hit, setHit] = useState<Hit | null | undefined>(undefined);
  const [liveness, setLiveness] = useState<Liveness | null>(null);
  const [trouble, setTrouble] = useState(false);
  const [again, setAgain] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    let alive = true;
    setHit(undefined);
    setLiveness(null);
    setTrouble(false);
    const known = recall(index, collection, id);
    (known ? Promise.resolve(known) : index.byId(collection, id)).then(
      (found) => {
        if (!alive) return;
        setHit(found);
        if (found) {
          index.liveness(found.segment, found.doc).then(
            (l) => alive && setLiveness(l),
            () => alive && setLiveness({ status: LIVE_UNKNOWN, providers: [], lastSeenDays: null, asOf: null }),
          );
        }
      },
      () => alive && setTrouble(true),
    );
    return () => {
      alive = false;
    };
  }, [index, collection, id, again]);

  // Move reading position to the entry when it opens, for keyboard and screen reader users.
  useEffect(() => {
    if (hit) heading.current?.focus({ preventScroll: true });
  }, [hit]);

  const back = (
    <a class="back" href={backHref}>
      Back to results
    </a>
  );

  if (trouble) {
    return (
      <article class="item">
        {back}
        <div class="notice">
          <p>This entry could not be loaded just now.</p>
          <button class="button" type="button" onClick={() => setAgain((n) => n + 1)}>
            Try again
          </button>
        </div>
      </article>
    );
  }
  if (hit === undefined) {
    return (
      <article class="item">
        {back}
        <p class="quiet">Opening…</p>
      </article>
    );
  }
  if (hit === null) {
    return (
      <article class="item">
        {back}
        <h1 class="item-title">This entry is not in the catalog</h1>
        <p class="quiet">It may have been withdrawn, or the link may be mistyped.</p>
      </article>
    );
  }

  const r = hit.record;
  const info = index.root.collections.find((c) => c.id === r.collection);
  const cid = r.cid !== '' ? r.cid : (info?.root ?? '');
  const by = byline(r);
  const years = extra(r, 'authorYears');
  const note = extra(r, 'description');
  const link = sourceLink(info, r);
  const facts: [string, string][] = [
    ['Kind', r.mediaType !== '' ? `${kindName(r.kind)} (${r.mediaType})` : kindName(r.kind)],
    ['Size', r.size >= 0 ? formatBytes(r.size) : ''],
    ['Language', languageName(r.language)],
    ['Year', r.year > 0 ? String(r.year) : ''],
  ];
  // Library subject headings come as "Spain -- History -- Fiction". Commas read better.
  const subjects = r.subjects.map((subject) => subject.replace(/\s+--\s+/g, ', '));

  return (
    <article class="item">
      {back}
      <h1 class="item-title" tabIndex={-1} ref={heading}>
        {r.title}
      </h1>
      {by !== '' && (
        <p class="item-by">
          {by}
          {years !== '' && <span class="nowrap"> ({years})</span>}
        </p>
      )}
      {note !== '' && <p class="item-note">{note}</p>}

      {cid !== '' && <Availability cid={cid} liveness={liveness} />}
      {cid !== '' && (
        <FetchPanel wanted={{ cid, path: r.path, mediaType: r.mediaType }} hints={liveness?.providers ?? []} saveAs={fileName(r)} size={r.size} />
      )}

      <dl class="facts">
        {facts
          .filter(([, value]) => value !== '')
          .map(([name, value]) => (
            <div class="fact" key={name}>
              <dt>{name}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        {subjects.length > 0 && (
          <div class="fact">
            <dt>Subjects</dt>
            <dd>
              <ul class="subjects">
                {subjects.map((subject) => (
                  <li key={subject}>{subject}</li>
                ))}
              </ul>
            </dd>
          </div>
        )}
        {info && (
          <div class="fact">
            <dt>From</dt>
            <dd>
              {info.source}.{' '}
              {link && (
                <a href={link} target="_blank" rel="noopener noreferrer">
                  See the original listing
                </a>
              )}
            </dd>
          </div>
        )}
        {info && (
          <div class="fact">
            <dt>Rights</dt>
            <dd>
              {info.licence}{' '}
              {info.licenceUrl && (
                <a href={info.licenceUrl} target="_blank" rel="noopener noreferrer">
                  Read more
                </a>
              )}
            </dd>
          </div>
        )}
        {cid !== '' && (
          <div class="fact">
            <dt>Address</dt>
            <dd>
              <code class="cid">{cid}</code> <CopyAddress cid={cid} />
              {r.path !== '' && (
                <>
                  <br />
                  inside it: <code class="cid">{r.path}</code>
                </>
              )}
              <span class="fine fact-help">
                This is the file's address on IPFS, called a CID. It is worked out from the contents, so the same address always means exactly the same
                file.
              </span>
            </dd>
          </div>
        )}
      </dl>
    </article>
  );
}

/** A file address that is not in the catalog: nothing is known about it, but it can still be fetched and checked. */
export function AddressView({ index, cid, backHref }: { index: StacksIndex | null; cid: string; backHref: string }) {
  const [known, setKnown] = useState<Hit[]>([]);
  let valid = true;
  try {
    parseCid(cid);
  } catch {
    valid = false;
  }
  useEffect(() => {
    let alive = true;
    setKnown([]);
    if (index && valid) index.byCid(cid).then((hits) => alive && setKnown(hits), () => undefined);
    return () => {
      alive = false;
    };
  }, [index, cid, valid]);

  return (
    <article class="item">
      <a class="back" href={backHref}>
        Back to results
      </a>
      <h1 class="item-title">{valid ? 'A file outside the catalog' : 'That is not a file address'}</h1>
      {!valid && <p class="quiet">Addresses on IPFS start with “Qm” or “b” and are at least 46 characters long.</p>}
      {valid && (
        <>
          <p class="item-note">
            Nothing is known about this file except its address. It can still be fetched, and it will be checked against that address like any other.
          </p>
          {known.length > 0 && (
            <p class="item-note">
              The catalog does list it: <a href={itemHref(known[0]!.record.collection, known[0]!.record.id)}>{known[0]!.record.title}</a>
            </p>
          )}
          <Availability cid={cid} liveness={{ status: LIVE_UNKNOWN, providers: [], lastSeenDays: null, asOf: null }} />
          <FetchPanel wanted={{ cid, path: '', mediaType: '' }} hints={[]} saveAs={`${cid.slice(0, 16)}.bin`} size={-1} />
          <dl class="facts">
            <div class="fact">
              <dt>Address</dt>
              <dd>
                <code class="cid">{cid}</code> <CopyAddress cid={cid} />
              </dd>
            </div>
          </dl>
        </>
      )}
    </article>
  );
}
