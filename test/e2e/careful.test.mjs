// End-to-end tests for careful mode (SPEC §5.2, 小心模式): every tool and every kind of answer on a page
// that is full of a made-up secret, the sketch, and which tabs are careful.
// What counts is what comes out: no part of the secret, in no answer, and the same answers whatever it is.
// Run: node --test test/e2e/careful.test.mjs

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from './lib/chrome.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const EXT = join(HERE, '..', '..', 'extension');
const EXT_ID = 'nfebjhhcnoilmfjacolkofphfekkjioh';
const js = JSON.stringify;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 8000) {
  for (const end = Date.now() + ms; ;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

// Two made-up secrets as long as each other, different at every place. Four characters of one in a row are
// in nothing that cctether or these pages say. The first begins with a word, the second has one in it.
const SECRETS = ['tree_K7x2QvN9pLw4ZrT8', 'j8Wq3HcYtokenF6dRkB5M'];
const partsOf = (s) => Array.from({ length: s.length - 3 }, (_, i) => s.slice(i, i + 4).toLowerCase()).filter((p) => !'tokentree'.includes(p));
const PARTS = SECRETS.flatMap(partsOf);
const FIRST = 'Careful mode: text from the page is filtered. Secrets may still be visible.\n';
const SKETCH_FIRST = "Careful mode: this is a sketch drawn from the page's text and boxes, not a screenshot. Secrets may still be readable.\n";

let browser;
let sw;
let server;
let base;
let other; // another host

/** The secret in all places a page has. */
const FULL = (s) => `<!doctype html><title>Token ${s}</title><meta name=viewport content="width=device-width">
<style>*{font:14px/20px monospace} body{margin:20px} td{padding:4px 12px} .wrap{width:90px;word-break:break-all} .dots{-webkit-text-security:disc} .sr{position:absolute;width:1px;height:1px;overflow:hidden}</style>
<h1 id="${s}" class="${s}">API tokens</h1><p title="${s}">Copy your token now: <b>${s}</b> and store it</p>
<p class=wrap id=wrap>${s}${s}</p><p><span>${s.slice(0, 4)}</span><span>${s.slice(4)}</span></p><p class=dots>${s}</p><span class=sr>${s}</span>
<table><tr><th>Name</th><th>Value</th><th>Edit</th></tr>${['DB_KEY_1', 'DB_KEY_2', 'CF_ACCESS_CLIENT_SECRET', `site-${s}`].map((n, i) => `<tr><td>${n}</td><td>${s}${i}</td><td><button onclick="document.getElementById('hit').textContent='Hit row '+${i}">Edit</button></td></tr>`).join('')}</table>
<label>Password <input type=password id=pw value="${s}"></label> <label>Secret <input id=sec value="${s}"></label> <input id=q placeholder="Search tokens"> <input id=q2 placeholder="${s}">
<textarea id=area>${s}</textarea> <select id=sel><option>First</option><option>${s}</option><option>Third</option><option value="${s}x">Same</option><option value="${s}y">Same</option></select>
<div id=ed contenteditable aria-label="Notes ${s}">${s}</div>
<a id=next href="/words?key=${s}">Next page</a> <a id=blank href="/words?blank=${s}" target=_blank>New tab</a> <a href="https://user:${s}@host.example/x">Address</a>
<button id=icon aria-label="${s}">x</button><button id=alert onclick="alert('${s} saved')">Show alert</button><button id=ask onclick="prompt('Enter ${s}','${s}')">Ask</button>
<button id=pop onclick="window.open('/words?pop=${s}')">Pop up</button><button id=twin1>Twin ${s}</button><button id=twin2>Twin ${s}b</button><button id=off disabled>Off ${s}</button>
<button id=go onclick="history.pushState(0,'','/moved?${s}');document.title='Moved ${s}'">Move</button>
<db-${s.toLowerCase()} id=dd aria-haspopup=listbox tabindex=0>Choose</db-${s.toLowerCase()}> <div id=dd2 role="${s}" aria-haspopup=listbox>Choose</div>
<div id=hit></div><div id=low style="height:60px;overflow:auto"><div style="height:900px">Inner ${s}</div></div>
<iframe title="Frame ${s}" srcdoc="<style>*{font:14px/20px monospace}</style><p>Inside ${s} the frame</p><button>Frame button</button><input aria-label='${s}' value='${s}'>"></iframe>
<iframe title="Far" src="${'OTHER'}/words?${s}"></iframe>
<div style="height:1500px"></div><p id=last>The end ${s}</p><input type=date id=day>
<script>console.log('${s}'); console.error('${s}'); document.addEventListener('mouseover', (e) => { if (e.target.id === 'icon') e.target.title = '${s}'; });</script>`;

/** Only words that are known: there both modes have to say the same. */
const WORDS = `<!doctype html><title>Settings and tokens</title><style>body{font:14px/20px sans-serif;margin:20px}</style>
<h1>Settings</h1><p>Store your token in a safe place. Then close this page.</p>
<table><tr><th>Name</th><th>Action</th></tr><tr><td>PUBLIC_URL</td><td><button>Edit</button></td></tr><tr><td>DATABASE_URL</td><td><button>Edit</button></td></tr></table>
<label>Name <input id=name value="Current name"></label><input type=checkbox aria-label="Remember this" checked><textarea placeholder="Write a message"></textarea>
<select id=sel><option>First</option><option>Second</option></select><a href="#there">Read more</a>
<button id=save onclick="document.getElementById('done').textContent='Changes saved'">Save changes</button> <button disabled>Not available</button><p id=done></p>
<button id=alert onclick="alert('Do you want to continue?')">Show alert</button><iframe title="Help" srcdoc="<p>Help is here</p><button>Contact us</button>"></iframe><div style="height:1500px"></div>`;

before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/slow') { setTimeout(() => { res.setHeader('content-type', 'text/html'); res.end('<title>Slow page</title>Slow page'); }, 1500); return; }
    if (url.pathname === '/none') { res.statusCode = 404; res.setHeader('content-type', 'text/html'); res.end(`<title>None ${url.search}</title>Not found ${url.search}`); return; }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    const s = SECRETS[Number(url.pathname.at(-1)) || 0];
    res.end(url.pathname.startsWith('/full') ? FULL(s).replace('OTHER', other) : WORDS);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  other = `http://localhost:${server.address().port}`;
  browser = await launchChrome({ extensions: [EXT] });
  sw = await browser.extensionWorker(EXT_ID);
});
after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  server?.close();
});

/** { ok, code, text, images, tab } */
async function call(tool, args = {}, { session = 's1', worker = sw } = {}) {
  return worker.evaluate(`self.cctether.runTool(${js(tool)}, ${js(args)}, { sessionId: ${js(session)} }).then(
    (r) => ({ ok: true, text: r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\\n'), images: r.content.filter((c) => c.type === 'image').map((c) => c.data), keys: r.content.map((c) => Object.keys(c).join()), tab: r.tab }),
    (e) => ({ ok: false, code: e.code, text: e.message, images: [] }))`);
}
async function ok(tool, args, how) {
  const r = await call(tool, args, how);
  assert.ok(r.ok, `${tool} ${js(args)} failed: ${r.code}: ${r.text}`);
  return r.text;
}
async function fails(tool, args, code, how) {
  const r = await call(tool, args, how);
  assert.ok(!r.ok, `${tool} ${js(args)} should fail, but: ${r.text}`);
  assert.equal(r.code, code, r.text);
  return r.text;
}
async function open(path, careful = true, how) {
  const r = await call('open_tab', { url: `${base}${path}`, ...(careful && { careful: true }) }, how);
  assert.ok(r.ok, r.text);
  await sleep(100); // (its frames)
  return r.tab.id;
}
const inWorker = (code) => sw.evaluate(`(async () => { ${code} })()`);
/** Is the tab careful, as list_tabs tells it? (Only a shared one is in it.) */
const flagged = async (tab) => (await ok('list_tabs')).split('\n').find((l) => l.includes(`tab ${tab}:`))?.includes('careful mode');
const share = (tab) => inWorker(`const [g] = await chrome.tabGroups.query({ title: 'cctether' }); await chrome.tabs.group({ tabIds: [${tab}], groupId: g.id });`);
/** In the page itself, not by a tool. */
const inPage = (tab, expression) => inWorker(`const [r] = [await chrome.debugger.sendCommand({ tabId: ${tab} }, 'Runtime.evaluate', { expression: ${js(expression)}, userGesture: true, returnByValue: true, awaitPromise: true })]; return r.result.value;`);

/** Fails if a part of a secret is in what an answer says, or something that belongs inside cctether. */
function clean(text, what) {
  const low = text.toLowerCase();
  for (const p of PARTS) assert.ok(!low.includes(p), `${what}: ${js(p)} is in\n${text}`);
  assert.doesNotMatch(text.replace('Result: undefined', ''), /\uE000|\[object |undefined|NaN/, what);
}
/** What differs from one tab, server or run to the next. */
const same = (text) => text.replace(/\b(tab|Tab|tabs|id) \d{4,}/g, '$1 N').replace(/[\d.]+ (m?s)\b/g, 'N $1').replace(/(real viewport, |\(was )\d+×\d+/g, '$1N');
/** Two tabs that are compared get the same viewport: Chrome's bar about debugging takes a pixel more or less. */
const sameSize = (tab, how) => ok('resize_viewport', { tab, width: 780, height: 420 }, how);

// (First, because what a careful tab of another test has just opened would count as well.)
test('tabs that a careful tab opens, and copies of it, are careful from the beginning; others are not', async () => {
  const tab = await open('/full0?family');
  const plain = await open('/words?plain', false);
  const created = (code) => inWorker(`const made = []; const on = (t) => made.push(t.id); chrome.tabs.onCreated.addListener(on); await (async () => { ${code} })(); await new Promise((r) => setTimeout(r, 700)); chrome.tabs.onCreated.removeListener(on); return made;`);
  const runs = (id, expression) => `await chrome.debugger.sendCommand({ tabId: ${id} }, 'Runtime.evaluate', { expression: ${js(expression)}, userGesture: true });`;
  // From the plain one first: once a careful one opens something, what comes in the next seconds counts as its own.
  await ok('find', { tab: plain, text: 'Settings' });
  const [free] = await created(runs(plain, `window.open('/words?free')`));
  await share(free);
  assert.equal(await flagged(free), false);
  const [copyOfFree] = await created(`await chrome.tabs.duplicate(${plain});`);
  await share(copyOfFree);
  assert.equal(await flagged(copyOfFree), false);
  await ok('find', { tab, text: 'Edit' });
  const [copy] = await created(`await chrome.tabs.duplicate(${tab});`);
  await share(copy);
  assert.equal(await flagged(copy), true, 'a copy');
  for (const [name, code] of [['window.open', `window.open('/full0?a')`], ['without an opener', `window.open('/full0?b', '_blank', 'noopener')`], ['a link', `document.querySelector('#blank').click()`], ['blank first', `const w = window.open('about:blank'); w.document.write('x')`]]) {
    const [child] = await created(runs(tab, code));
    assert.ok(child, name);
    await share(child);
    assert.equal(await flagged(child), true, name);
  }
  // A new tab of the user's own, and one by open_tab, also right after.
  const [own] = await created(`${runs(tab, `window.open('/full0?c')`)} await chrome.tabs.create({ url: 'chrome://newtab/', active: false });`).then((l) => l.slice(1));
  const url = await inWorker(`return (await chrome.tabs.get(${own})).url`);
  assert.match(url, /^chrome:/);
  assert.equal((await fails('console_messages', { tab: own }, 'not_shared')).startsWith('Careful'), false);
  const opened = await open('/words?mine', false);
  assert.equal(await flagged(opened), false, 'open_tab');
  // Closed, and opened again by the user (Chrome gives such a tab its old address at once).
  const address = await inWorker(`return (await chrome.tabs.get(${tab})).url`);
  await ok('close_tab', { tab });
  const [back] = await created(`await chrome.tabs.create({ url: ${js(address)}, active: false });`);
  await share(back);
  assert.equal(await flagged(back), true, 'opened again');
});

// ---- every tool on a page full of it ---------------------------------------------------------------

/** [tool, arguments, error code or null]: in this order, on one tab. */
const CALLS = [
  ['read_page', {}], ['read_page', { mode: 'interactive' }], ['read_page', { selector: '#wrap' }], ['read_page', { selector: '#none' }, 'no_element'], ['read_page', { offset: 40, max_chars: 500 }],
  ['read_page', { mode: 'interactive', selector: 'table' }],
  ['find', { text: 'Edit' }], ['find', { selector: 'button, input, a, div, select, textarea' }], ['find', { text: 'nothing like this' }], ['find', { selector: 'h1' }],
  ['click', { text: 'Edit' }, 'ambiguous'], ['click', { text: 'Edit', row: 'CF_ACCESS_CLIENT_SECRET' }], ['click', { text: 'Edit', row: 'No such row' }, 'no_element'], ['click', { text: 'Twin' }, 'no_element'],
  ['click', { selector: '#icon' }], ['click', { selector: '#off' }], ['click', { selector: 'td button' }], ['click', { selector: '#none' }, 'no_element'], ['click', { selector: '<bad' }, 'bad_args'],
  ['click', { ref: 1 }], ['click', { ref: 99999 }, 'stale_ref'], ['click', { selector: '#wrap', button: 'right' }], ['click', { selector: '#wrap', click_count: 2 }],
  ['hover', { selector: '#icon' }], ['hover', { text: 'Next page' }], ['hover', { selector: '#twin1' }],
  ['type', { selector: '#q', text: 'hello', clear: true }], ['type', { selector: '#sec', text: 'new' }], ['type', { selector: '#area', text: 'one\ntwo', clear: true }], ['type', { selector: '#ed', text: 'word' }],
  ['type', { selector: '#pw', text: 'pass' }], ['type', { selector: 'h1', text: 'word' }, 'no_element'], ['type', { selector: '#sel', text: 'word' }, 'no_element'],
  ['press_key', { key: 'Tab' }], ['press_key', { key: 'ArrowDown', repeat: 2 }], ['press_key', { key: 'NoKey' }, 'bad_args'],
  ['select_option', { selector: '#sel', value: 'Third' }], ['select_option', { selector: '#sel', value: 'None' }, 'not_found'], ['select_option', { selector: '#sel', value: 'Same' }], ['select_option', { selector: 'h1', value: 'First' }, 'bad_args'],
  ['select_option', { selector: '#dd', value: ['First', 'Third'] }, 'bad_args'], ['select_option', { selector: '#dd2', value: ['First', 'Third'] }, 'bad_args'], ['select_option', { selector: '#dd', value: 'First' }, null, 'any'],
  ['scroll', { direction: 'down', amount: 300 }], ['scroll', { selector: '#low', direction: 'down' }], ['scroll', { text: 'The end' }, 'no_element'], ['scroll', { selector: '#last' }], ['scroll', { direction: 'up', amount: 5000 }],
  ['wait_for', { text: 'API tokens' }], ['wait_for', { text: 'not there', timeout_ms: 200 }, 'timeout'], ['wait_for', { selector: '#icon' }], ['wait_for', { gone: true, text: 'API tokens', timeout_ms: 200 }, null, 'any'],
  ['evaluate', { expression: 'document.title' }], ['evaluate', { expression: 'document.body.innerText' }], ['evaluate', { expression: '({ a: document.title })' }], ['evaluate', { expression: '[1]' }],
  ['evaluate', { expression: '7' }], ['evaluate', { expression: 'true' }], ['evaluate', { expression: 'undefined' }], ['evaluate', { expression: 'document.body' }], ['evaluate', { expression: 'null' }],
  ['evaluate', { expression: 'throw new Error(document.title)' }, 'js_error'], ['evaluate', { expression: 'throw document.title' }, 'js_error'], ['evaluate', { expression: 'null.x' }, 'js_error'], ['evaluate', { expression: 'let let' }, 'js_error'],
  ['evaluate', { expression: 'throw { a: document.title }' }, 'js_error'], ['evaluate', { expression: '(async () => { throw [document.title]; })()' }, 'js_error'], ['evaluate', { expression: 'throw document.querySelector("h1")' }, 'js_error'],
  ['evaluate', { expression: 'new Promise(() => {})', timeout_ms: 150 }, 'timeout'],
  ['type', { selector: '#day', text: '2031-05-17' }], ['type', { selector: '#day', text: 'tomorrow' }, 'bad_args'], ['read_page', { selector: '#wrap' }], ['find', { selector: 'a[href*="host.example"]' }],
  ['click', { selector: '#alert' }], ['read_page', {}, 'dialog_open'], ['click', { selector: '#q' }, 'dialog_open'], ['list_tabs', {}], ['handle_dialog', { accept: true }],
  ['click', { selector: '#ask' }], ['handle_dialog', { accept: true, text: 'word' }], ['handle_dialog', { accept: true }, 'bad_args', 'any'],
  ['resize_viewport', { reset: true }], ['resize_viewport', { width: 900, height: 700 }], ['set_color_scheme', { scheme: 'dark' }], ['set_color_scheme', { scheme: 'system' }], ['mute_tab', {}], ['mute_tab', { muted: false }],
  ['careful_mode', {}], ['careful_mode', { show: ['DB_KEY_1'] }], ['find', { text: 'Edit' }], ['click', { text: 'Edit', row: 'DB_KEY_1' }],
  ['drag', { from: { selector: '#q' }, to: { selector: '#sec' } }, 'careful'], ['upload_file', { selector: '#q', origin: 'http://127.0.0.1', files: [{ name: 'a.txt', type: 'text/plain', data: '' }] }, 'careful'],
  ['console_messages', {}, 'careful'], ['network_requests', {}, 'careful'], ['network_requests', { clear: true }, 'careful'], ['read_page', { mode: 'html' }, 'careful'], ['read_page', { links: true }, 'careful'], ['read_page', { from_text: 'Copy your token now' }], ['read_page', { from_text: 'tree' }, 'not_found'], ['read_page', { from_text: 'hidden' }, 'not_found'], ['read_page', { from_text: 'Edit', mode: 'interactive' }], ['read_page', { from_text: 'tree', selector: '#wrap' }, 'not_found'],
  ['screenshot', { full_page: true }, 'careful'], ['screenshot', { selector: 'h1' }, 'careful'], ['click', { x: 50, y: 50 }, 'careful'], ['hover', { x: 50, y: 50 }, 'careful'], ['scroll', { x: 50, y: 50, direction: 'down' }, 'careful'],
  ['evaluate', { expression: 'document.title', world: 'isolated' }, 'careful'], ['type', { selector: '#q', text: 'my ‹hidden› key' }, 'bad_args'],
  ['click', { selector: '#go' }], ['list_tabs', {}],
  ['click', { selector: '#blank' }], ['click', { selector: '#pop' }], ['click', { selector: '#next', modifiers: ['Control'] }],
  ['screenshot', {}],
  ['click', { selector: '#next' }], ['navigate', { action: 'back' }], ['navigate', { action: 'reload' }], ['navigate', { url: 'PAGE' }], ['navigate', { url: 'NONE' }], ['navigate', { url: 'http://127.0.0.1:1/IT' }, 'not_found'],
  ['navigate', { url: 'PAGE', wait_for: { text: 'not there' }, timeout_ms: 1500 }, null, 'any'], ['close_tab', {}], ['read_page', {}, null, 'any'],
];

test('no tool gives away a part of a secret, and what they say does not depend on it', async () => {
  const wrong = []; // (all of them, not only the first)
  const check = (fn) => { try { fn(); } catch (e) { wrong.push(e.message); } };
  const said = await Promise.all([0, 1].map(async (n) => {
    const s = SECRETS[n];
    const fill = (v) => (typeof v !== 'string' ? v : v.replace('PAGE', `${base}/full${n}?again=${s}`).replace('NONE', `${base}/none?${s}`).replace('/IT', `/${s}`));
    const tab = await open(`/full${n}?key=${s}`);
    await sameSize(tab);
    const out = [];
    for (const [tool, args, code = null, any] of CALLS) {
      const r = await call(tool, { ...(tool !== 'list_tabs' && { tab }), ...Object.fromEntries(Object.entries(args).map(([k, v]) => [k, fill(v)])) }, { session: `s${n}` });
      const what = `${tool} ${js(args)}`;
      if (process.env.SAY && !n) console.log(`\n### ${what}\n${r.code ? `(${r.code}) ` : ''}${r.text}`);
      check(() => clean(r.text + js(r.keys ?? ''), what));
      if (!any) check(() => assert.ok((r.ok ? null : r.code) === code, `${what}: ${r.code}, not ${code}: ${r.text}`));
      if (tool !== 'list_tabs' && r.code !== 'careful' && r.code !== 'bad_args' && any !== 'any') check(() => assert.ok(r.text.startsWith(tool === 'screenshot' ? SKETCH_FIRST : FIRST), `${what} begins with ${r.text}`));
      check(() => assert.equal(r.images.length, r.ok && tool === 'screenshot' ? 1 : 0, what));
      out.push({ what, text: tool === 'list_tabs' ? '' : same(r.text), image: r.images[0] });
    }
    return out;
  }));
  for (const [i, a] of said[0].entries()) {
    const b = said[1][i];
    check(() => assert.ok(a.text === b.text, `${a.what} depends on the secret:\n${a.text}\n---\n${b.text}`));
    if (process.env.PICS && a.image) for (const [n, x] of [a, b].entries()) (await import('node:fs')).writeFileSync(`${process.env.PICS}/${n}.png`, Buffer.from(x.image, 'base64'));
    check(() => assert.ok(a.image === b.image, `${a.what}: the two pictures differ`));
  }
  assert.equal(wrong.length, 0, `${wrong.length} wrong:\n${wrong.join('\n\n')}`);
});

test('where there are only known words, careful mode says what is said otherwise', async () => {
  const calls = [
    ['read_page', {}], ['read_page', { mode: 'interactive' }], ['read_page', { from_text: 'SAVE CHANGES' }], ['read_page', { from_text: 'edit', mode: 'interactive' }], ['read_page', { from_text: 'help', mode: 'interactive' }], ['find', { text: 'Edit' }], ['find', { selector: 'button, #name, select, textarea, iframe' }],
    ['click', { text: 'Edit' }], ['click', { text: 'Edit', row: 'PUBLIC_URL' }], ['click', { selector: '#save' }], ['click', { selector: 'button[disabled]' }], ['click', { ref: 99999 }], ['click', { text: 'Not here' }],
    ['click', { selector: '#save', click_count: 2 }], ['click', { selector: '#save', modifiers: ['Shift'] }], ['hover', { text: 'Read more' }],
    ['type', { selector: '#name', text: '' }], ['type', { selector: 'h1', text: 'word' }], ['type', { selector: '#sel', text: 'word' }],
    ['press_key', { key: 'Tab' }], ['press_key', { key: 'Tab', repeat: 3 }], ['press_key', { key: 'Nothing' }], ['select_option', { selector: '#sel', value: 'Second' }], ['select_option', { selector: '#sel', value: 'Other' }],
    ['select_option', { selector: 'h1', value: 'Other' }], ['scroll', { direction: 'down' }], ['scroll', { direction: 'up' }], ['scroll', { direction: 'up' }], ['scroll', { direction: 'left' }], ['scroll', { text: 'Contact us' }], ['scroll', { selector: '#save' }],
    ['wait_for', { text: 'Settings' }], ['wait_for', { text: 'Not here', timeout_ms: 100 }], ['wait_for', { text: 'Not here', gone: true }], ['evaluate', { expression: 'document.title' }], ['evaluate', { expression: 'true' }],
    ['evaluate', { expression: 'throw "not possible"' }], ['evaluate', { expression: 'new Promise(() => {})', timeout_ms: 100 }],
    ['click', { selector: '#alert' }], ['read_page', {}], ['handle_dialog', { accept: false }], ['handle_dialog', { accept: false }],
    ['set_color_scheme', { scheme: 'dark' }], ['set_color_scheme', { scheme: 'system' }], ['resize_viewport', { reset: true }], ['resize_viewport', { width: 800, height: 600 }], ['mute_tab', {}], ['mute_tab', { muted: false }],
    ['click', { text: 'Read more' }], ['navigate', { action: 'back' }], ['navigate', { action: 'reload' }], ['navigate', { url: `${other}/words` }], ['close_tab', {}],
  ];
  const [plain, careful] = await Promise.all([false, true].map(async (on) => {
    const tab = await open('/words', on, { session: `w${on}` });
    await sameSize(tab, { session: `w${on}` });
    const out = [];
    for (const [tool, args] of calls) out.push(await call(tool, { tab, ...args }, { session: `w${on}` }));
    return out;
  }));
  // (Of addresses only the host is given in careful mode, and none of a link or a frame. Ids are left out.)
  const norm = (t) => same(t).replace(/(https?:\/\/[\w.:]+)\/[^\s":]*/g, '$1').replace(/ → (inline content \(srcdoc\)|\/words\S*)/g, '').replace(/\b(button|h1|input|select|textarea|iframe)#\w+/g, '$1').replace(/ → srcdoc| srcdoc/g, '').replace(/^Showing characters .*/gm, 'Showing characters');
  const wrong = [];
  for (const [i, a] of plain.entries()) {
    const b = careful[i];
    let got = norm(b.text.replace(FIRST, ''));
    let want = norm(a.text);
    if (calls[i][0] === 'evaluate') continue; // (its results have a form of their own)
    if (calls[i][0] === 'type') want = want.replace(/Typed \d+ characters?/, 'Typed the text');
    if (a.code !== b.code || got !== want) wrong.push(`${js(calls[i])} ${a.code} ${b.code}\n${want.split('\n').filter((l) => !got.split('\n').includes(l)).join('\n')}\n---\n${got.split('\n').filter((l) => !want.split('\n').includes(l)).join('\n')}`);
  }
  assert.equal(wrong.length, 0, `${wrong.length} differ:\n${wrong.join('\n\n')}`);
});

// ---- the sketch --------------------------------------------------------------------------------------

/** Width, height and the pixels of a PNG, one byte each (0 dark, 255 white). */
function pixels(b64) {
  const buf = Buffer.from(b64, 'base64');
  const parts = [];
  let [w, h, c] = [0, 0, 0];
  for (let p = 8; p < buf.length;) {
    const n = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    if (type === 'IHDR') { [w, h] = [buf.readUInt32BE(p + 8), buf.readUInt32BE(p + 12)]; c = buf[p + 17] === 6 ? 4 : 3; }
    if (type === 'IDAT') parts.push(buf.subarray(p + 8, p + 8 + n));
    p += 12 + n;
  }
  const raw = zlib.inflateSync(Buffer.concat(parts));
  const line = w * c;
  const px = Buffer.alloc(line * h);
  for (let y = 0, i = 0; y < h; y++) {
    const f = raw[i++];
    for (let x = 0; x < line; x++) {
      const [left, up, corner] = [x >= c ? px[y * line + x - c] : 0, y ? px[(y - 1) * line + x] : 0, y && x >= c ? px[(y - 1) * line + x - c] : 0];
      const q = left + up - corner;
      const [dl, du, dc] = [Math.abs(q - left), Math.abs(q - up), Math.abs(q - corner)];
      px[y * line + x] = raw[i++] + [0, left, up, (left + up) >> 1, dl <= du && dl <= dc ? left : du <= dc ? up : corner][f];
    }
  }
  /** The darkest of a place in CSS px. */
  const darkest = ([x, y, width, height]) => {
    let min = 255;
    for (let j = Math.round(y); j < y + height && j < h; j++) for (let i = Math.round(x); i < x + width && i < w; i++) min = Math.min(min, px[j * line + i * c]);
    return min;
  };
  return { w, h, darkest };
}

test('the sketch: words where the page has them, bars for the rest, and nothing that the page draws', async () => {
  const s = SECRETS[0];
  const tab = await open('/words');
  await inPage(tab, `document.body.innerHTML = ${js(`<style>body{margin:0;font:16px/20px Arial} div,button,input,img,canvas{position:absolute;margin:0;height:20px;width:200px;white-space:nowrap}</style>
    <div id=word style="top:0">Copy your token</div><div id=key style="top:40px">${s}</div><div id=cut style="top:80px;width:60px;overflow:hidden">correct${s}</div>
    <div id=split style="top:120px"><b>pass</b><i>${s.slice(5)}</i></div><div id=under style="top:160px">Settings</div><div style="top:160px;background:#fff"></div>
    <div id=clear style="top:200px;opacity:0">Settings</div><div id=dots style="top:240px;-webkit-text-security:disc">Settings</div>
    <canvas id=canvas width=200 height=20 style="top:280px"></canvas><div id=bg style="top:320px;background:#000"></div>
    <input id=field style="top:40px;left:300px" value="Settings"><input id=hint style="top:80px;left:300px" placeholder="Settings"><button id=two style="top:0;left:400px;width:80px">Save</button><button style="top:0;left:480px;width:80px">Close</button>
    <input type=button style="top:40px;left:560px" value="Tree\uFEFFHouse"><input type=button style="top:80px;left:560px;-webkit-text-security:disc" value="Settings">`)};
    const g = canvas.getContext('2d'); g.fillRect(0, 0, 200, 20); true`);
  const shot = await call('screenshot', { tab });
  assert.ok(shot.ok, shot.text);
  const p = pixels(shot.images[0]);
  if (process.env.PICS) (await import('node:fs')).writeFileSync(`${process.env.PICS}/sketch.png`, Buffer.from(shot.images[0], 'base64'));
  const at = (y, x = 2, w = 190) => p.darkest([x, y + 3, w, 14]);
  assert.ok(at(0) < 90, `the words: ${at(0)}`);
  for (const [name, y, x, w] of [['a key', 40], ['a key that begins with a word and is cut off', 80, 2, 50], ['a key that elements divide', 120], ['dots', 240]]) assert.ok(at(y, x, w) > 180 && at(y, x, w) < 230, `${name}: a bar, not ${at(y, x, w)}`);
  for (const [name, y] of [['covered', 160], ['invisible', 200], ['a dark background', 320]]) assert.equal(at(y), 255, name);
  assert.ok(at(280, 20, 40) > 200, 'a canvas');
  assert.ok(at(40, 308, 180) > 235, `what a field holds: ${at(40, 308, 180)}`);
  assert.ok(at(80, 308, 80) < 200, `what it asks for: ${at(80, 308, 80)}`);
  assert.ok(at(0, 410, 60) < 90 && at(0, 490, 60) < 90, 'buttons side by side');
  for (const [name, y] of [['a button with a sign of no width in its name', 40], ['a button that shows dots', 80]]) assert.ok(at(y, 640, 40) > 180 && at(y, 640, 40) < 230, `${name}: a bar, not ${at(y, 640, 40)}`);
  assert.equal(at(80, 64, 200), 255, 'nothing beyond where it is cut off');
  assert.equal(p.darkest([190, 5, 2, 8]), 255);
  // It is no screenshot: no number, and what it shows doesn't count as seen.
  assert.doesNotMatch(shot.text, /screenshot \d|screenshot: \d/i);
  await fails('click', { tab, x: 10, y: 10, screenshot: 1 }, 'careful');
});

test('a screenshot of a tab that is not careful stays one, and shows no sign of careful mode', async () => {
  const tab = await open('/words', false);
  const r = await call('screenshot', { tab });
  assert.match(r.text, /screenshot: \d+/);
  assert.equal(r.images.length, 1);
  for (const [tool, args] of [['read_page', {}], ['console_messages', {}], ['network_requests', {}], ['read_page', { mode: 'html' }]]) assert.doesNotMatch(await ok(tool, { tab, ...args }), /careful|hidden›/i);
});

// ---- which tabs are careful ----------------------------------------------------------------------------

test('it is on from the start with open_tab, comes with careful_mode, and stays for every session and site', async () => {
  const tab = await open('/words', false);
  assert.equal(await flagged(tab), false);
  const said = await ok('careful_mode', { tab });
  assert.match(said, new RegExp(`^${FIRST}Careful mode is on for tab ${tab} until the tab is closed; it can't be turned off\\.`));
  assert.equal(await flagged(tab), true);
  await fails('console_messages', { tab }, 'careful', { session: 'someone else' });
  await ok('navigate', { tab, url: `${other}/full0` });
  clean(await ok('read_page', { tab }), 'on another site');
  assert.match(await ok('careful_mode', { tab }), /Careful mode is still on/);
  await ok('close_tab', { tab });
  // Opened by open_tab at the same address it is a tab like any other.
  const again = await open('/words', false);
  assert.equal(await flagged(again), false);
});

test('careful_mode names the other tabs there', async () => {
  const plain = await open('/words?other', false);
  const tab = await open('/words?this', false);
  const said = await ok('careful_mode', { tab });
  assert.match(said, new RegExp(`Not in careful mode, on the same site: [^\\n]*tab ${plain}\\b`));
  assert.doesNotMatch(said, new RegExp(`same site:[^\\n]*tab ${tab}\\b`));
});

test('`show` is for one session, one site and whole words, and the last one counts', async () => {
  const tab = await open('/full0');
  const rows = async (session) => (await ok('read_page', { tab }, { session })).match(/DB_KEY_\d/g)?.join() ?? '';
  assert.equal(await rows('a'), '');
  await ok('careful_mode', { tab, show: ['DB_KEY_1'] }, { session: 'a' });
  assert.equal(await rows('a'), 'DB_KEY_1');
  assert.equal(await rows('b'), '');
  await ok('careful_mode', { tab, show: ['DB_KEY_2'] }, { session: 'a' });
  assert.equal(await rows('a'), 'DB_KEY_2');
  await ok('navigate', { tab, url: `${other}/full0` });
  assert.equal(await rows('a'), '', 'on another site');
  for (const show of [['two words'], ['https://x.example'], ['me@x.example'], Array(21).fill('a')]) await fails('careful_mode', { tab, show }, 'bad_args', { session: 'a' });
  await fails('careful_mode', { tab, show: ['DB_KEY_1'] }, 'bad_args', { session: null });
});

test('from_text finds what careful mode shows, and says the same of all it hides as of what is not there', async () => {
  const tab = await open('/full0');
  const from = (from_text, more) => call('read_page', { tab, from_text, ...more }, { session: 'f' });
  const body = (r) => r.text.split('\n\n').slice(1).join('\n\n');
  assert.match(body(await from('Copy your token now')), /^Copy your token now: ‹hidden› and store it/);
  // Hidden, not there at all, and the markers' own word: one answer.
  const answers = [];
  for (const wanted of [SECRETS[0], SECRETS[0].slice(5, 9), SECRETS[1], 'DB_KEY_1', 'Zq0Xw9Vu', 'hidden', 'token now: tree']) {
    const r = await from(wanted);
    assert.equal(r.code, 'not_found', `${wanted}: ${r.text}`);
    answers.push(r.text.replaceAll(/"[^"]*" is not in/g, 'It is not in'));
  }
  assert.deepEqual([...new Set(answers)].length, 1, answers.join('\n'));
  assert.match(answers[0], /what careful mode hands over of the text of the page \(all \d+ characters were searched/);
  await fails('read_page', { tab, from_text: '‹hidden›' }, 'bad_args', { session: 'f' });
  // A name passed as `show` is there to be found, for the session that did.
  await ok('careful_mode', { tab, show: ['DB_KEY_1'] }, { session: 'f' });
  assert.match(body(await from('DB_KEY_1')), /^DB_KEY_1\s+‹hidden›/);
  assert.equal((await from('DB_KEY_2')).code, 'not_found');
  await fails('read_page', { tab, from_text: 'DB_KEY_1' }, 'not_found', { session: 'g' });
  // cctether's own words about frames: not in the text, in the list only as the page has no such place.
  assert.equal((await from("cctether can't read inside it")).code, 'not_found');
  assert.match(body(await from("cctether can't see inside", { mode: 'interactive' })), /^\[\d+\] iframe "Far"/);
  // A page of the text is told where it is in the whole.
  const cut = await from('and store it', { max_chars: 500 });
  assert.match(body(cut), /^and store it/, cut.text);
  assert.match(cut.text, /Started at the place with "and store it"[^]*Showing characters \d+–\d+ of \d+/);
});

test('a question of a dialog that is hidden in part goes to the user', async () => {
  const tab = await open('/full0?question');
  const more = "A part of what the dialog says is hidden. If you can't tell what it asks, let the user answer it.";
  assert.ok((await ok('click', { tab, selector: '#ask' })).endsWith(more));
  assert.ok((await fails('read_page', { tab }, 'dialog_open')).endsWith(more));
  assert.ok(!(await ok('handle_dialog', { tab, accept: false })).includes(more));
  // Something else that is hidden is no part of the question.
  await inPage(tab, `document.body.insertAdjacentHTML('afterbegin', '<button id=plain aria-label="${SECRETS[0]}">x</button>'); document.querySelector('#plain').onclick = () => alert('Do you want to continue?'); 1`);
  const clear = await ok('click', { tab, selector: '#plain' });
  assert.ok(clear.includes('‹hidden›') && clear.includes('Do you want to continue?') && !clear.includes(more), clear);
  await ok('handle_dialog', { tab, accept: true });
  const plain = await open('/words?question');
  assert.ok(!(await ok('click', { tab: plain, selector: '#alert' })).includes(more));
  await ok('handle_dialog', { tab: plain, accept: true });
});

test('turned on in the middle of a call: what the call had got is kept back', async () => {
  const s = SECRETS[0];
  for (const [tool, args, code, what] of [
    ['evaluate', { expression: 'new Promise((r) => setTimeout(() => r(document.title), 900))' }, 'careful', /^Careful mode was turned on for this tab meanwhile, so the result is not handed over\. What was running may already have taken effect/],
    ['wait_for', { selector: '#later' }, null, null],
  ]) {
    const tab = await open('/full0?middle', false);
    await ok('find', { tab, text: 'Edit' });
    await inPage(tab, `setTimeout(() => { const p = document.createElement('p'); p.id = 'later'; p.textContent = 'Later ${s}'; document.body.prepend(p); }, 900); 1`);
    const running = call(tool, { tab, ...args });
    await sleep(300);
    await ok('careful_mode', { tab });
    const r = await running;
    clean(r.text, tool);
    if (code) { assert.equal(r.code, code, r.text); assert.match(r.text, what); }
  }
  // How long a text is, isn't told either.
  const field = await open('/words?typing', false);
  await ok('find', { tab: field, text: 'Edit' });
  await inPage(field, `document.querySelector('#name').addEventListener('input', () => { for (const t = Date.now(); Date.now() - t < 1200;); }); 1`);
  const typing = call('type', { tab: field, selector: '#name', text: 'word '.repeat(40) });
  await sleep(500);
  await ok('careful_mode', { tab: field });
  const typed = await typing;
  assert.ok(typed.ok, typed.text);
  assert.match(typed.text, /Typed the text into textbox/);
  assert.doesNotMatch(typed.text, /200/);
  // In line behind another call: it is refused, though it was asked for before.
  const tab = await open('/full0?line', false);
  await ok('find', { tab, text: 'Edit' });
  await inPage(tab, `document.querySelector('#next').href = '/slow'; 1`);
  const long = call('click', { tab, selector: '#next' }); // (it waits for the page to come)
  await sleep(300);
  const waiting = [['click', { x: 300, y: 5 }], ['hover', { x: 300, y: 5 }]].map(([tool, args]) => call(tool, { tab, ...args }));
  await sleep(200);
  await ok('careful_mode', { tab });
  clean((await long).text, 'the one before');
  for (const q of waiting) assert.equal((await q).code, 'careful', (await q).text);
});

test('what Chrome\'s storage does not take is not taken for safe', async () => {
  const tab = await open('/words?storage', false);
  await inWorker(`self.realSet = chrome.storage.local.set; chrome.storage.local.set = () => Promise.reject(new Error('full'));`);
  try {
    assert.match(await fails('careful_mode', { tab }, 'careful'), /storage doesn't take what cctether has to remember/);
    assert.match(await fails('read_page', { tab }, 'careful'), /the protection could be lost/);
    const before = (await ok('list_tabs')).split('\n').length;
    assert.match(await fails('open_tab', { url: `${base}/full0`, careful: true }, 'careful'), /did not load http:\/\/127\.0\.0\.1:\d+\. /);
    for (const tool of ['mute_tab', 'close_tab', 'navigate']) await fails(tool, { tab, ...(tool === 'navigate' && { action: 'reload' }) }, 'careful');
    assert.ok(!(await ok('list_tabs')).includes('/full0'), 'the address was not opened');
    assert.ok((await ok('list_tabs')).split('\n').length <= before + 1);
  } finally {
    await inWorker('chrome.storage.local.set = self.realSet;');
  }
  assert.match(await ok('read_page', { tab }), /Settings/); // (written down by now)
  assert.equal(await flagged(tab), true);
});

test('the popup\'s list of what was done has no titles of careful tabs', async () => {
  const tab = await open('/full0?popup');
  await ok('read_page', { tab });
  const status = await inWorker('return JSON.stringify(self.cctether.getStatus())');
  clean(status, 'the status');
});

test('a worker that starts anew, and a browser that does, still know which tabs are careful', async () => {
  const one = await launchChrome({ extensions: [EXT] });
  try {
    let w = await one.extensionWorker(EXT_ID);
    const run = (tool, args) => call(tool, args, { worker: w });
    const tab = (await run('open_tab', { url: `${base}/full0?restart`, careful: true })).tab.id;
    const plain = (await run('open_tab', { url: `${base}/words?restart` })).tab.id;
    await run('careful_mode', { tab, show: ['DB_KEY_1'] });
    const restart = async (code) => {
      if (code) await w.evaluate(code);
      await w.evaluate('self.beforeRestart = true');
      const { targetId } = await one.cdp.send('Target.createTarget', { url: 'about:blank' });
      const helper = await one.cdp.attach(targetId);
      await helper.send('ServiceWorker.enable');
      await helper.send('ServiceWorker.stopAllWorkers');
      await one.cdp.send('Target.createTarget', { url: 'about:blank', background: true });
      w = await until(async () => {
        const c = await one.extensionWorker(EXT_ID, 2000).catch(() => null);
        return c && (await c.evaluate('self.beforeRestart === undefined && !!self.cctether').catch(() => false)) && c;
      }, 'a new worker', 15000);
    };
    const flags = async () => { const { text } = await run('list_tabs', {}); return [tab, plain].map((id) => text.split('\n').find((l) => l.includes(`tab ${id}:`)).includes('careful mode')); };
    await restart();
    assert.deepEqual(await flags(), [true, false]);
    assert.match((await run('read_page', { tab })).text, /DB_KEY_1/, 'and what was to be shown');
    clean((await run('read_page', { tab })).text, 'after a restart');
    // An update of the extension leaves only the lasting copy, and the ids are the same.
    await restart('chrome.storage.session.clear()');
    assert.deepEqual(await flags(), [true, false]);
    clean((await run('read_page', { tab })).text, 'after an update');
    // After a restart of the browser the ids are others, and the lasting copy has the old ones: the tabs on those sites count.
    await restart(`chrome.storage.session.clear().then(() => chrome.storage.local.set({ carefulTabs: [[987654321, [${js(new URL(other).host)}]]] }))`);
    assert.deepEqual(await flags(), [false, false], 'other sites');
    const back = await w.evaluate(`chrome.tabs.create({ url: ${js(`${other}/full0?back`)}, active: false }).then((t) => t.id)`);
    await w.evaluate(`chrome.tabGroups.query({ title: 'cctether' }).then(([g]) => chrome.tabs.group({ tabIds: [${back}], groupId: g.id }))`);
    await sleep(500);
    clean((await run('read_page', { tab: back })).text, 'restored');
    assert.equal((await run('console_messages', { tab: back })).code, 'careful');
    const mine = (await run('open_tab', { url: `${other}/words` })).tab.id;
    assert.ok((await run('console_messages', { tab: mine })).ok, 'open_tab');
  } finally {
    await one.close();
  }
});

test('what Chrome cuts short in a thrown object is not told, and what Claude wrote itself is', async () => {
  const tab = await open('/full0');
  const texts = await Promise.all(Array.from({ length: 24 }, (_, i) => fails('evaluate', { tab, expression: `throw { data: 'a'.repeat(${i + 20}) + ' ${SECRETS[0]} ' + 'b '.repeat(60) }` }, 'js_error')));
  for (const t of texts) assert.equal(t, texts[0]);
  assert.match(texts[0], /\nUncaught object\n/);
  assert.match(await ok('type', { tab, selector: '#day', text: '2031-05-17' }), /\nSet .* to the given value\./);
  assert.match(await ok('read_page', { tab, selector: '#wrap' }), /\nSelector: #wrap\n/);
  assert.match(await ok('read_page', { tab, selector: '#sel', mode: 'interactive' }), / inside #sel\. /);
  assert.match(await fails('press_key', { tab, key: 'Hyperx+a' }, 'bad_args'), /Unknown modifier "Hyperx" in "Hyperx\+a"/);
});
