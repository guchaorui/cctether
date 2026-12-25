// Where read_page's from_text begins to read (extension/background/tools/util.js, SPEC §5.2).

import { test } from 'node:test';
import assert from 'node:assert/strict';

// (The module only needs `chrome` once a tool runs.)
const inert = new Proxy(function () {}, { get: (_t, k) => (k === 'then' ? undefined : inert), apply: () => inert });
globalThis.chrome ??= inert;
const { placesOf, beforeLogin } = await import('../../extension/background/tools/util.js');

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
  const { hideUrlLogins } = await import('../src/logins.js');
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
