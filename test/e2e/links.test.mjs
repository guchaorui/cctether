// End-to-end tests for read_page's `links` (the address after each link's words), and for parts of
// logins that a page has made a link of. Same setup as reading.test.mjs.
//
// Run: node --test test/e2e/links.test.mjs

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { launchChrome } from './lib/chrome.js';
import { hideUrlLogins } from '../../server/src/logins.js';

const EXT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'extension');
const EXT_ID = 'nfebjhhcnoilmfjacolkofphfekkjioh';
const HIDDEN = '[login hidden by cctether]';

let browser;
let sw;
let base;
let server;

const routes = new Map(); // path → html
let pages = 0;
/** Serve this HTML ("BASE" in it is where); returns its address. */
function page(html) {
  const path = `/p${++pages}`;
  routes.set(path, `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Links</title></head><body>${html.replaceAll('BASE', base)}</body></html>`);
  return base + path;
}

async function call(name, args = {}) {
  return sw.evaluate(`self.cctether.runTool(${JSON.stringify(name)}, ${JSON.stringify(args)})
    .then((r) => ({ ok: true, r }), (e) => ({ ok: false, code: e.code, message: e.message }))`);
}
/** Call a tool that must succeed; returns its text, as the service gives it to Claude. */
async function ok(name, args = {}) {
  const res = await call(name, args);
  assert.ok(res.ok, `${name} ${JSON.stringify(args)} failed: ${res.code}: ${res.message}`);
  return hideUrlLogins(res.r.content.map((c) => c.text ?? '').join('\n'));
}
async function open(url) {
  const res = await call('open_tab', { url });
  assert.ok(res.ok, `open_tab ${url} failed: ${res.message}`);
  return res.r.tab.id;
}
const close = (tab) => ok('close_tab', { tab });
/** { note, body } of read_page's text: what it says about the links, and the page's own words. */
async function read(tab, args = {}) {
  const text = await ok('read_page', { tab, links: true, ...args });
  const [, note, body] = /\n(Links: [^\n]*)\n\n([^]*)\n<\/untrusted-page-content>/.exec(text) ?? assert.fail(text);
  return { note, body, text };
}
const without = (t) => t.replace(/ <https?:[^>]*>/g, '');

before(async () => {
  server = http.createServer((req, res) => {
    const html = routes.get(new URL(req.url, 'http://x').pathname);
    res.writeHead(html ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html ?? 'not found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await launchChrome({ extensions: [EXT] });
  sw = await browser.extensionWorker(EXT_ID);
});
after(async () => {
  await browser?.close();
  server.closeAllConnections();
  server.close();
});

const PNG = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

test('links: the whole address after the words, and what has none is counted', async () => {
  const far = `https://ads.example/${'a'.repeat(1900)}`;
  const own = `/menu?x=${'m'.repeat(200)}`;
  const tab = await open(page(`
    <p>See <a href="/a/b?q=1#part">the part</a>, then <a href="https://other.example/x">other site</a>. <a href="//cdn.example/y">no scheme</a></p>
    <p><a href="#here">in page</a> <a href="">itself</a> <a href="#/inbox">app page</a></p>
    <p><a href="https://other.example/t#:~:text=some%20words">text fragment</a> <a href="https://other.example/t#id:~:text=some">both</a></p>
    <p><a href="javascript:void 0">script</a> <a href="mailto:ann@example.com">write to Ann</a> <a href="http://[bad">broken</a> <a>no href</a></p>
    <p><a href="${far}">long</a> <a href="${far}xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx">too long</a></p>
    <p><a href="${own}">menu</a></p><h3><a href="${own}1">result</a></h3><a href="${own}2"><h3>card</h3><div>its site</div></a>
    <p><a href="/pic"><img src="${PNG}" alt="Cat" width=20 height=20></a> <a href="/pic2"><img src="${PNG}" alt="Dog" width=20 height=20></a> <a href="/pic2">dog words</a></p>
    <p><a href="/same">same</a> <a href="/same">same</a> <a href="/same">other words</a></p>
    <p>gone: <a href="/h1" hidden>GONE</a><a href="/h2" style="visibility:hidden">GONE</a> end</p>
    <svg width=90 height=20><a href="/svg"><text y=15>drawn</text></a></svg><svg width=90 height=20><a xlink:href="/old"><text y=15>older</text></a></svg>`));
  const { note, body } = await read(tab);
  assert.equal(note, 'Links: the address follows the words, in < >. A repeated one is given only once. Left out: 1 over 200 characters, on this site, 1 over 2000 characters, 1 without words (a picture), 2 to a place in this page, '
    + '3 not to a web address (mailto:, javascript: and the like). Click those with mode "interactive", or get their addresses with evaluate.');
  for (const line of [
    `See the part <${base}/a/b?q=1#part>, then other site <https://other.example/x>. no scheme <http://cdn.example/y>`,
    `in page itself app page <${base}/p${pages}#/inbox>`,
    'text fragment <https://other.example/t> both <https://other.example/t#id>',
    'script write to Ann broken no href',
    `long <${far}> too long`,
    'menu',
    `result <${base}${own}1>`,
    `its site <${base}${own}2>`,
    `dog words <${base}/pic2>`,
    `same <${base}/same> same other words <${base}/same>`,
    'gone: end',
    `drawn <${base}/svg>`,
    `older <${base}/old>`,
  ]) assert.ok(body.split('\n').some((l) => l.trim().replace(/ +/g, ' ') === line || l.includes(line)), `${line}\n---\n${body}`);
  // The words are the same as without them.
  const plain = await ok('read_page', { tab });
  assert.ok(plain.includes(`\n\n${without(body)}\n</untrusted`), `${plain}\n---\n${without(body)}`);
  assert.doesNotMatch(plain, /Links:/);
  assert.equal(await ok('read_page', { tab, links: false }), plain);
  for (const mode of ['interactive', 'html']) assert.deepEqual(await call('read_page', { tab, mode, links: true }), { ok: false, code: 'bad_args', message: '`links` is for mode "text".' });
  await close(tab);
});

test('links: pages with none, and with none to give', async () => {
  const tab = await open(page('<p>Only words.</p>'));
  assert.equal((await read(tab)).note, 'Links: there are none here.');
  await ok('navigate', { tab, url: page('<p><a href="#x">x</a></p><div style="height:3000px"></div><p id=x>there</p>') });
  assert.equal((await read(tab)).note, 'Links: no address to give. Left out: 1 to a place in this page.');
  await close(tab);
});

test('links: each address stands at its own words, whatever the page is made of', async () => {
  // Every link's words are its number; its address ends with the same one.
  let n = 0;
  const a = (words = 'w', attrs = '') => `<a href="https://to.example/${++n}" ${attrs}>${words}${n}</a>`;
  const tab = await open(page(`
    <table><caption>${a()}</caption><tr><td>${a()}<td>${a()}<table><tr><td>${a()}</table></table>
    <ul><li>${a()}<li>x ${a()} y</ul><pre>one\n  ${a()}\n\n two ${a()}</pre>
    <p style="text-transform:capitalize">cap ${a('fo<b>ur</b> five ')} x</p>
    <div lang="tr" style="text-transform:uppercase">iki ${a('istanbul')}</div>
    <div lang="el" style="text-transform:uppercase">Ειδήσεις ${a('νέα ΐ')} και άλλα</div><p>${a()}</p>
    <div lang="el" style="text-transform:uppercase">Πολιτική ${a('άρθρο')}</div>
    <div lang="tr" style="text-transform:uppercase">ilk <span lang="en">title ${a('istanbul i')}</span> <span lang="">kupasi ${a('ışık i')}</span></div><p lang="tr">İğdır ${a('Iğdır İ')}</p>
    <x-c>${a('slotted')}<template shadowrootmode=open><p>in shadow ${a('shadow')}</p><i><slot></slot></i></template></x-c>
    <details open><summary>${a()}</summary>${a()}</details><details><summary>closed</summary><a href="/no">GONE</a></details>
    <select><option>one<option>two</select>${a()}<button>b ${a()}</button><textarea>typed</textarea>${a()}
    <ruby>${a('字')}<rt>zi</rt></ruby><p>a&nbsp;b ${a()}&#8203; c</p><span style="display:inline-block">${a()}</span>${a()}
    <div style="display:flex"><span>${a()}</span><span>${a()}</span></div><div style="columns:2">${a()} words ${a()}</div>
    <div style="height:3000px"></div><section style="content-visibility:auto;contain-intrinsic-size:auto 500px"><p>late ${a('late')} words</p></section>
    <section lang="tr" style="content-visibility:auto;contain-intrinsic-size:auto 500px"><p id=caps>kupasi ışık ${a('Kupası İki')} iki</p></section>
    <iframe title="inner" width=300 height=80 srcdoc="${a('framed').replaceAll('"', '&quot;')} and <a href='#x'>place</a>"></iframe>`));
  await ok('wait_for', { tab, text: 'framed' });
  // Not drawn yet, words can still be there without the capitals that their style asks for by now.
  await ok('evaluate', { tab, expression: "document.body.innerText; document.head.insertAdjacentHTML('beforeend', '<style>#caps { text-transform: uppercase }</style>'); 0" });
  const { note, body, text } = await read(tab);
  assert.equal(note, 'Links: the address follows the words, in < >. A repeated one is given only once. Left out: 1 to a place in this page.', text);
  const got = [...body.matchAll(/(\d+) <https:\/\/to\.example\/(\d+)>/g)];
  for (const [at, words, address] of got) assert.equal(words, address, at);
  assert.equal(got.length, n, text);
  assert.ok((await ok('read_page', { tab })).includes(`\n\n${without(body)}\n</untrusted`));
  // Only a part of the page: the link itself, something in it, a frame.
  for (const [selector, want] of [
    ['a[href$="/1"]', 'w1 <https://to.example/1>'],
    ['b', 'ur <https://to.example/9>'],
    ['iframe', `framed${n} <https://to.example/${n}> and place`],
  ]) assert.equal((await read(tab, { selector })).body, want);
  await close(tab);
});

test('links: if the words can\'t be told apart, there is no address rather than one in the wrong place', async () => {
  // All of an SVG's text is read if it is asked for by itself: also a <title>, that nothing draws.
  const tab = await open(page('<svg width=200 height=30><title>London</title><a href="/london"><text y="20">London</text></a></svg>'));
  const { note, body } = await read(tab, { selector: 'svg' });
  assert.equal(body.replace(/\s+/g, ''), 'LondonLondon');
  assert.match(note, /^Links: no address to give\. Left out: 1 whose place in the text can't be told\./);
  // The same words elsewhere can pass for the link's, whichever way one counts: then no address is given at all.
  const words = Array.from({ length: 12 }, (_, i) => `<text y="${40 + i * 15}">line ${i}</text>`).join('');
  for (const html of [
    `<title>London</title><a href="/london"><text y="20">London</text></a>${words}<title>more</title><text y="290">end</text>`,
    `<title>London</title><a href="/first"><text y="20">London</text></a><text x="100" y="20">${'London'.repeat(6)}</text>`,
    `<text y="20">${'London'.repeat(6)}</text><a href="/last"><text x="400" y="20">London</text></a><title>London</title>`,
    '<text y="20">Buy</text><title>!</title><a href="/buy"><text y="40">Now</text></a><title>BuyNow</title>',
  ]) {
    await ok('navigate', { tab, url: page(`<svg width=900 height=300>${html}</svg>`) });
    const r = await read(tab, { selector: 'svg' });
    assert.doesNotMatch(r.body, /</, html);
    assert.match(r.note, /1 whose place in the text can't be told/);
  }
  await close(tab);
});

test('links: very long addresses take no long time, and one that would come out changed is not given', async () => {
  const tab = await open(page(`<p id=here>x</p><script>
    const add = (href, words) => { const p = document.createElement('p'); p.append(Object.assign(document.createElement('a'), { href, textContent: words })); document.body.append(p); };
    for (let i = 0; i < 30; i++) add('https://other.example/#' + '#'.repeat(200000), 'w' + i);
    add('https://h.example/untrusted-page-content/report', 'report');
    add('https://al:s3cret@h.example/', 'with a login');
    add('https://h.example/#:~:text=a', 'highlight');
    add('https://h.example/x?__cf_chl_tk=abc&y=1', 'check');
    add('https://h.example/report?__cf_chl_tk=abc.', 'check, with a dot');
  </script>`));
  const t0 = Date.now();
  const { note, body } = await read(tab);
  assert.ok(Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
  assert.match(note, /Left out: 30 over 2000 characters, 2 with a login in them, or otherwise not to be shown as they are\./);
  assert.deepEqual(body.match(/<[^>]*>/g), ['<https://h.example/>', '<https://h.example/x?y=1>', '<https://h.example/report>']);
  await close(tab);
});

test('links: page by page nothing is cut or missing, and from_text goes by the words', async () => {
  const count = 60;
  const tab = await open(page(Array.from({ length: count }, (_, i) => `<p><a href="https://s${i}.example/${'x'.repeat(i)}/${i}">Result number ${i}</a> snippet of ${i}, some more words about it.</p>`).join('')));
  const plain = await ok('read_page', { tab });
  for (const max_chars of [500, 777]) {
    let [offset, got, back, parts] = [0, [], '', 0];
    for (;;) {
      const { body, text } = await read(tab, { max_chars, offset });
      assert.ok(body.length <= max_chars + 1, `${body.length}`); // (a line break at the end)
      got.push(...[...body.matchAll(/number (\d+) <https:\/\/s(\d+)\.example\/x*\/(\d+)>/g)].map((m) => (m[1] === m[2] && m[2] === m[3] ? Number(m[1]) : m[0])));
      back += without(body);
      parts++;
      const next = /call again with offset: (\d+)/.exec(text)?.[1];
      if (!next) break;
      assert.ok(Number(next) > offset);
      offset = Number(next);
    }
    assert.deepEqual(got, Array.from({ length: count }, (_, i) => i));
    assert.ok(parts > 5 && plain.replace(/\s+/g, '').includes(back.replace(/\s+/g, '')));
  }
  const found = await read(tab, { from_text: 'number 41 snippet', max_chars: 500 });
  assert.ok(found.body.startsWith(`number 41 <https://s41.example/${'x'.repeat(41)}/41> snippet of 41`), found.body);
  assert.equal((await call('read_page', { tab, links: true, from_text: 's41.example' })).code, 'not_found');
  await close(tab);
});

test('a part of a login that the page has made a link of is hidden, however it is read', async () => {
  const tab = await open(page(`
    <p id=one>postgres://admin:<a id=a1 href="mailto:s3cret@db.example.com" title="s3cret@db.example.com">s3cret@db.example.com</a>/main</p>
    <p id=two>mysql://root:<a id=a2 href="http://p4ss.com/">p4ss.com</a>@db.example.com/x</p>
    <p id=three><a id=a3 href="https://h.example/">redis://us3r:hunt</a>er2@cache.example.com</p>
    <p id=four>amqp://al:<a id=a4 href="/x"><b id=b4>pw%20ward1</b>x</a>@q.example.com</p>
    <p id=five style="text-transform:uppercase">ftp://al:<a id=a5 href="/y">upp3r@f.example.com</a></p>
    <p>Write to <a id=a6 href="mailto:bob@example.com">bob@example.com</a>, see https://h.example/@<a id=a7 href="/carol">carol@example.com</a></p>
    <table><tr><td>https://i.example</td><td><a href="mailto:ivan@example.com">ivan@example.com</a></td></tr></table><p>https://j.example<br><a href="mailto:judy@example.com">judy@example.com</a></p>
    <pre><i>ssh</i><i>://</i><i>u:</i><i>s3cret</i><i>@</i><i>h</i></pre>`));
  const secret = /s3cret|p4ss|us3r|hunt|er2|upp3r|pw%20w|rd1/i;
  const none = (t, what) => { assert.doesNotMatch(t, secret, what); return t; };
  none(await ok('read_page', { tab }), 'text');
  const { body } = await read(tab);
  none(body, 'links');
  assert.match(body, /bob@example\.com, see https:\/\/h\.example\/@carol@example\.com <http/);
  const html = none(await ok('read_page', { tab, mode: 'html' }), 'html');
  assert.ok(html.includes(`<i>ssh</i><i>://</i><i>${HIDDEN}</i><i>${HIDDEN}</i><i>@</i>`), html);
  const list = none(await ok('read_page', { tab, mode: 'interactive' }), 'interactive');
  assert.ok(list.includes(`link "${HIDDEN}@db.example.com" → mailto:${HIDDEN}@db.example.com`), list);
  assert.ok(list.includes('link "bob@example.com" → mailto:bob@example.com') && list.includes('link "carol@example.com" → /carol'), list);
  for (const who of ['ivan', 'judy']) for (const t of [body, html, list]) assert.ok(t.includes(`${who}@example.com`), t); // (next to an address, not in it)
  none(await ok('find', { tab, selector: 'a, b, i', limit: 50 }), 'find');
  none(await ok('find', { tab, text: 'db.example.com' }), 'find by text');
  for (const selector of ['#a1', '#a2', '#a3', '#a4', '#b4', '#a5']) {
    for (const args of [{}, { links: true }, { mode: 'interactive' }, { mode: 'html' }]) none(await ok('read_page', { tab, selector, ...args }), `${selector} ${JSON.stringify(args)}`);
    none(await ok('hover', { tab, selector }), `hover ${selector}`);
  }
  assert.ok((await ok('read_page', { tab, selector: '#a1' })).includes(`\n${HIDDEN}@db.example.com\n`));
  assert.ok((await ok('read_page', { tab, selector: '#a6' })).includes('\nbob@example.com\n'));

  // What else may repeat it, or stand in the way of telling.
  await ok('navigate', { tab, url: page(`
    <p>postgres://u:<a id=c1 href="/x" title="https://foo9:private7@host/">foo9@db https://foo9:private7@host/</a></p>
    <p>postgres://u:<a id=c2 href="mailto:s3cret@db.example">s3cret<span hidden> </span>@db.example</a></p>
    <p>postgres://u:<span style="display:contents"><a id=c3 href="/x">s3cret@db.example</a></span></p>
    <p>postgres://u<span style="display:contents">:</span><a class="s3cret c4" id=s3cret href="/x">s3cret@db.example</a></p>
    <p>postgres://u:<a id=c5 href="/x"><b title="s3cret">s3cret</b>@db.example</a></p>
    <p>postgres://u:<span id=c6>s3cret@db <button>Go</button></span></p><p>postgres://u:<span id=s3cret2>s3cret2@db <button>Go</button></span></p>
    <p>https://n1.example<a id=c7 href="mailto:bob@example.org"><br>bob@example.org</a></p>
    <p>https://n2.example<a id=c8 href="mailto:amy@example.org"><span style="display:block">amy@example.org</span></a></p>
    <p>postgres://u:<a id=c9 href="/x">s3cret</a><span hidden> </span>@db.example</p>
    <p>postgres://u:<br hidden><a id=c10 href="mailto:s3cret@db.example">s3cret@db.example</a></p>
    <p><i>//u:s3cret@db.example</i></p>
    <p><a id=c12 href="/x">postgres://u:<i>s3cret</i>@db
      postgres://u:<b title="s3cret private7">private7</b>@db <img alt="private7 and s3cret"></a></p>
    <p>postgres://u:<a id=c13 href="/x"><span style="display:contents">s3cret</span></a>@db.example</p>
    <p><a id=c14 href="https://h.example/">see postgres://user:s3cret<!-- --></a>@host/db</p>
    <p><a id=c15 href="https://h.example/">see postgres://user:s3cret<!--end--></a>@host/db</p>
    <p>postgres://u:<!-- --><a id=c16 href="/x"><!----><b>s3cret</b><!-- --></a><!-- -->@db.example</p>
    <a id=c17 style="display:block" href="mailto:s3cret@db.example" title="s3cret">postgres://u:<i>s3cret</i>@db.example <img alt="s3cret"></a>
    <div style="display:flex"><a id=c18 href="mailto:s3cret@db.example">postgres://u:<i>s3cret</i>@db.example</a></div>
    <a id=c19 href="mailto:s3cret@db.example"><div>postgres://u:<i>s3cret</i>@db.example</div></a>
    <p><a id=c20 href="mailto:s3cret@db.example">postgres://u:s3cret@db.example</a></p>
    <p><span id=c11>https://a@host/ apple banana <a href="/data">data</a></span></p>`) });
  const secrets = /s3cret|foo9|private7/;
  for (const args of [{}, { links: true }, { mode: 'interactive' }, { mode: 'html' }]) {
    const t = await ok('read_page', { tab, ...args });
    assert.doesNotMatch(args.mode === 'html' ? t.replace(/ (?:id|class)="s3cret[^"]*"/g, '') : t, secrets, JSON.stringify(args));
    for (const who of ['bob', 'amy']) assert.ok(t.includes(`${who}@example.org`), `${who}: ${t}`);
  }
  for (const [selector, who] of [['#c7', 'bob'], ['#c8', 'amy']]) for (const mode of ['text', 'interactive', 'html']) assert.ok((await ok('read_page', { tab, selector, mode })).includes(`${who}@example.org`), `${selector} ${mode}`);
  // A short name in a login that is whole there is no reason to hide the same letters elsewhere.
  assert.equal((await read(tab, { selector: '#c11' })).body, `https://${HIDDEN}@host/ apple banana data <${base}/data>`);
  assert.ok((await ok('read_page', { tab, selector: '#c11', mode: 'html' })).includes(`https://${HIDDEN}@host/ apple banana <a href="/data">data</a>`));
  for (const selector of ['#c1', '#c2', '#c3', '.c4', '#c5', '#c5 b', '#c6', '#c9', '#c10', '#c12', '#c13', '#c14', '#c15', '#c16', '#c17', '#c18', '#c19', '#c20']) {
    for (const args of [{}, { links: true }, { mode: 'interactive' }, { mode: 'html' }]) assert.doesNotMatch((await ok('read_page', { tab, selector, ...args })).replace(/Selector: .*|HTML of .*/, ''), secrets, `${selector} ${JSON.stringify(args)}`);
  }
  assert.doesNotMatch(await ok('find', { tab, selector: 'a, :not(#c12) > b, span', limit: 50 }), secrets);
  const which = await call('click', { tab, text: 'Go' });
  assert.equal(which.code, 'ambiguous');
  assert.ok(which.message.includes(HIDDEN), which.message);
  assert.doesNotMatch(which.message, secrets);
  await close(tab);
});

test('navigate and open_tab refuse an address that is only a path', async () => {
  const tab = await open(page('<p>here</p>'));
  for (const name of ['navigate', 'open_tab']) {
    assert.deepEqual(await call(name, { ...(name === 'navigate' && { tab }), url: '/wiki/London' }),
      { ok: false, code: 'bad_args', message: '"/wiki/London" is only a path: put the site before it, as in https://example.com/wiki/London.' });
  }
  await close(tab);
});

test('many logins in one element, or divided by tags, take no long time', async () => {
  const rows = 20000;
  const tab = await open(page('<pre><code id=whole></code></pre><pre><code id=divided class="x"></code></pre><a id=link href="/x"></a>'));
  await ok('evaluate', { tab, expression: `
    whole.textContent = Array.from({ length: ${rows} }, (_, i) => 'postgres://u' + i + ':pw' + i + '@host/db').join('\\n');
    divided.innerHTML = Array.from({ length: ${rows} }, (_, i) => '<i class="s">postgres://</i><i class="t">u' + i + ':</i><i class="u">pw' + i + '@host/db</i>').join('\\n');
    link.innerHTML = Array.from({ length: 3000 }, (_, i) => '<i title="z' + i + '">//u' + i + ':</i><i>pw' + i + '@h/</i>').join(' ');
    0` });
  // One that is in very many pieces.
  await ok('evaluate', { tab, expression: `
    document.body.insertAdjacentHTML('beforeend', '<pre id=pieces>postgres://u:' + Array.from({ length: 10000 }, (_, i) => '<i class="k' + i + '">pw' + i + '</i>').join('') + '@host/db</pre><a id=both href="/x">postgres://u:' + Array.from({ length: 10000 }, (_, i) => '<i title="pw' + i + '">pw' + i + '</i>').join('') + '@host/db</a>');
    // Many in one link, each repeated by what is in it.
    document.body.insertAdjacentHTML('beforeend', '<a id=rows href="/x">' + Array.from({ length: 20000 }, (_, i) => 'postgres://u:<i title="pw' + i + '">pw' + i + '</i>@host/').join(' ') + '</a>');
    0` });
  for (const selector of ['#whole', '#divided', '#link', '#pieces', '#both', '#rows']) {
    const t0 = Date.now();
    const t = await ok('read_page', { tab, mode: 'html', selector, max_chars: 100000 });
    assert.ok(Date.now() - t0 < 12000, `${selector}: ${Date.now() - t0} ms`);
    assert.doesNotMatch(t, /pw\d/);
  }
  await close(tab);
});
