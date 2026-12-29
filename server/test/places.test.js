// Where read_page's from_text begins to read (extension/background/tools/util.js, SPEC §5.2).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hideUrlLogins } from '../src/logins.js';

// (The module only needs `chrome` once a tool runs.)
const inert = new Proxy(function () {}, { get: (_t, k) => (k === 'then' ? undefined : inert), apply: () => inert });
globalThis.chrome ??= inert;
const util = await import('../../extension/background/tools/util.js');
const { beforeLogin, hasLogin, page, withoutCheckTokens, cutCheckTokens } = util;
const placesOf = (...args) => { const { ends, ...rest } = util.placesOf(...args); return rest; };

test('placesOf: as written first, any white space like any other', () => {
  const text = 'Menu\nFound 12 hits\nA (b) c.d [x] $5\nfoo\tbar\u00a0baz\n\nfoo\nbar 😀';
  const at = (w) => placesOf(text, w);
  assert.deepEqual(at('Found'), { at: [5], loose: false });
  assert.deepEqual(at('  foo bar '), { at: [text.indexOf('foo'), text.lastIndexOf('foo')], loose: false });
  assert.deepEqual(at('foo bar\nbaz'), { at: [text.indexOf('foo')], loose: false });
  for (const w of ['A (b) c.d', '[x] $5', '😀', '(b)']) assert.deepEqual(at(w), { at: [text.indexOf(w)], loose: false }, w);
  assert.deepEqual(at('c-d'), { at: [], loose: true }, '. is no wildcard');
  assert.deepEqual(at('\ud83d'), { at: [], loose: true }, 'no half of a character');
});

test('placesOf: then without regard to capitals, white space and characters that can\'t be seen', () => {
  assert.deepEqual(placesOf('共有12条', '共有 12 条'), { at: [0], loose: true });
  assert.deepEqual(placesOf('a FOO b', 'foo'), { at: [2], loose: true });
  assert.deepEqual(placesOf('foo Foo', 'foo'), { at: [0], loose: false }, 'only if there is none as written');
  assert.deepEqual(placesOf('x hy\u00adphen\u200bated', 'hyphenated'), { at: [2], loose: true });
  assert.deepEqual(placesOf('x hyphenated', 'hy\u00adphen\u200bated'), { at: [2], loose: true });
  assert.deepEqual(placesOf('some text', '\u200b\u200d'), { at: [], loose: true }, 'nothing that can be seen is nowhere, not everywhere');
});

test('placesOf: what cctether says itself doesn\'t count, also not in part', () => {
  const text = 'frame: it shows a PDF\nshows';
  assert.deepEqual(placesOf(text, 'shows', [[5, 21]]), { at: [22], loose: false });
  assert.deepEqual(placesOf(text, 'frame: it', [[5, 21]]), { at: [], loose: true });
  assert.deepEqual(placesOf(text, 'frame', [[5, 21]]), { at: [0], loose: false }, 'next to it does');
  assert.deepEqual(placesOf('abaaab', 'aab', [[0, 3]]), { at: [3], loose: false }, 'one that overlaps one that doesn\'t');
  assert.deepEqual(placesOf('ががか', 'が か'), { at: [1], loose: true });
  assert.deepEqual(placesOf('aaaa', 'aa'), { at: [0, 2], loose: false });
});

test('placesOf: as the list and the HTML write it', () => {
  const list = '[1] button "Delete \\"old report\\""\n[2] link "C:\\\\Temp"';
  assert.deepEqual(placesOf(list, 'Delete "old report"', [], 'interactive'), { at: [12], loose: false });
  assert.deepEqual(placesOf(list, 'C:\\Temp', [], 'interactive').at, [list.indexOf('C:')]);
  const html = '<p id="n">Terms &amp; Conditions, 共有&nbsp;12 条, a &lt; b</p><a title="say &quot;hi&quot;">';
  for (const [w, at] of [['Terms & Conditions', 10], ['Terms &amp; Conditions', 10], ['<p id="n">', 0], ['a < b', html.indexOf('a &lt;')], ['say "hi"', html.indexOf('say')], ['共有 12 条', html.indexOf('共有')]]) {
    assert.deepEqual(placesOf(html, w, [], 'html'), { at: [at], loose: false }, w);
  }
  assert.deepEqual(placesOf(html, '共有12条', [], 'html'), { at: [html.indexOf('共有')], loose: true });
  assert.deepEqual(placesOf('a b', 'a&nbsp;b', [], 'html'), { at: [], loose: true });
  assert.deepEqual(placesOf('x&nbsp;y', '&nbsp;', [], 'html').at, [1], 'copied from the HTML');
  assert.deepEqual(placesOf('a &amp; b, a & b', 'a & b', [], 'html').at, [0, 11]);
  assert.deepEqual(placesOf(list, 'C:\\\\Temp', [], 'interactive').at, [list.indexOf('C:')], 'copied from the list');
  assert.deepEqual(placesOf('a &amp; b', 'a & b'), { at: [], loose: true }, 'in text, &amp; is just that');
});

test('placesOf: accents, however they are stored', () => {
  assert.deepEqual(placesOf('File re\u0301sume\u0301.docx', 'r\u00e9sum\u00e9.docx'), { at: [5], loose: true });
  assert.deepEqual(placesOf('le caf\u00e9, CAFE', 'cafe'), { at: [9], loose: true }, 'é is not e');
  assert.deepEqual(placesOf('か\u3099くせい かくせい', 'かく せい'), { at: [6], loose: true });
  assert.deepEqual(placesOf('한글 문서', '한글문서'.normalize('NFD')), { at: [0], loose: true });
  assert.deepEqual(placesOf('File r\u00e9sum\u00e9.docx', 're\u0301sume\u0301.docx'), { at: [5], loose: true });
});

test('beforeLogin: a place inside the login of an address goes back to where the address starts', async () => {
  const text = 'see postgres://alice:s3cretpw@db.example/main and https://bob:pw2@a.example/x?u=alice, mail carol@example.com';
  for (const w of ['alice', 's3cretpw', '/alice', 'gres://alice', 'cretpw@db', 'bob', 'pw2@']) {
    const i = beforeLogin(text, text.indexOf(w));
    assert.doesNotMatch(hideUrlLogins(text.slice(i)).slice(0, 60), /s3cretpw|cretpw|pw2/, w);
  }
  for (const w of ['see', 'postgres', 'db.example', 'main', '/x?u', 'carol', 'example.com']) assert.equal(beforeLogin(text, text.indexOf(w)), text.indexOf(w), w);
  assert.equal(beforeLogin(text, text.lastIndexOf('alice')), text.lastIndexOf('alice'));
  assert.equal(beforeLogin('see https://example.org/', 10), 10, 'an address without a login');
  // However long they are, and in the other ways the service knows.
  for (const [login, w] of [[`https://alice:${'x'.repeat(5000)}@h.example/`, 'alice'], [`https://${'u'.repeat(5000)}bob:secret1@h.example/`, 'secret1'], ['//al:secret1@h.example/', 'al:'], ['http:al:secret1@h.example', 'secret1'],
    ['https:\\/\\/al:secret1@h.example', 'secret1'], [`x+y://al:secret1${'z'.repeat(50)}…`, 'secret1'], ['https://a.example/https://al:s@secret1@h.example/', 'secret1']]) {
    const long = `see ${login} and more`;
    const i = beforeLogin(long, long.indexOf(w));
    assert.ok(i < long.indexOf(w), w);
    assert.doesNotMatch(hideUrlLogins(`URL\n\n${long.slice(i)}`), /xxx|secret1/, login.slice(0, 40));
  }
  const t0 = performance.now();
  for (const big of ['http:'.repeat(2e5), '/'.repeat(1e6), 'a'.repeat(1e6), '://a@'.repeat(2e5)]) beforeLogin(big, big.length - 2);
  assert.ok(performance.now() - t0 < 3000);
});

test('placesOf: where each place ends, and whether it has a part of a login', () => {
  const found = (text, wanted, mode) => { const { at, ends } = util.placesOf(text, wanted, [], mode); return at.map((from, i) => [text.slice(from, ends[i]), hasLogin(text, from, ends[i])]); };
  assert.deepEqual(found('a foo b foo', 'foo'), [['foo', false], ['foo', false]]);
  assert.deepEqual(found('[1] link "https://al:s3cret@h.example/"', 'S3cret', 'interactive'), [['s3cret', true]]);
  assert.deepEqual(found('see https://al:s3cret@h.example/x', 'see https://al'), [['see https://al', true]]);
  assert.deepEqual(found('see https://al:s3cret@h.example/x', 'h.example/x'), [['h.example/x', false]]);
  assert.deepEqual(found('see https://al:s3cret@h.example/x', 'see https://'), [['see https://', false]]);
  assert.deepEqual(found('see  https://al:s3cret@h.example/x y', 'SEEhttps://al:s3cret@h.example/xy'), [['see  https://al:s3cret@h.example/x y', true]]);
  assert.deepEqual(found('a&nbsp;&amp;https://al:s3cret@h.example/', 'a &https://a', 'html'), [['a&nbsp;&amp;https://a', true]]);
});

test('placesOf: no page and no text can make it take long', () => {
  const zero = '\u200b';
  for (const [text, wanted, mode] of [
    [zero.repeat(5000), `${zero.repeat(150)}X`],
    [`${zero} `.repeat(5000), `${`${zero}\u00ad`.repeat(90)}X`],
    ['a '.repeat(50000), `${'a'.repeat(199)}b`],
    [`a${' '.repeat(5000)}`.repeat(20), `${'a '.repeat(90)}b`],
    ['&nbsp;'.repeat(20000), 'a b & c', 'html'],
    ['&amp;'.repeat(20000), `${'&'.repeat(150)}z`, 'html'],
    ['\\'.repeat(60000), `${'\\'.repeat(150)}z`, 'interactive'],
    ['&nbsp;'.repeat(20000), `${'&nbsp;'.repeat(30)}z`, 'html'],
    ['&nbsp;'.repeat(20000), `${'& nbsp;'.repeat(25)}z`, 'html'],
    ['&nbsp;'.repeat(20000), `${'nbsp; &'.repeat(25)}z`, 'html'],
    ['a'.repeat(1e6), `${'a'.repeat(199)}b`],
    ['文字 é😀 '.repeat(2e5), 'nowhere', 'html'],
  ]) {
    const t0 = performance.now();
    assert.deepEqual(placesOf(text, wanted, [], mode).at, []);
    assert.ok(performance.now() - t0 < 3000, `took ${Math.round(performance.now() - t0)} ms`);
  }
});

test('page: no cut ever shows a part of a login, and every page goes further', () => {
  const texts = [
    'see postgres://admin:s3cretpw@db.example/main and https://bob:pw2secret@h.example/x?u=carol@example.com, ok',
    `https://al:${'s3cretpw'.repeat(20)}@h.example/ then https://token1secret@h.example`,
    'a\n//al:s3cretpw@h.example/b\nhttp:al:s3cretpw@h.example\nhttps:\\/\\/al:s3cretpw@h.example/',
    `x+y://al:s3cretpw${'s3cretpw'.repeat(9)}… and http://a.example/https://al:s3cretpw@h.example/`,
    '文字https://al:s3cretpw@h.example/，更多文字 https://h.example/no/login@here',
  ];
  // Any four characters of a password (or of a token), as the service passes them on.
  const secret = /s3cr|3cre|cret|retp|etpw|tpws|pws3|ws3c|pw2s|w2se|toke|oken|ken1|en1s|n1se/;
  for (const text of texts) {
    const whole = hideUrlLogins(text);
    assert.doesNotMatch(whole, secret);
    for (let max = 1; max < text.length + 2; max++) {
      const parts = [];
      for (let offset = 0, n = 0; ; n++) {
        const p = page(text, offset, max);
        const shown = hideUrlLogins(`URL: x\n\n${p.slice}\n${p.note}`);
        assert.doesNotMatch(shown, secret, `${max} from ${offset}: ${shown}`);
        parts.push(p.slice);
        if (p.end === text.length) break;
        assert.ok(p.end > offset, `${max} from ${offset} ends at ${p.end}`);
        assert.ok(String(p.note).endsWith(`To continue, call again with offset: ${p.end}.`));
        offset = p.end;
        assert.ok(n <= text.length);
      }
      const read = hideUrlLogins(parts.join('')).replaceAll('[login hidden by cctether][login hidden by cctether]', '[login hidden by cctether]');
      for (const word of ['see', 'main', 'carol@example.com', 'ok', 'then', 'and', 'b', '更多文字', '/no/login@here']) if (whole.includes(word)) assert.ok(read.includes(word), `${word} with ${max}`);
    }
    // An offset the caller made up, or one from before the page changed: it can go back a little, but gets to the end.
    for (let start = 0; start <= text.length + 3; start++) {
      for (const max of [7, 40, 500]) {
        for (let offset = start, n = 0, end = 0; end < text.length; offset = end, n++) {
          const p = page(text, offset, max);
          assert.doesNotMatch(hideUrlLogins(`URL: x\n\n${p.slice}`), secret, `${max} from ${offset}: ${p.slice}`);
          assert.ok(n < 100, `${max} from ${start}: no end`);
          ({ end } = p);
        }
      }
    }
  }
  const plain = (p) => ({ ...p, note: String(p.note) });
  assert.deepEqual(plain(page('https://al:s3cretpw@h.example/x', 0, 12)), { slice: 'https://[login hidden by cctether]', note: 'Showing characters 0–19 of 31. To continue, call again with offset: 19.', end: 19, total: 31 });
  assert.deepEqual(plain(page('no address here', 3, 5)), { slice: 'addre', note: 'Showing characters 3–8 of 15. To continue, call again with offset: 8.', end: 8, total: 15 });
  // However many slashes an address begins with: no more than was asked for.
  const slashes = `https:${'/'.repeat(5000)}al:s3cretpw@h.example/x`;
  for (const [offset, max] of [[0, 500], [0, 5005], [100, 20], [5010, 30]]) {
    const p = page(slashes, offset, max);
    assert.ok(p.slice.length <= max + 50, `${p.slice.length} for ${max}`);
    assert.doesNotMatch(hideUrlLogins(p.slice), secret);
  }
  const t0 = performance.now();
  for (const big of ['http:'.repeat(2e5), 'a'.repeat(1e6), '://a@'.repeat(2e5), `https://${'a:'.repeat(5e5)}@h`]) for (let i = 0; i < 5; i++) page(big, i * 1000, 500);
  assert.ok(performance.now() - t0 < 5000);
});

test('withoutCheckTokens: what Cloudflare\'s check adds to an address, wherever it stands', () => {
  for (const [from, to] of [
    ['https://h/x?__cf_chl_rt_tk=a.B-1_2', 'https://h/x'],
    ['https://h/x?a=1&__cf_chl_rt_tk=a.B-1.', 'https://h/x?a=1.'],
    ['https://h/x?__cf_chl_tk=a&b=2 next', 'https://h/x?b=2 next'],
    ['https://h/x?__cf_chl_a=1&__cf_chl_b=2&c=3&__cf_chl_d=4#top', 'https://h/x?c=3#top'],
    ['"https://h/x?__cf_chl_a=1&__cf_chl_b=2"', '"https://h/x"'],
    ['https://h/x?__cf_chl_a=1…', 'https://h/x…'],
    ['https://h/x?__cf_chl_a=&b=1, and ?__cf_chl_=', 'https://h/x?b=1, and ?__cf_chl_='],
    ['the word __cf_chl_opt alone', 'the word __cf_chl_opt alone'],
    ['?__cf_chl_a=http:...…', '?__cf_chl_a=http:...…'], // (cut off: it could be a login)
    ['"/x?a=1&amp;__cf_chl_a=1&amp;b=2" "/x?a=1&amp;__cf_chl_a=1"', '"/x?a=1&amp;b=2" "/x?a=1"'],
  ]) assert.equal(withoutCheckTokens(from), to);
  // Places in the text move with it; what is inside of one that is cut out is where that was.
  const text = 'ab /x?__cf_chl_a=1 cd /y?__cf_chl_b=2&c=3 ef';
  const at = (w) => [text.indexOf(w), text.indexOf(w) + w.length];
  const cut = cutCheckTokens(text, ['ab', 'cd', 'c=3', 'ef'].map(at), [at('l_a=1 cd'), [0, text.length]]);
  assert.equal(cut.text, 'ab /x cd /y?c=3 ef');
  assert.deepEqual(cut.lists.map((l) => l.map(([from, to]) => cut.text.slice(from, to))), [['ab', 'cd', 'c=3', 'ef'], [' cd', cut.text]]);
  const t0 = performance.now();
  for (const big of ['?__cf_chl_a=.'.repeat(1e5), '&__cf_chl_a=.'.repeat(1e5), `?__cf_chl_a=${'.'.repeat(1e6)}`, `?__cf_chl_a=${'.'.repeat(1e6)}b`, `https://${'&__cf_chl_a=1'.repeat(1e5)}@h`, `?__cf_chl_${'a'.repeat(1e6)}`]) withoutCheckTokens(big);
  assert.ok(performance.now() - t0 < 5000);
});

test('one after the other, as a result goes out: no login that the service hides comes to light by what is left out', () => {
  const secret = /s3cr|3cre|cret/;
  const out = (text, offset, max) => { const p = page(text, offset, max); return { ...p, shown: hideUrlLogins(withoutCheckTokens(`URL: x\n\n${p.slice}\n${p.note}`)) }; };
  assert.equal(hideUrlLogins(withoutCheckTokens('https://alice:s3cret&__cf_chl_x=1@h.example/path')), 'https://[login hidden by cctether]@h.example/path');
  assert.equal(hideUrlLogins(withoutCheckTokens('https://h/?__cf_chl_x=https://al:pw&s3cret@h/')), 'https://h/?__cf_chl_x=https://[login hidden by cctether]@h/');
  // Texts made of all that matters, one after the other (always the same ones).
  const pieces = ['https://', '//', 'http:', 'al:', 's3cret', '@', 'h.example', '/', '?', '&', '&__cf_chl_x=', '?__cf_chl_rt_tk=', '1', '.', ' ', '"', '…', '#', '=', ',', '&amp;'];
  let seed = 7;
  const pick = (n) => { // (mulberry32)
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
  const seen = new Set();
  let both = 0;
  for (let i = 0; i < 50000; i++) {
    // Half of them with an address with a login somewhere, or few would have one.
    const some = (n) => Array.from({ length: pick(n) }, () => pieces[pick(pieces.length)]).join('');
    const text = pick(2) ? some(15) : `${some(6)}${['https://', '//', 'http:'][pick(3)]}${some(3)}al:${some(3)}s3cret${some(4)}@${some(6)}`;
    if (!text.includes('s3cret') || seen.has(text) || secret.test(hideUrlLogins(`URL: x\n\n${text}`))) continue; // (nothing that the service could hide)
    seen.add(text);
    if (text.includes('__cf_chl_')) both++;
    const left = cutCheckTokens(text).text;
    assert.doesNotMatch(hideUrlLogins(withoutCheckTokens(`URL: x\n\n${text}`)), secret, text);
    for (const max of [1, 5, 11, 200]) {
      for (let offset = 0, end = -1; end < left.length; offset = end) {
        const p = out(left, offset, max);
        assert.doesNotMatch(p.shown, secret, `${text}, ${max} from ${offset}`);
        assert.ok(p.end > offset || p.end === left.length, text);
        ({ end } = p);
      }
    }
  }
  assert.ok(seen.size > 5000 && both > 2000, `${seen.size} texts, ${both} of them with both`);
});
