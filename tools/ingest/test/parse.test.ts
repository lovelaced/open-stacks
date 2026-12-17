import { describe, expect, it } from 'vitest';
import {
  catalogLanguage,
  catalogTitle,
  cleanDescription,
  collapse,
  creatorNames,
  deathYear,
  decodeBase64Text,
  decodeXmlText,
  fileRole,
  flickrIdFromStem,
  htmlToText,
  leadAuthor,
  parseAlbumRow,
  parseAuthor,
  parseAuthors,
  parseFileRow,
  parseListingLine,
  splitSubjects,
  truncate,
  yearTaken,
} from '../src/parse.ts';

const CID = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';

describe('parseListingLine', () => {
  it('reads id, title, author and CID', () => {
    expect(parseListingLine(`101 - La casa verde - Ruiz, Ana ${CID}`)).toEqual({
      id: '101',
      title: 'La casa verde',
      author: 'Ruiz, Ana',
      cid: CID,
    });
  });

  it('keeps " - " inside the title and splits the author off at the last one', () => {
    const entry = parseListingLine(`102 - Cartas - Tomo 2 - Ruiz, Ana ${CID}`);
    expect(entry.title).toBe('Cartas - Tomo 2');
    expect(entry.author).toBe('Ruiz, Ana');
  });

  it('accepts an empty author', () => {
    const entry = parseListingLine(`103 - Coplas sin dueño -  ${CID}`);
    expect(entry.title).toBe('Coplas sin dueño');
    expect(entry.author).toBe('');
  });

  it('accepts a line with no author part at all', () => {
    const entry = parseListingLine(`104 - El faro, t. 1 ${CID}`);
    expect(entry.title).toBe('El faro, t. 1');
    expect(entry.author).toBe('');
  });

  it('ignores a trailing line break and normalizes to NFC', () => {
    const entry = parseListingLine(`105 - Canción - Pérez, Luz ${CID}\r`);
    expect(entry.title).toBe('Canción');
    expect(entry.author).toBe('Pérez, Luz');
    expect(entry.cid).toBe(CID);
  });

  it('rejects lines that do not fit', () => {
    expect(() => parseListingLine(`abc - Title - Author ${CID}`)).toThrow(/number/);
    expect(() => parseListingLine('106')).toThrow(/too few/);
    expect(() => parseListingLine(`107 Title ${CID}`)).toThrow(/" - "/);
    expect(() => parseListingLine(`108 -  -  ${CID}`)).toThrow(/title/);
  });
});

describe('parseAuthor', () => {
  it('strips life dates', () => {
    expect(parseAuthor('Ruiz de Lara, Ana, 1801-1870')).toEqual({ name: 'Ruiz de Lara, Ana', years: '1801-1870' });
  });

  it('strips role notes', () => {
    expect(parseAuthor('Soto, Luis M., 1850-1920 [Translator]')).toEqual({
      name: 'Soto, Luis M.',
      years: '1850-1920',
      role: 'Translator',
    });
    expect(parseAuthor('Soto, Luis [Author of introduction, etc.]')).toEqual({
      name: 'Soto, Luis',
      role: 'Author of introduction, etc.',
    });
  });

  it('keeps the dates as written, whatever their form', () => {
    expect(parseAuthor('Mora, Inés, 1860-')?.years).toBe('1860-');
    expect(parseAuthor('Mora, Inés, -1920')?.years).toBe('-1920');
    expect(parseAuthor('Mora, Inés, 1500?-1570?')?.years).toBe('1500?-1570?');
    expect(parseAuthor('Mora, Inés, active 16th century')?.years).toBe('active 16th century');
    expect(parseAuthor('Mora, Inés, approximately 1332-1406')?.years).toBe('approximately 1332-1406');
    expect(parseAuthor('Vate, 751? BCE-651? BCE')).toEqual({ name: 'Vate', years: '751? BCE-651? BCE' });
  });

  it('keeps titles of nobility and spelled-out names', () => {
    expect(parseAuthor('Lara, Ana de Soto, duquesa de, 1791-1865')?.name).toBe('Lara, Ana de Soto, duquesa de');
    expect(parseAuthor('Mora, I. M. (Inés María), 1870-1940')?.name).toBe('Mora, I. M. (Inés María)');
  });

  it('leaves names alone that only look a little like dates', () => {
    expect(parseAuthor('Anonymous')).toEqual({ name: 'Anonymous' });
    expect(parseAuthor('Feria del Libro (1892 : Madrid, Spain)')).toEqual({ name: 'Feria del Libro (1892 : Madrid, Spain)' });
    expect(parseAuthor('Junta de Obras (1892- )')).toEqual({ name: 'Junta de Obras (1892- )' });
    expect(parseAuthor('Lara, Ana, 3rd Countess of')).toEqual({ name: 'Lara, Ana, 3rd Countess of' });
    expect(parseAuthor('Lara, Ana, 3rd Countess of, 65 BCE-8 BCE')?.years).toBe('65 BCE-8 BCE');
  });

  it('gives nothing for an empty entry', () => {
    expect(parseAuthor('   ')).toBeUndefined();
    expect(parseAuthor('[Editor]')).toBeUndefined();
  });
});

describe('parseAuthors and creatorNames', () => {
  it('splits on semicolons and drops repeats', () => {
    const authors = parseAuthors('Ruiz, Ana, 1801-1870; Soto, Luis, 1850-1920 [Translator]; Ruiz, Ana, 1801-1870 [Illustrator];');
    expect(authors).toHaveLength(3);
    expect(creatorNames(authors)).toEqual(['Ruiz, Ana', 'Soto, Luis']);
  });

  it('gives an empty list for an empty field', () => {
    expect(parseAuthors('')).toEqual([]);
  });
});

describe('leadAuthor', () => {
  it('is the first entry without a role note', () => {
    expect(leadAuthor(parseAuthors('Ruiz, Ana, 1801-1870; Soto, Luis, 1850-1920 [Translator]'))?.name).toBe('Ruiz, Ana');
    expect(leadAuthor(parseAuthors('Soto, Luis, 1850-1920 [Editor]; Mora, Inés; Ruiz, Ana, 1801-1870'))).toEqual({ name: 'Mora, Inés' });
  });

  it('is nobody when every entry has a role note, or there are none', () => {
    expect(leadAuthor(parseAuthors('Soto, Luis, 1850-1920 [Editor]; Academia Inventada [Compiler]'))).toBeUndefined();
    expect(leadAuthor([])).toBeUndefined();
  });
});

describe('deathYear', () => {
  it('reads the year of death', () => {
    expect(deathYear('1579-1644')).toBe('1644');
    expect(deathYear('-1920')).toBe('1920');
    expect(deathYear('1500?-1570?')).toBe('1570');
    expect(deathYear('approximately 1332-1406')).toBe('1406');
    expect(deathYear('1332-approximately 1406')).toBe('1406');
    expect(deathYear('d. 1638')).toBe('1638');
    expect(deathYear('954-1010')).toBe('1010');
  });

  it('gives nothing when there is none to read', () => {
    expect(deathYear('1860-')).toBeUndefined();
    expect(deathYear('active 16th century')).toBeUndefined();
    expect(deathYear('active 1542')).toBeUndefined();
    expect(deathYear('751? BCE-651? BCE')).toBeUndefined();
    expect(deathYear('b. 1850')).toBeUndefined();
  });
});

describe('catalogTitle', () => {
  it('joins a subtitle line with a colon', () => {
    expect(catalogTitle('El faro\r\nNovela de costumbres')).toBe('El faro: Novela de costumbres');
  });

  it('joins with a space when punctuation already separates the lines', () => {
    expect(catalogTitle('El faro\n(novela)')).toBe('El faro (novela)');
    expect(catalogTitle('El faro, o La torre.\nPoema')).toBe('El faro, o La torre. Poema');
  });

  it('collapses whitespace and survives an empty title', () => {
    expect(catalogTitle('  El   faro \n')).toBe('El faro');
    expect(catalogTitle('')).toBe('');
  });
});

describe('splitSubjects', () => {
  it('splits headings, keeps their subdivisions, drops blanks and repeats', () => {
    expect(splitSubjects('Spanish fiction -- 19th century;  Lighthouses -- Fiction ; ;Spanish fiction -- 19th century')).toEqual([
      'Spanish fiction -- 19th century',
      'Lighthouses -- Fiction',
    ]);
  });

  it('gives an empty list for an empty field', () => {
    expect(splitSubjects('')).toEqual([]);
  });
});

describe('catalogLanguage', () => {
  it('takes the first code when no language is preferred', () => {
    expect(catalogLanguage('es')).toBe('es');
    expect(catalogLanguage('en; es; tl')).toBe('en');
    expect(catalogLanguage(' ES ')).toBe('es');
  });

  it('takes the preferred language wherever it stands among the codes', () => {
    expect(catalogLanguage('en; es', 'es')).toBe('es');
    expect(catalogLanguage('en; ES; tl', 'es')).toBe('es');
    expect(catalogLanguage('es; nai', 'es')).toBe('es');
  });

  it('falls back to the first code when the preferred one is not listed', () => {
    expect(catalogLanguage('en', 'es')).toBe('en');
    expect(catalogLanguage('fr; en', 'es')).toBe('fr');
  });

  it('gives nothing for an empty or odd field', () => {
    expect(catalogLanguage('')).toBeUndefined();
    expect(catalogLanguage('', 'es')).toBeUndefined();
    expect(catalogLanguage('Spanish', 'es')).toBeUndefined();
  });
});

describe('Apollo listing rows', () => {
  it('decodes an album row', () => {
    const title = Buffer.from('Misión 3 Magazine 12/Ñ').toString('base64');
    expect(parseAlbumRow(`${title}\tQmExample\t12345`)).toEqual({ title: 'Misión 3 Magazine 12/Ñ', cid: 'QmExample', bytes: 12345 });
  });

  it('rejects broken base64 and broken rows', () => {
    expect(() => decodeBase64Text('not base64!')).toThrow(/base64/);
    expect(() => decodeBase64Text(Buffer.from([0xff, 0xfe]).toString('base64'))).toThrow();
    expect(() => parseAlbumRow('only\ttwo')).toThrow(/3 tab-separated/);
    expect(() => parseFileRow('a.jpg\tQmExample\t12 bytes')).toThrow(/whole number/);
  });

  it('reads a file row', () => {
    expect(parseFileRow('123_abc_o.jpg\tQmExample\t99')).toEqual({ name: '123_abc_o.jpg', cid: 'QmExample', size: 99 });
  });

  it('tells photos, sidecars and other files apart', () => {
    expect(fileRole('123_abc_o.jpg')).toEqual({ role: 'image', stem: '123_abc_o' });
    expect(fileRole('123_abc_o.jpg.xml')).toEqual({ role: 'sidecar', stem: '123_abc_o' });
    expect(fileRole('_meta.xml')).toEqual({ role: 'other' });
    expect(fileRole('.jpg')).toEqual({ role: 'other' });
  });

  it('reads the Flickr id off a file stem', () => {
    expect(flickrIdFromStem('123456_0a1b2c_o')).toBe('123456');
    expect(flickrIdFromStem('holiday')).toBeUndefined();
  });
});

describe('description cleanup', () => {
  it('decodes XML entities exactly once', () => {
    expect(decodeXmlText('&lt;b&gt;A &amp;amp; B&lt;/b&gt; &#233;&#xe9; &nbsp; &unknown;')).toBe('<b>A &amp; B</b> éé &nbsp; &unknown;');
  });

  it('turns an HTML fragment into plain text', () => {
    const html = 'See the <a href="http://example.org" rel="nofollow">&quot;Field Notes&quot;</a>.<br/>Second   line\n\n<b>bold</b>&nbsp;end &amp; more';
    expect(htmlToText(html)).toBe('See the "Field Notes". Second line bold end & more');
  });

  it('keeps a description that says more than the title', () => {
    expect(cleanDescription('Crew portrait   before\n launch', 'XM01-02-0003')).toBe('Crew portrait before launch');
  });

  it('drops a description that is empty or only repeats the title', () => {
    expect(cleanDescription('', 'XM01-02-0003')).toBeUndefined();
    expect(cleanDescription('<i> </i>', 'XM01-02-0003')).toBeUndefined();
    expect(cleanDescription('xm01-02-0003.', 'XM01-02-0003')).toBeUndefined();
    expect(cleanDescription('Crew portrait', 'Crew portrait, XM01-02-0003')).toBeUndefined();
  });

  it('cuts long text to 300 characters at most, on a word', () => {
    const long = Array.from({ length: 80 }, (_, i) => `word${i}`).join(' ');
    const cut = cleanDescription(long, 'title')!;
    expect(cut.length).toBeLessThanOrEqual(300);
    expect(cut.endsWith('…')).toBe(true);
    expect(long.startsWith(cut.slice(0, -1))).toBe(true);
    expect(cut.slice(0, -1).endsWith(' ')).toBe(false);
    expect(long[cut.length - 1]).toBe(' ');
  });
});

describe('truncate', () => {
  it('leaves short text alone', () => {
    expect(truncate('short', 10)).toBe('short');
    expect(truncate('exactly10!', 10)).toBe('exactly10!');
  });

  it('never splits a surrogate pair and never goes over the limit', () => {
    const cut = truncate('\u{1F680}'.repeat(40), 11);
    expect(cut).toBe('\u{1F680}'.repeat(5) + '…');
    expect(cut.length).toBeLessThanOrEqual(11);
  });

  it('cuts mid-word when there is no space near the end', () => {
    expect(truncate('a'.repeat(50), 10)).toBe('a'.repeat(9) + '…');
  });
});

describe('yearTaken', () => {
  it('keeps years of the Apollo era only', () => {
    expect(yearTaken('1969-07-20 20:17:40')).toBe(1969);
    expect(yearTaken('1961-01-01 00:00:00')).toBe(1961);
    expect(yearTaken('1975-12-31 23:59:59')).toBe(1975);
    expect(yearTaken('2015-10-05 16:28:48')).toBeUndefined();
    expect(yearTaken('1960-12-31 00:00:00')).toBeUndefined();
    expect(yearTaken(undefined)).toBeUndefined();
    expect(yearTaken('sometime')).toBeUndefined();
  });
});

describe('collapse', () => {
  it('folds control characters and every kind of space', () => {
    expect(collapse(' a b\t\nc\u0007d ')).toBe('a b c d');
  });
});
