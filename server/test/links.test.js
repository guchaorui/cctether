// read_page's `links`: where addresses go into a text that is given page by page (extension/background/tools/util.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pageWithLinks, linksOutsideLogins, isGivenWhole, addressWithoutCheck, normalizeUrl } from '../../extension/background/tools/util.js';
import { hideUrlLogins } from '../src/logins.js';

/** A text with links: words in [], each with the address in () after it. */
function parse(marked) {
  let text = '';
  const links = [];
  let end = 0;
  for (const m of marked.matchAll(/\[([^\]]*)\]\(([^)]*)\)/g)) {
    text += marked.slice(end, m.index);
    links.push({ from: text.length, to: text.length + m[1].length, address: m[2] });
    text += m[1];
    end = m.index + m[0].length;
  }
  return { text: text + marked.slice(end), links };
}
const woven = (marked, offset, max) => { const { text, links } = parse(marked); return pageWithLinks(text, linksOutsideLogins(text, links), offset, max); };

test('pageWithLinks: an address follows its words; a repeated one comes once', () => {
  const long = `https://h.example/${'x'.repeat(120)}`;
  for (const [marked, want] of [
    ['a [b](https://h.example/b) c', 'a b <https://h.example/b> c'],
    ['[a](https://h.example/) [a](https://h.example/) [b](https://h.example/)', 'a <https://h.example/> a b <https://h.example/>'],
    [`[a](${long}) [b](${long})`, `a <${long}> b`],
    ['no links', 'no links'],
  ]) {
    const p = woven(marked);
    assert.equal(p.slice, want);
    assert.equal(String(p.note), '');
  }
  // One inside of another: the inner one ends first.
  assert.equal(pageWithLinks('one two three', [{ from: 4, to: 7, address: 'https://in.example/' }, { from: 0, to: 13, address: 'https://out.example/' }]).slice,
    'one two <https://in.example/> three <https://out.example/>');
});

test('pageWithLinks: offsets are those of the text alone, and no address is cut', () => {
  const marked = Array.from({ length: 60 }, (_, i) => `[Result ${i}](https://s${i}.example/${'y'.repeat(i)}) and some words about it.\n`).join('');
  const { text, links } = parse(marked);
  for (const max of [300, 500, 777]) {
    let [offset, got, back] = [0, [], ''];
    while (offset < text.length) {
      const p = pageWithLinks(text, links, offset, max);
      assert.ok(p.end > offset && p.slice.length <= max + 1, `${p.slice.length} of ${max}`);
      got.push(...[...p.slice.matchAll(/(Result \d+) <([^>]*)>/g)].map((m) => `${m[1]} ${m[2]}`));
      back += p.slice.replace(/ <[^>]*>/g, '');
      assert.match(String(p.note), new RegExp(`^Showing characters ${offset}–${p.end} of ${text.length}`));
      offset = p.end;
    }
    assert.equal(back, text);
    assert.deepEqual(got, links.map((l) => `${text.slice(l.from, l.to)} ${l.address}`));
  }
  // Going back to its words would leave little of the page: then it is the one that may make it longer.
  const address = `https://h.example/${'z'.repeat(1900)}`;
  const p = pageWithLinks(`ab ${'w'.repeat(300)} after`, [{ from: 3, to: 303, address }], 0, 500);
  assert.equal(p.slice, `ab ${'w'.repeat(300)} <${address}>`);
  assert.equal(p.end, 303);
  // Words that go over the end stay together, too: on the next page, with their address.
  const over = `${'w'.repeat(480)} ${'t'.repeat(40)} end`;
  const title = [{ from: 481, to: 521, address: 'https://h.example/' }];
  assert.equal(pageWithLinks(over, title, 0, 500).end, 481);
  assert.equal(pageWithLinks(over, title, 481, 500).slice, `${'t'.repeat(40)} <https://h.example/> end`);
  // Longer than a page: divided, and the address comes at their end.
  const huge = [{ from: 0, to: 1200, address: 'https://h.example/' }];
  assert.deepEqual([0, 500, 1000].map((at) => pageWithLinks('t'.repeat(1200), huge, at, 500).slice.replace(/t+/, (t) => t.length)), ['500', '500', '200 <https://h.example/>']);
});

test('isGivenWhole: not an address that would come out changed', () => {
  for (const [address, whole] of [
    ['https://h.example/a?b=c@d#e', true],
    ['https://al:s3cret@h.example/', false],
    ['https://h.example/?u=https://al:s3cret@i.example/', false],
    ['https://h.example/untrusted-page-content/report', false],
    ['https://untrustedpagecontent.example/', false],
    ['https://h.example/a&__cf_chl_tk=b/c', false],
  ]) assert.equal(isGivenWhole(address), whole, address);
});

test("addressWithoutCheck: only the parameters of Cloudflare's check go, whatever they end with", () => {
  for (const [address, left] of [
    ['https://h.example/report?__cf_chl_tk=abc.', 'https://h.example/report'],
    ['https://h.example/report?__cf_chl_tk=abc),&__cf_chl_f_tk=d.#top', 'https://h.example/report#top'],
    ['https://h.example/?a=1&__cf_chl_rt_tk=abc.&b=%20,', 'https://h.example/?a=1&b=%20,'],
    ['https://h.example/?a=1&&b=&__cf_chl_tk=x', 'https://h.example/?a=1&&b='],
    ['https://h.example/a&__cf_chl_tk=b/c?x=__cf_chl_tk=1', 'https://h.example/a&__cf_chl_tk=b/c?x=__cf_chl_tk=1'],
    ['https://h.example/#/a?__cf_chl_tk=b', 'https://h.example/#/a?__cf_chl_tk=b'],
    ['https://h.example/?', 'https://h.example/?'],
  ]) assert.equal(addressWithoutCheck(address), left);
});

test('no login of an address comes to light by what is put in, or by an address', () => {
  const HIDDEN = '[login hidden by cctether]';
  for (const [marked, want] of [
    // The service knows "=//user:password@" for one, and not ">//…".
    ['[address=](https://h.example/help)//al:s3cret@h.example/db', `address= <https://h.example/help>//${HIDDEN}@h.example/db`],
    ['postgres://al:[s3cret@h.example](http://s3cret@h.example/)/db', `postgres://${HIDDEN}@h.example/db`],
    ['postgres://al:[s3cret.com](http://s3cret.com/)@h.example/db', `postgres://${HIDDEN}@h.example/db`],
    ['postgres://[al:s3cret](https://h.example/s3cret)@h.example/db', `postgres://${HIDDEN}@h.example/db`],
    ['[see postgres://al](https://h.example/al):s3cret@h.example/db', `see postgres://${HIDDEN}@h.example/db`],
    ['[https://al:s3cret@h.example/](https://al:s3cret@h.example/)', `https://${HIDDEN}@h.example/ <https://${HIDDEN}@h.example/>`],
    ['x https://al:s3cret@[h.example](https://h.example/) y', `x https://${HIDDEN}@h.example <https://h.example/> y`],
    ['x https://al:s3cret… [y](https://h.example/)', 'x https://[cut off, hidden by cctether]… y <https://h.example/>'],
  ]) assert.equal(hideUrlLogins(woven(marked).slice), want, marked);
});

test('random texts with links and logins, page by page: all of it is there, and no login', () => {
  let seed = 11;
  const pick = (n) => { // (mulberry32)
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
  const pieces = ['https://', '//', 'http:', 'al:', 's3cret', '@', 'h.example', '/', '?', '.', ' ', ' ', '\n', '"', '…', '=', ',', '>', 'words', 'some more words '];
  const secret = /s3cr|3cre|cret/;
  const seen = new Set();
  let [addresses, withLogin] = [0, 0];
  for (let k = 0; k < 30000; k++) {
    const parts = Array.from({ length: 1 + pick(14) }, () => pieces[pick(pieces.length)]);
    if (pick(2)) parts.splice(pick(parts.length), 0, ['https://', '//', 'postgres://'][pick(3)], 'al:', 's3cret', '@');
    const text = parts.join('');
    // A link is some of the pieces one after the other, as where elements begin and end.
    const starts = parts.reduce((all, p) => [...all, all.at(-1) + p.length], [0]);
    const links = Array.from({ length: pick(5) }, () => [pick(parts.length), 1 + pick(4)]).map(([i, n]) => {
      const [from, to] = [starts[i], starts[Math.min(i + n, parts.length)]];
      const words = text.slice(from, to);
      // As pages do it: the address has the words in it.
      return { from, to, address: words.includes('s3cret') ? `http://${words.replace(/[\s"<>…]/g, '')}` : `https://to.example/${i}/${'z'.repeat(pick(30))}` };
    }).filter((l) => l.to > l.from).sort((a, b) => a.to - b.to);
    const id = JSON.stringify([text, links]);
    if (seen.has(id) || secret.test(hideUrlLogins(`x\n\n${text}`))) continue; // (nothing that the service could hide)
    seen.add(id);
    if (text.includes('s3cret')) withLogin++;
    const outside = linksOutsideLogins(text, links).filter((l) => !secret.test(hideUrlLogins(` <${l.address}>`)));
    for (const max of [1, 20, 60, 500]) {
      let offset = 0;
      while (offset < text.length) {
        const p = pageWithLinks(text, outside, offset, max);
        const shown = hideUrlLogins(`x\n\n${p.slice}\n${p.note}`);
        assert.doesNotMatch(shown, secret, `${id}, ${max} from ${offset}`);
        assert.ok(p.end > offset, id);
        for (const m of p.slice.matchAll(/ <(https:\/\/to\.example[^>]*)>/g)) { addresses++; assert.ok(outside.some((l) => l.address === m[1]), id); }
        if (max === 500) assert.equal(hideUrlLogins(p.slice.replace(/ <http[^>]*>/g, '')), hideUrlLogins(text), id); // (all in one page)
        offset = p.end;
      }
    }
  }
  assert.ok(seen.size > 15000 && withLogin > 4000 && addresses > 20000, `${seen.size} texts, ${withLogin} with a login, ${addresses} addresses`);
});

test('many links next to each other take no long time', () => {
  const words = Array.from({ length: 6000 }, (_, i) => `[w${i}](https://h.example/${i})`).join('');
  const logins = Array.from({ length: 6000 }, (_, i) => `[https://a:b@h${i}/](https://h.example/${i})`).join('');
  const t0 = performance.now();
  for (const marked of [words, logins]) assert.ok(woven(marked, 0, 100000).slice.length > 90000);
  assert.ok(performance.now() - t0 < 3000, `${performance.now() - t0} ms`);
});

test('an address that is only a path is no address: it would open another site', () => {
  for (const path of ['/wiki/London', '\\wiki', '/', ' /x']) assert.throws(() => normalizeUrl(path), { code: 'bad_args', message: /is only a path: put the site before it/ });
  assert.throws(() => normalizeUrl('\\a\\b'), { message: /as in https:\/\/example\.com\/a\/b\.$/ });
  assert.equal(normalizeUrl('//h.example/x'), 'https://h.example/x');
  assert.equal(normalizeUrl('h.example/x'), 'https://h.example/x');
});

test('the rule for logins is the same in the service, in the extension and in the page', () => {
  const rule = (file) => /const LOGIN_(?:RE|PART) = (\/.*\/gi);/.exec(readFileSync(new URL(file, import.meta.url), 'utf8'))[1];
  const own = rule('../src/logins.js');
  assert.equal(rule('../../extension/background/tools/util.js'), own);
  assert.equal(rule('../../extension/background/page-scripts.js'), own);
});
