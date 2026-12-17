// The address bar is the site's only memory: what was searched for and which
// entry is open live in the part after the #, so links can be shared and the
// back button works. Hash addresses are used because the site is served as
// plain files with no server to answer other paths.

import { useEffect, useState } from 'preact/hooks';

export interface SearchParams {
  q: string;
  collection: string;
}

export type Route =
  | { view: 'search'; params: SearchParams }
  | { view: 'item'; collection: string; id: string }
  | { view: 'address'; cid: string }
  | { view: 'about' };

export function parseRoute(hash: string): Route {
  const [path = '', query = ''] = hash.replace(/^#\/?/, '').split('?');
  const parts = path.split('/').filter((p) => p !== '').map(decodeURIComponent);
  if (parts[0] === 'item' && parts[1] && parts[2]) return { view: 'item', collection: parts[1], id: parts.slice(2).join('/') };
  if (parts[0] === 'address' && parts[1]) return { view: 'address', cid: parts[1] };
  if (parts[0] === 'about') return { view: 'about' };
  const search = new URLSearchParams(query);
  return { view: 'search', params: { q: search.get('q') ?? '', collection: search.get('in') ?? '' } };
}

export function searchHref(params: SearchParams): string {
  const search = new URLSearchParams();
  if (params.q !== '') search.set('q', params.q);
  if (params.collection !== '') search.set('in', params.collection);
  const text = search.toString();
  return text === '' ? '#/' : `#/?${text}`;
}

export function itemHref(collection: string, id: string): string {
  return `#/item/${encodeURIComponent(collection)}/${id.split('/').map(encodeURIComponent).join('/')}`;
}

export function addressHref(cid: string): string {
  return `#/address/${encodeURIComponent(cid)}`;
}

export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseRoute(location.hash));
  useEffect(() => {
    const onChange = (): void => setRoute(parseRoute(location.hash));
    addEventListener('hashchange', onChange);
    return () => removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

/** Change the address without adding a step to the back button, for edits made while typing. */
export function replaceHash(href: string): void {
  history.replaceState(null, '', href);
  dispatchEvent(new HashChangeEvent('hashchange'));
}
