import { describe, expect, it } from 'vitest';
import { buildRecord as buildPhoto } from '../src/apollo.ts';
import type { SourceRecord } from '../src/format.ts';
import { buildRecord as buildBook } from '../src/gutenberg.ts';
import { permilleRanks } from '../src/rank.ts';
import { RECORD_KEYS, byNumber, byString, canonical, serialize } from '../src/records.ts';
import { parseSidecar } from '../src/sidecar.ts';
import { checkFile, checkRecord } from '../src/validate.ts';

const DIR = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';
const FILE = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG';

const SIDECAR = `<rsp stat="ok">
<photo id="123456" license="10" views="42" media="photo">
  <title>XM01-02-0003</title>
  <description>Crew &lt;b&gt;portrait&lt;/b&gt; &amp;amp; rollout</description>
  <dates posted="1444077013" taken="1969-07-16 09:32:00" takenunknown="0" />
  <tags>
    <tag id="1" raw="Made Up Mission" machine_tag="0">madeupmission</tag>
    <tag id="2" raw="Rock &amp; Roll" machine_tag="0">rockroll</tag>
  </tags>
  <urls><url type="photopage">https://example.org/photos/123456/</url></urls>
</photo>
</rsp>`;

describe('parseSidecar', () => {
  it('reads the fields the records use', () => {
    const sidecar = parseSidecar(SIDECAR)!;
    expect(sidecar.id).toBe('123456');
    expect(sidecar.title).toBe('XM01-02-0003');
    expect(sidecar.descriptionHtml).toBe('Crew <b>portrait</b> &amp; rollout');
    expect(sidecar.taken).toBe('1969-07-16 09:32:00');
    expect(sidecar.takenUnknown).toBe(false);
    expect(sidecar.posted).toBe('1444077013');
    expect(sidecar.license).toBe('10');
    expect(sidecar.views).toBe(42);
    expect(sidecar.tags).toEqual(['Made Up Mission', 'Rock & Roll']);
    expect(sidecar.pageUrl).toBe('https://example.org/photos/123456/');
  });

  it('keeps a numeric-looking title as text and copes with no tags', () => {
    const sidecar = parseSidecar('<rsp stat="ok"><photo id="7"><title>0042</title><description /><tags /></photo></rsp>')!;
    expect(sidecar.title).toBe('0042');
    expect(sidecar.descriptionHtml).toBe('');
    expect(sidecar.tags).toEqual([]);
  });

  it('gives nothing for a failed answer or broken XML', () => {
    expect(parseSidecar('<rsp stat="fail"><err code="1" msg="Photo not found" /></rsp>')).toBeUndefined();
    expect(parseSidecar('<rsp stat="ok"></rsp>')).toBeUndefined();
    expect(parseSidecar('not xml at all')).toBeUndefined();
  });

  it('is not thrown by a description full of entities', () => {
    const many = '&lt;i&gt;x&lt;/i&gt; '.repeat(1500);
    const sidecar = parseSidecar(`<rsp stat="ok"><photo id="7"><title>T</title><description>${many}</description></photo></rsp>`)!;
    expect(sidecar.descriptionHtml.startsWith('<i>x</i> <i>x</i>')).toBe(true);
  });
});

describe('Apollo records', () => {
  const photo = { stem: '123456_0a1b2c_o', album: 'Made Up Mission Magazine 2/B', imageCid: FILE, size: 1000, sidecarCid: FILE };

  it('builds a record from a photo, its sidecar and its rank', () => {
    const record = buildPhoto(photo, parseSidecar(SIDECAR), 731);
    expect(Object.keys(canonical(record)).at(-1)).toBe('rank');
    expect(record).toEqual({
      collection: 'apollo',
      id: '123456_0a1b2c_o',
      title: 'XM01-02-0003',
      creators: ['NASA'],
      year: 1969,
      kind: 'image',
      mediaType: 'image/jpeg',
      size: 1000,
      address: { cid: FILE },
      subjects: ['Made Up Mission', 'Rock & Roll', 'Made Up Mission Magazine 2/B'],
      extra: { album: 'Made Up Mission Magazine 2/B', flickrId: '123456', sidecar: FILE, description: 'Crew portrait & rollout', views: '42' },
      rank: 731,
    });
  });

  it('writes rank 0 and leaves rank out when there is none', () => {
    expect(buildPhoto(photo, parseSidecar(SIDECAR), 0).rank).toBe(0);
    expect(JSON.stringify(canonical(buildPhoto(photo, parseSidecar(SIDECAR), 0))).endsWith(',"rank":0}')).toBe(true);
    expect('rank' in buildPhoto(photo, parseSidecar(SIDECAR))).toBe(false);
  });

  it('falls back to the file stem when there is no sidecar', () => {
    const { sidecarCid: _dropped, ...bare } = photo;
    const record = buildPhoto(bare, undefined);
    expect(record.title).toBe('123456_0a1b2c_o');
    expect(record.year).toBeUndefined();
    expect(record.subjects).toEqual(['Made Up Mission Magazine 2/B']);
    expect(record.extra).toEqual({ album: 'Made Up Mission Magazine 2/B', flickrId: '123456' });
    expect(record.rank).toBeUndefined();
  });
});

describe('permilleRanks', () => {
  it('gives 0 to the smallest, 1000 to the largest and floors in between', () => {
    expect(permilleRanks([10, 20, 30])).toEqual([0, 500, 1000]);
    expect(permilleRanks([7, 5, 9, 6])).toEqual([666, 0, 1000, 333]);
    expect(permilleRanks(Array.from({ length: 1001 }, (_, i) => i * 3))).toEqual(Array.from({ length: 1001 }, (_, i) => i));
  });

  it('keeps the order of its input', () => {
    expect(permilleRanks([30, 10, 20])).toEqual([1000, 0, 500]);
  });

  it('gives equal values the rank of the lowest position among them', () => {
    expect(permilleRanks([5, 5, 9])).toEqual([0, 0, 1000]);
    expect(permilleRanks([1, 8, 8, 8, 9])).toEqual([0, 250, 250, 250, 1000]);
    expect(permilleRanks([1, 9, 9])).toEqual([0, 500, 500]);
    expect(permilleRanks([4, 4, 4])).toEqual([0, 0, 0]);
  });

  it('copes with one value and with none', () => {
    expect(permilleRanks([42])).toEqual([0]);
    expect(permilleRanks([])).toEqual([]);
  });

  it('only ever gives whole numbers from 0 to 1000', () => {
    const ranks = permilleRanks(Array.from({ length: 14_217 }, (_, i) => (i * 7919) % 5003));
    expect(ranks.every((r) => Number.isInteger(r) && r >= 0 && r <= 1000)).toBe(true);
    expect(Math.min(...ranks)).toBe(0);
  });
});

describe('Gutenberg records', () => {
  const entry = { id: '900', title: 'El faro', author: 'Ruiz, Ana', cid: DIR };

  it('joins the listing, the directory and the catalog row', () => {
    const record = buildBook({
      entry,
      main: { path: 'index.html', size: 4321 },
      row: {
        id: '900',
        type: 'Text',
        issued: '2004-05-06',
        title: 'El faro\nNovela',
        language: 'es; en',
        authors: 'Ruiz de Lara, Ana, 1801-1870; Soto, Luis, 1850- [Translator]',
        subjects: 'Lighthouses -- Fiction; Spanish fiction',
        locc: 'PQ',
      },
    });
    expect(record).toEqual({
      collection: 'gutenberg-es',
      id: '900',
      title: 'El faro: Novela',
      creators: ['Ruiz de Lara, Ana', 'Soto, Luis'],
      language: 'es',
      kind: 'book',
      mediaType: 'text/html',
      size: 4321,
      address: { cid: DIR, path: 'index.html' },
      subjects: ['Lighthouses -- Fiction', 'Spanish fiction'],
      extra: { gutenbergId: '900', released: '2004-05-06', authorYears: '1801-1870', authorDied: '1870', locc: 'PQ' },
    });
    expect(record.year).toBeUndefined();
  });

  const row = { id: '900', type: 'Text', issued: '2004-05-06', title: 'El faro', language: 'es', authors: '', subjects: '', locc: '' };

  it('calls a book Spanish when Spanish is anywhere among its languages', () => {
    expect(buildBook({ entry, row: { ...row, language: 'en; es' } }).language).toBe('es');
    expect(buildBook({ entry, row: { ...row, language: 'en; es; tl' } }).language).toBe('es');
    expect(buildBook({ entry, row: { ...row, language: 'en' } }).language).toBe('en');
    expect('rank' in buildBook({ entry, row })).toBe(false);
  });

  it('takes life dates from the first creator without a role note', () => {
    const edited = buildBook({ entry, row: { ...row, authors: 'Soto, Luis, 1850-1920 [Editor]; Ruiz, Ana, 1801-1870; Mora, Inés, 1810-1880' } });
    expect(edited.creators).toEqual(['Soto, Luis', 'Ruiz, Ana', 'Mora, Inés']);
    expect(edited.extra?.['authorYears']).toBe('1801-1870');
    expect(edited.extra?.['authorDied']).toBe('1870');

    const undated = buildBook({ entry, row: { ...row, authors: 'Soto, Luis, 1850-1920 [Editor]; Ruiz, Ana; Mora, Inés, 1810-1880' } });
    expect(undated.extra).toEqual({ gutenbergId: '900', released: '2004-05-06' });
  });

  it('gives no life dates when every creator has a role note', () => {
    const record = buildBook({ entry, row: { ...row, authors: 'Soto, Luis, 1850-1920 [Editor]; Mora, Inés, 1810-1880 [Compiler]' } });
    expect(record.creators).toEqual(['Soto, Luis', 'Mora, Inés']);
    expect(record.extra).toEqual({ gutenbergId: '900', released: '2004-05-06' });
  });

  it('falls back to the listing when the catalog has no row', () => {
    const record = buildBook({ entry });
    expect(record.title).toBe('El faro');
    expect(record.creators).toEqual(['Ruiz, Ana']);
    expect(record.address).toEqual({ cid: DIR });
    expect(record.extra).toEqual({ gutenbergId: '900' });
  });
});

describe('writing records', () => {
  const messy: SourceRecord = {
    extra: {},
    subjects: [],
    address: { path: 'index.html', cid: DIR },
    size: 5,
    kind: 'book',
    language: '',
    creators: [],
    title: 'T',
    id: '7',
    collection: 'gutenberg-es',
  };

  it('puts keys in interface order and drops empty optional fields', () => {
    const tidy = canonical(messy);
    expect(Object.keys(tidy)).toEqual(['collection', 'id', 'title', 'creators', 'kind', 'size', 'address']);
    expect(Object.keys(tidy.address)).toEqual(['cid', 'path']);
    const full = canonical({ ...messy, rank: 3, extra: { a: 'b' }, subjects: ['s'], mediaType: 'text/html', year: 1900, language: 'es' });
    expect(Object.keys(full)).toEqual([...RECORD_KEYS]);
  });

  it('writes one line per record with LF endings and the same bytes every time', () => {
    const text = serialize([messy, { ...messy, id: '8' }]);
    expect(text.split('\n')).toHaveLength(3);
    expect(text.endsWith('}\n')).toBe(true);
    expect(text.includes('\r')).toBe(false);
    expect(serialize([messy, { ...messy, id: '8' }])).toBe(text);
  });

  it('orders ids as numbers or as plain strings', () => {
    expect(['10', '9', '100'].sort(byNumber)).toEqual(['9', '10', '100']);
    expect(['b_1', 'a_2', 'B_0', '10', '9'].sort(byString)).toEqual(['10', '9', 'B_0', 'a_2', 'b_1']);
  });
});

describe('validator', () => {
  const rules = { collection: 'gutenberg-es', order: 'number', expected: 2 } as const;
  const good = (id: string): SourceRecord => ({
    collection: 'gutenberg-es',
    id,
    title: 'T',
    creators: ['Ruiz, Ana'],
    kind: 'book',
    address: { cid: DIR, path: 'index.html' },
  });
  const line = (value: unknown): string => JSON.stringify(value) + '\n';

  it('passes a clean file and counts missing optional fields', () => {
    const report = checkFile(serialize([good('9'), { ...good('10'), language: 'es', extra: { locc: 'PQ' } }]), rules);
    expect(report.problems).toEqual([]);
    expect(report.count).toBe(2);
    expect(report.lacking).toEqual({ language: 1, year: 2, mediaType: 2, size: 2, subjects: 2, extra: 1, rank: 2 });
    expect(report.lackingExtra).toEqual({ locc: 1 });
  });

  it('names each kind of problem', () => {
    const problems = (text: string): string => checkFile(text, rules).problems.join('\n');
    expect(problems('{"collection":\n')).toMatch(/line 1: not valid JSON/);
    expect(problems(line(good('9')))).toMatch(/1 records, expected 2/);
    expect(problems(serialize([good('10'), good('9')]))).toMatch(/out of order/);
    expect(problems(serialize([good('9'), good('9')]))).toMatch(/duplicate id "9"/);
    expect(problems(serialize([good('9'), good('x1')]))).toMatch(/id "x1" is not a number/);
    expect(problems(serialize([good('9'), good('10')]).replace(/\n/g, '\r\n'))).toMatch(/CR characters/);
    expect(problems(serialize([good('9'), good('10')]).trimEnd())).toMatch(/does not end with LF/);
    expect(problems(line(good('9')) + JSON.stringify(good('10'), null, 1).replace(/\n/g, ' ') + '\n')).toMatch(/compact JSON/);
  });

  it('checks every field of a record', () => {
    const check = (change: Record<string, unknown>, drop: string[] = []): string => {
      const record: Record<string, unknown> = { ...good('9'), ...change };
      for (const key of drop) delete record[key];
      return checkRecord(record, rules).join('\n');
    };
    expect(check({})).toBe('');
    expect(check({}, ['title'])).toMatch(/missing required field "title"/);
    expect(check({ colour: 'red' })).toMatch(/unknown key "colour"/);
    expect(check({ kind: 'scroll' })).toMatch(/kind "scroll" is not one of/);
    expect(check({ address: {} })).toMatch(/neither cid nor path/);
    expect(check({ address: { cid: 'bafynotacid' } })).toMatch(/is not a CID/);
    expect(check({ address: { path: 'only/a/path.html' } })).toBe('');
    expect(check({ address: { cid: DIR, gateway: 'x' } })).toMatch(/unknown key "address.gateway"/);
    expect(check({ collection: 'apollo' })).toMatch(/collection is not "gutenberg-es"/);
    expect(check({ creators: 'Ruiz, Ana' })).toMatch(/creators/);
    expect(check({ year: '1900' })).toMatch(/year/);
    expect(check({ size: -1 })).toMatch(/size/);
    expect(check({ rank: 1.5 })).toMatch(/rank/);
    expect(check({ extra: { n: 1 } })).toMatch(/extra/);
    expect(check({ extra: { sidecar: 'nope' } })).toMatch(/extra.sidecar/);
    expect(check({ subjects: [] })).toMatch(/subjects/);
    expect(checkRecord([1, 2], rules)).toEqual(['not a JSON object']);
    const { id, ...rest } = good('9');
    expect(checkRecord({ id, ...rest }, rules).join()).toMatch(/order/);
  });
});
