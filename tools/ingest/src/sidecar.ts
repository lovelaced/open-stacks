// The XML file that sits next to every Apollo photo: a saved answer from
// Flickr's flickr.photos.getInfo call.

import { XMLParser } from 'fast-xml-parser';
import { collapse, decodeXmlText, unique } from './parse.ts';

export interface Sidecar {
  /** Flickr photo id. */
  id: string;
  title: string;
  /** The description as Flickr stores it: an HTML fragment. */
  descriptionHtml: string;
  /** "YYYY-MM-DD hh:mm:ss". For this archive it is the upload time, not the exposure. */
  taken?: string;
  /** Flickr's flag that the taken date is a guess. */
  takenUnknown?: boolean;
  /** Unix seconds. */
  posted?: string;
  /** Flickr's numeric licence id. */
  license?: string;
  /** Tags as their author typed them ("NASA Photo"), not Flickr's squashed form ("nasaphoto"). */
  tags: string[];
  machineTags: number;
  pageUrl?: string;
  /** Flickr's view count when the sidecar was saved. */
  views?: number;
  /** Names of the photo element's attributes and child elements, for the field inventory. */
  fields: string[];
}

// Entities are left alone by the parser and decoded here, once, so the result
// does not depend on the parser's entity limits or defaults.
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  textNodeName: '#text',
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: false,
  trimValues: true,
  isArray: (name) => name === 'tag' || name === 'url',
});

type Node = Record<string, unknown>;

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  if (typeof value === 'string') return decodeXmlText(value);
  if (isNode(value)) return text(value['#text']);
  return '';
}

function attribute(node: unknown, name: string): string | undefined {
  if (!isNode(node)) return undefined;
  const value = node[`@${name}`];
  return typeof value === 'string' ? decodeXmlText(value) : undefined;
}

function children(node: unknown, name: string): unknown[] {
  if (!isNode(node)) return [];
  const value = node[name];
  return Array.isArray(value) ? value : [];
}

/** Reads a sidecar. Nothing when the XML is broken or is not a successful photo answer. */
export function parseSidecar(xml: string): Sidecar | undefined {
  let doc: unknown;
  try {
    doc = parser.parse(xml);
  } catch {
    return undefined;
  }
  const rsp = isNode(doc) ? doc['rsp'] : undefined;
  const photo = isNode(rsp) ? rsp['photo'] : undefined;
  if (attribute(rsp, 'stat') !== 'ok' || !isNode(photo)) return undefined;
  const id = attribute(photo, 'id');
  if (id === undefined || id === '') return undefined;

  const tags: string[] = [];
  let machineTags = 0;
  for (const tag of children(photo['tags'], 'tag')) {
    if (attribute(tag, 'machine_tag') === '1') machineTags++;
    const label = collapse(attribute(tag, 'raw') ?? '') || collapse(text(tag));
    if (label !== '') tags.push(label);
  }

  const sidecar: Sidecar = {
    id,
    title: collapse(text(photo['title'])),
    descriptionHtml: text(photo['description']),
    tags: unique(tags),
    machineTags,
    fields: Object.keys(photo),
  };

  const dates = photo['dates'];
  const taken = attribute(dates, 'taken');
  if (taken !== undefined) sidecar.taken = taken;
  const takenUnknown = attribute(dates, 'takenunknown');
  if (takenUnknown !== undefined) sidecar.takenUnknown = takenUnknown === '1';
  const posted = attribute(dates, 'posted');
  if (posted !== undefined) sidecar.posted = posted;
  const license = attribute(photo, 'license');
  if (license !== undefined) sidecar.license = license;
  const views = attribute(photo, 'views');
  if (views !== undefined && /^[0-9]+$/.test(views)) sidecar.views = Number(views);
  const page = children(photo['urls'], 'url').find((url) => attribute(url, 'type') === 'photopage');
  if (page !== undefined && text(page) !== '') sidecar.pageUrl = text(page);
  return sidecar;
}
