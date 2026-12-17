import { useEffect, useState } from 'preact/hooks';
import type { StacksIndex } from '@open-stacks/reader';
import { About, Welcome } from './about.tsx';
import { openCatalog } from './catalog.ts';
import { AddressView, ItemView } from './item.tsx';
import { Mark } from './parts.tsx';
import { replaceHash, searchHref, useRoute } from './route.ts';
import type { SearchParams } from './route.ts';
import { SearchView } from './search.tsx';

export function App() {
  const route = useRoute();
  const [index, setIndex] = useState<StacksIndex | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [params, setParams] = useState<SearchParams>(route.view === 'search' ? route.params : { q: '', collection: '' });

  useEffect(() => {
    if (route.view === 'search') setParams(route.params);
  }, [route]);

  useEffect(() => {
    let alive = true;
    setFailed(null);
    openCatalog((newer) => alive && setIndex(newer)).then(
      (opened) => alive && setIndex(opened),
      (error: unknown) => alive && setFailed(error instanceof Error ? error.message : 'unknown'),
    );
    return () => {
      alive = false;
    };
  }, [attempt]);

  const onParams = (next: SearchParams): void => {
    setParams(next);
    // While an entry is open beside the results, searching leaves it open.
    if (route.view === 'search') replaceHash(searchHref(next));
  };

  const backHref = searchHref(params);
  const detail = route.view !== 'search';

  return (
    <div class={`shell ${detail ? 'has-detail' : ''}`}>
      <header class="top">
        <a class="wordmark" href={backHref}>
          <Mark />
          <span>Open stacks</span>
        </a>
        <a class="top-link" href="#/about">
          How this works
        </a>
      </header>
      <main class="layout">
        <div class="pane-list">
          <SearchView
            index={index}
            failed={failed}
            onRetry={() => setAttempt((n) => n + 1)}
            params={params}
            onParams={onParams}
            selected={route.view === 'item' ? `${route.collection}/${route.id}` : null}
          />
        </div>
        <div class="pane-detail">
          {route.view === 'about' && <About index={index} backHref={backHref} />}
          {route.view === 'item' && index && <ItemView index={index} collection={route.collection} id={route.id} backHref={backHref} />}
          {route.view === 'item' && !index && <p class="quiet">{failed ? 'The catalog could not be opened.' : 'Opening the catalog…'}</p>}
          {route.view === 'address' && <AddressView index={index} cid={route.cid} backHref={backHref} />}
          {route.view === 'search' && <Welcome />}
        </div>
      </main>
    </div>
  );
}
