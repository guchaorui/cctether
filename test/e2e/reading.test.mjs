// End-to-end tests for what Claude is shown: page text, lists and names (read_page, find), the
// console and the network list. Each test writes its own small page. Same setup as tools.test.mjs:
// headless Chrome for Testing with the extension, driven through self.cctether.runTool.
//
// Run: node --test test/e2e/reading.test.mjs

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { launchChrome } from './lib/chrome.js';

const EXT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'extension');
const EXT_ID = 'nfebjhhcnoilmfjacolkofphfekkjioh';

let browser;
let sw;
let base;
let server;

// ---- pages and helpers ------------------------------------------------------------------------

const routes = new Map(); // path → html, or (req, res, url) => void
let pages = 0;
/** Serve this HTML; returns its address. */
function page(html, title = 'Test page') {
  const path = `/p${++pages}`;
  routes.set(path, `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body>${html}</body></html>`);
  return base + path;
}

async function call(name, args = {}) {
  return sw.evaluate(`self.cctether.runTool(${JSON.stringify(name)}, ${JSON.stringify(args)})
    .then((r) => ({ ok: true, r }), (e) => ({ ok: false, code: e.code, message: e.message }))`);
}

/** Call a tool that must succeed; returns its text. */
async function ok(name, args = {}) {
  const res = await call(name, args);
  assert.ok(res.ok, `${name} ${JSON.stringify(args)} failed: ${res.code}: ${res.message}`);
  return res.r.content.map((c) => c.text ?? '').join('\n');
}

/** Call a tool that must fail with this code; returns the message. */
async function fails(name, args, code) {
  const res = await call(name, args);
  assert.ok(!res.ok, `${name} ${JSON.stringify(args)} should have failed`);
  assert.equal(res.code, code, res.message);
  return res.message;
}

/** Open an address in the group; returns the tab id. */
async function open(url) {
  const res = await call('open_tab', { url });
  assert.ok(res.ok, `open_tab ${url} failed: ${res.message}`);
  return res.r.tab.id;
}
const close = (tab) => ok('close_tab', { tab });

/** Run a script in the page (awaited). */
const inPage = (tab, expression) => ok('evaluate', { tab, expression });

/** What the page itself says, without cctether's sentences around it. */
const content = (text) => /<untrusted-page-content>\n([\s\S]*)\n<\/untrusted-page-content>/.exec(text)?.[1] ?? '';

/** The number of the element that `re` finds in a list or a find result. */
const refOf = (text, re) => {
  const line = text.split('\n').find((l) => re.test(l));
  assert.ok(line, `${re} not in:\n${text}`);
  return Number(/\[(\d+)\]/.exec(line)[1]);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Ask until `ready` accepts the answer (events arrive a little after the page is done). */
async function until(name, args, ready) {
  let text;
  for (let i = 0; i < 50; i++) {
    text = await ok(name, args);
    if (ready(text)) return text;
    await sleep(100);
  }
  assert.fail(`${name} never gave what was waited for:\n${text}`);
}

before(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const r = routes.get(u.pathname);
    if (typeof r === 'function') { r(req, res, u); return; }
    res.statusCode = r == null ? 404 : 200;
    res.setHeader('content-type', r == null ? 'text/plain' : 'text/html; charset=utf-8');
    res.end(r ?? 'not found');
  });
  // WebSockets: refused, dropped, never answered, or opened.
  server.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
    if (req.url === '/ws/refused') socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
    else if (req.url.startsWith('/ws/dropped')) socket.destroy();
    else if (req.url === '/ws/open') {
      const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      setTimeout(() => socket.destroy(), 200); // without a close frame: an error, after it was open
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await launchChrome({ extensions: [EXT] });
  sw = await browser.extensionWorker(EXT_ID);
}, { timeout: 60000 });

after(async () => {
  await browser?.close();
  server?.closeAllConnections?.();
  await new Promise((r) => (server ? server.close(r) : r()));
}, { timeout: 30000 });

// ---- read_page and find -------------------------------------------------------------------------

test('read_page html: what is typed in a password field is only a length', async () => {
  // What React does: the typed value is written to the value attribute too.
  const tab = await open(page(`<form><label>Name <input id="user" value="ann"></label>
    <label>Password <input id="pw" type="password" autocomplete="current-password"></label>
    <input id="odd" type="PassWord" value="Zq7-old-value"><input id="long" type="password" value="${'Kx9'.repeat(150)}">
    <input id="empty" type="password" value=""><input id="shown" type="text" value="seen by everybody">
    <x-field id="component" type="password" value="Zq7-in-a-component"></x-field><input id="later" type="password"></form>
    <script>pw.addEventListener('input', () => pw.setAttribute('value', pw.value));</script>`));
  const list = await ok('read_page', { tab, mode: 'interactive' });
  await ok('type', { tab, ref: refOf(list, /type=password/), text: 'Tr0ub4dor&3' });
  for (const args of [{}, { selector: 'form' }, { selector: '#pw' }, { selector: '#long' }]) {
    const html = await ok('read_page', { tab, mode: 'html', ...args });
    for (const secret of ['Tr0u', 'ub4dor', '&3', 'Zq7', 'old-value', 'Kx9', 'in-a-component']) assert.ok(!html.includes(secret), `${JSON.stringify(args)}: ${secret} in\n${html}`);
    assert.match(html, /type="password"/);
  }
  const form = await ok('read_page', { tab, mode: 'html', selector: 'form' });
  assert.match(form, /id="pw"[^>]* value="\[hidden by cctether, 11 characters\]"/);
  assert.match(form, /id="odd"[^>]* value="\[hidden by cctether, 13 characters\]"/);
  assert.match(form, /id="long"[^>]* value="\[hidden by cctether, 450 characters\]"/);
  assert.match(form, /id="component"[^>]* value="\[hidden by cctether, 18 characters\]"/);
  assert.match(form, /id="user" value="ann"/);
  assert.match(form, /id="empty" type="password" value=""/);
  assert.match(form, /id="shown" type="text" value="seen by everybody"/);
  // Only in the copy that is shown: the page keeps its value.
  assert.match(await inPage(tab, 'pw.value === "Tr0ub4dor&3" && pw.getAttribute("value") === pw.value'), /true/);
  // One that had nothing in it when it was read, and that the page makes an ordinary field of now.
  await inPage(tab, '(later.type = "text", later.setAttribute("value", "Zq7-shown"), 1)');
  assert.match(await ok('read_page', { tab, mode: 'html', selector: '#later' }), /value="\[hidden by cctether, 9 characters\]"/);
  await close(tab);
});

test('read_page html: what a <template> holds is treated like the rest of the page', async () => {
  const row = `<input type="password" value="Zq7-secret"><script>const code = 'in a script';</script><style>.in-a-style { color: red }</style><a title="${'long '.repeat(200)}">Row</a>`;
  const tab = await open(page(`<main><template id="outer"><div>${row}</div><template id="inner">${row}</template></template><p>text</p></main>`));
  for (const args of [{}, { selector: '#outer' }]) {
    const html = await ok('read_page', { tab, mode: 'html', ...args });
    assert.equal(html.match(/value="\[hidden by cctether, 10 characters\]"/g)?.length, 2, html);
    for (const no of ['Zq7', 'in a script', 'in-a-style', 'long '.repeat(100)]) assert.ok(!html.includes(no), `${no} in\n${html}`);
    assert.equal(html.match(/>Row</g)?.length, 2, html);
  }
  assert.match(await inPage(tab, 'outer.content.querySelector("input").value'), /Zq7-secret/);
  await close(tab);
});

test('controls a disabled <fieldset> or option group turns off are called disabled, and refused', async () => {
  const tab = await open(page(`<fieldset disabled><legend>Terms <input id="legend" aria-label="In the legend"></legend>
      <input id="name" aria-label="Name"><textarea id="note" aria-label="Note"></textarea><button id="save">Save</button>
      <select id="size" aria-label="Size"><option>S</option><option>M</option></select>
      <input id="doc" type="file" aria-label="Document"><label><input id="agree" type="checkbox"> Agree</label>
    </fieldset>
    <input id="soft" aria-label="Soft" aria-disabled="true"><input id="free" aria-label="Free">
    <select id="city" aria-label="City"><option>Pick one</option>
      <optgroup label="Sold out" disabled><option value="ber">Berlin</option></optgroup>
      <optgroup label="Open"><option value="par">Paris</option></optgroup></select>`));
  const list = await ok('read_page', { tab, mode: 'interactive' });
  for (const re of [/textbox "Name" disabled/, /textbox "Note" disabled/, /button "Save" disabled/, /select "Size" = "S" disabled/,
    /file "Document" disabled/, /checkbox "Agree" disabled/, /textbox "Soft" disabled/]) assert.match(list, re);
  assert.match(list, /textbox "In the legend"$/m, 'the first legend of a disabled fieldset still works');
  assert.match(list, /textbox "Free"$/m);
  assert.match(list, /select "City" = "Pick one"$/m);
  const found = await ok('find', { tab, selector: 'input, button, select, option' });
  for (const re of [/input#name .*\bdisabled at/, /button#save disabled/, /select#size .*disabled/, /option .*disabled "Berlin"/]) assert.match(found, re);
  assert.doesNotMatch(found.split('\n').find((l) => l.includes('option value') || l.includes('"Paris"')), /disabled/);
  // aria-disabled is what the page says, not what the browser does: not in find's attributes.
  assert.doesNotMatch(found.split('\n').find((l) => l.includes('#soft')), /disabled/);

  assert.match(await fails('type', { tab, selector: '#name', text: 'x' }, 'no_element'), /textbox "Name" is disabled, so it can't be typed into/);
  assert.match(await fails('type', { tab, selector: '#note', text: 'x' }, 'no_element'), /textbox "Note" is disabled/);
  assert.match(await ok('type', { tab, selector: '#legend', text: 'ok' }), /In the legend/);
  assert.match(await fails('select_option', { tab, selector: '#size', value: 'M' }, 'bad_args'), /select "Size" is disabled/);
  const refused = await fails('select_option', { tab, selector: '#city', value: 'Berlin' }, 'not_found');
  assert.match(refused, /value="ber" label="Berlin" \(disabled\)\nvalue="par" label="Paris"\n/);
  await ok('select_option', { tab, selector: '#city', value: 'Paris' });
  assert.match(await inPage(tab, '[city.value, size.value, document.getElementById("name").value].join()'), /"par,S,"/);

  const files = [{ name: 'a.txt', type: 'text/plain', data: 'aGk=' }];
  assert.match(await fails('upload_file', { tab, origin: base, selector: '#doc', files }, 'bad_args'), /file "Document" is disabled/);
  assert.match(await fails('upload_file', { tab, origin: base, selector: '#save', files }, 'no_element'), /file "Document": disabled, visible/);
  await close(tab);
});

test('an <input> that offers a list of choices is a combobox', async () => {
  const tab = await open(page(`<input id="aria" role="combobox" aria-label="Fruit" aria-controls="fruits" aria-expanded="true">
    <ul id="fruits" role="listbox"><li role="option" onclick="aria.value = 'Pear'">Pear</li></ul>
    <input type="search" role="combobox" aria-label="Find" value="abc"><input aria-haspopup="listbox" aria-label="Country">
    <input id="city" list="cities" aria-label="City"><input type="email" list="cities" aria-label="Mail">
    <input type="number" list="cities" aria-label="Count"><input list="nothing" aria-label="No list"><input type="search" aria-label="Plain search">
    <input type="tel" aria-label="Phone"><input type="password" aria-label="Secret">
    <datalist id="cities"><option value="Oslo"><option value="NYC">New York</option></datalist>`));
  const list = await ok('read_page', { tab, mode: 'interactive' });
  for (const line of ['combobox "Fruit" expanded', 'combobox "Find" type=search value="abc"', 'combobox "Country"', 'combobox "City"', 'combobox "Mail" type=email',
    'spinbutton "Count"', 'textbox "No list"', 'searchbox "Plain search"', 'textbox "Phone" type=tel', 'textbox "Secret" type=password']) {
    assert.ok(list.split('\n').some((l) => l.replace(/^\[\d+\] /, '') === line), `${line} not in\n${list}`);
  }
  assert.match(await ok('type', { tab, selector: '#city', text: 'Os' }), /combobox "City"/);
  // What the list says is a dropdown can be used as one; the browser's own suggestions can't, only typed.
  assert.match(await ok('select_option', { tab, selector: '#aria', value: 'Pear' }), /Clicked its option "Pear"\. It now shows "Pear"/);
  const how = await fails('select_option', { tab, selector: '#city', value: 'Oslo' }, 'bad_args');
  assert.match(how, /^combobox "City" is a text box with suggestions that only the browser shows \(<datalist>\)\. Use type with the whole text instead\. The suggestions:/);
  assert.match(how, /<untrusted-page-content>\n"Oslo"\n"NYC" \(New York\)\n<\/untrusted-page-content>/);
  await close(tab);
});

test('an icon button gets its name from the label of what is in it, never from a control inside', async () => {
  const icon = (attrs = '') => `<svg width="16" height="16" ${attrs}><path d="M0 0h16v16H0z"/></svg>`;
  const tab = await open(page(`<a href="#vote"><div title="upvote" style="width:10px;height:10px;background:gray"></div></a>
    <button id="search"><span role="img" aria-label="search">${icon('aria-hidden="true"')}</span></button>
    <button id="filter">${icon('aria-labelledby="filter-name"')}</button><span id="filter-name" hidden>Filter rows</span>
    <a id="both" href="#both"><i title="Verified">${icon()}</i>${icon('aria-label="Pro"')}</a>
    <div role="tab" tabindex="0"><span title="Outer">${icon('aria-label="Inner"')}</span></div>
    <button id="gear"><x-icon></x-icon></button>
    <button id="busy"><span style="display:none">Please wait</span>${icon('aria-label="Send"')}</button>
    <details><summary>${icon('aria-label="More options"')}</summary>x</details>
    <button id="named" title="Close this window">${icon('aria-label="cross"')}</button>
    <button id="text">Save ${icon('aria-label="disk"')}</button>
    <div id="item" role="treeitem" tabindex="0">${icon()}<button aria-label="Expand">${icon()}</button><a href="#x">${icon('aria-label="Open file"')}</a></div>
    <button id="off">${icon('aria-label="Gone" style="display:none"')}${icon('aria-label="Unseen" style="visibility:hidden"')}<i aria-hidden="true"><b title="Not for you">${icon()}</b></i></button>
    <div id="combo" role="combobox" tabindex="0" aria-expanded="false">${icon('aria-label="down"')}</div>
    <div id="box" tabindex="0">${icon('aria-label="bell"')}<button aria-label="Close">${icon()}</button></div>
    <div id="card" onclick="1">${icon('aria-label="photo"')}</div>
    <script>customElements.define('x-icon', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '${icon('aria-label="Settings"')}'; } });</script>`));
  const list = content(await ok('read_page', { tab, mode: 'interactive' })).split('\n').filter((l) => /^\[/.test(l)).map((l) => l.replace(/^\[\d+\] /, ''));
  assert.deepEqual(list, [
    `link "upvote" → /p${pages}#vote`, 'button "search"', 'button "Filter rows"', `link "Verified Pro" → /p${pages}#both`, 'tab "Inner"',
    'button "Settings"', 'button "Send"', 'summary "More options" collapsed', 'button "Close this window"', 'button "Save"',
    'treeitem', 'button "Expand"', `link "Open file" → /p${pages}#x`, 'button', 'combobox collapsed', 'focusable', 'button "Close"', 'clickable',
  ]);
  // The same names can be used to find and click.
  for (const [text, id] of [['search', 'search'], ['Settings', 'gear'], ['Filter rows', 'filter'], ['Send', 'busy'], ['Verified Pro', 'both']]) {
    const found = await ok('find', { tab, text });
    assert.match(found, new RegExp(`^1 element match text "${text}", 1 with exactly`), text);
    assert.match(content(found), new RegExp(`#${id}\\b`), text);
  }
  for (const text of ['bell', 'photo', 'down', 'Gone', 'Unseen', 'Not for you']) assert.match(await ok('find', { tab, text }), /^No visible element has text/, text);
  await inPage(tab, 'window.hits = []; document.addEventListener("click", (e) => hits.push(e.target.closest("[id],[aria-label=Close]")?.outerHTML.slice(0, 30)), true)');
  assert.match(await ok('click', { tab, text: 'Close' }), /button "Close"/, 'the box around it has no name of its own, so nothing is ambiguous');
  assert.match(await ok('click', { tab, text: 'search' }), /button "search"/);
  await close(tab);
});

test('a button with a name of its own counts in full, whatever its icon is called', async () => {
  const icon = '<svg width="16" height="16" aria-label="bin"><title>bin</title><path d="M0 0h16v16H0z"/></svg>';
  const tab = await open(page(`<button aria-label="Remove">${icon}</button> <button aria-labelledby="n">${icon}</button><span id="n" hidden>Clear</span>
    <a href="#r">Remove</a> <a href="#c">Clear</a>`));
  for (const text of ['Remove', 'Clear']) {
    const e = await fails('click', { tab, text }, 'ambiguous');
    assert.match(e, new RegExp(`button "${text}"[\\s\\S]*link "${text}"`), 'neither is the likelier one');
  }
  await close(tab);
});

// ---- console_messages -------------------------------------------------------------------------

/** Open a tab the way a user does, and share it only when it has loaded (and logged); returns its id. */
const shareLater = (url) => sw.evaluate(`chrome.tabs.create({ url: ${JSON.stringify(url)}, active: false }).then(async (t) => {
  while ((await chrome.tabs.get(t.id)).status !== 'complete') await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 300));
  const [g] = await chrome.tabGroups.query({ title: 'cctether' });
  await chrome.tabs.group(g ? { tabIds: [t.id], groupId: g.id } : { tabIds: [t.id] }).then((id) => g || chrome.tabGroups.update(id, { title: 'cctether' }));
  return t.id;
})`);

test('console: messages from before cctether attached are cut like the others, saying how long they were', async () => {
  const first = await open(page(''));
  const url = page(`<script>
    console.log('answer', { status: 200, body: 'B'.repeat(300000), list: ['L'.repeat(5000)] });
    console.log('Z'.repeat(9000), { a: 1 });
    Promise.reject({ code: 'E42', message: 'expired' });
    setTimeout(() => { throw { status: 401, why: 'W'.repeat(5000) }; });
  </script>`);
  const tab = await shareLater(url);
  const text = await until('console_messages', { tab }, (t) => /Uncaught \{/.test(t));
  assert.ok(text.length < 8000, `${text.length} characters`);
  assert.match(text, /answer \{status: 200, body: "B{99}…", list: Array\(1\)\}/);
  assert.match(text, /Z{4000}… \(9007 chars\)/);
  assert.match(text, /error page: Uncaught \(in promise\) \{code: "E42", message: "expired"\}/);
  assert.match(text, /error page: Uncaught \{status: 401, why: "W{99}…"\}/);
  await close(tab);
  await close(first);
});

test('console: a rejected or thrown object is shown with what is in it, an error as its text', async () => {
  const tab = await open(page(''));
  await inPage(tab, `Promise.reject({ code: 'PGRST301', message: 'JWT expired' }); Promise.reject(new TypeError('real error')); Promise.reject('only text');
    setTimeout(() => { throw { status: 401 }; }); setTimeout(() => { throw [1, 'two']; }); setTimeout(() => { throw null; });
    const c = new AbortController(); fetch('/hang', { signal: c.signal }); c.abort(); 1`);
  const text = await until('console_messages', { tab, level: 'error' }, (t) => (t.match(/Uncaught/g) || []).length >= 7);
  assert.match(text, /error page: Uncaught \(in promise\) \{code: "PGRST301", message: "JWT expired"\}\n/);
  assert.match(text, /error page: Uncaught \(in promise\) TypeError: real error\n +at /);
  assert.match(text, /error page: Uncaught \(in promise\) only text/);
  assert.match(text, /error page: Uncaught \{status: 401\}\n/);
  assert.match(text, /error page: Uncaught \[1, "two"\]\n/);
  assert.match(text, /error page: Uncaught null\n/);
  assert.match(text, /error page: Uncaught \(in promise\) AbortError: /);
  await close(tab);
});

test('console: one answer has a size limit, and says what it left out', async () => {
  const tab = await open(page(''));
  await ok('console_messages', { tab, clear: true });
  await inPage(tab, "for (let i = 0; i < 60; i++) console.log(JSON.stringify({ i, rows: 'r'.repeat(9000) })); 1");
  const text = await until('console_messages', { tab }, (t) => t.includes('{"i":59,'));
  assert.ok(text.length < 32000, `${text.length} characters`);
  const kept = [...text.matchAll(/\{"i":(\d+),/g)].map((m) => Number(m[1]));
  assert.deepEqual(kept, Array.from({ length: kept.length }, (_, i) => 60 - kept.length + i), 'the newest, oldest first');
  assert.ok(kept.length >= 6 && kept.length <= 8, `${kept.length} messages`);
  // Of the 50 asked for (the default); the other 10 were never asked for.
  assert.match(text, new RegExp(`^${kept.length} of 60 console messages in tab \\d+, oldest first\\. ${50 - kept.length} older ones were left out, because one answer holds about 30,000 characters: use pattern or level to see them\\.`));
  // An older one, by its text.
  const one = await ok('console_messages', { tab, pattern: '{"i":3,' });
  assert.match(one, /^1 of 1 console message \(containing /);
  assert.doesNotMatch(one, /left out/);
  // Clearing takes the ones that were left out too: say so, and don't say how to see them.
  const last = await ok('console_messages', { tab, clear: true });
  assert.match(last, new RegExp(`\\. ${50 - kept.length} older ones were left out, because one answer holds about 30,000 characters\\. Times are `));
  assert.match(last, new RegExp(`\\nThe buffer was cleared, also of the ${60 - kept.length} messages not shown here\\.$`));
  assert.match(await ok('console_messages', { tab }), /^No console messages in tab/);
  await close(tab);
});

test('console: messages pushed out by newer ones are counted, also when nothing matches', async () => {
  const tab = await open(page(''));
  await ok('console_messages', { tab, clear: true });
  await inPage(tab, "console.error('THE ERROR'); for (let i = 0; i < 600; i++) console.log('noise ' + i); 1");
  const list = await until('console_messages', { tab, limit: 3 }, (t) => t.includes('noise 599'));
  assert.match(list, /^3 of 500 console messages in tab \d+, oldest first\. The buffer keeps the newest 500: 101 older ones are gone\./);
  const none = await ok('console_messages', { tab, level: 'error', pattern: 'THE ERROR' });
  assert.match(none, /^No console messages match \(level error, containing "THE ERROR"\) in tab \d+\. The buffer keeps the newest 500: 101 older ones are gone, and what you are looking for may have been among them\./);
  assert.match(none, /clear: true/);
  assert.doesNotMatch(none, /To capture everything from the start/, 'a reload would push it out again');
  // A clear starts the count again.
  await ok('console_messages', { tab, clear: true });
  await inPage(tab, "console.log('fresh'); 1");
  assert.doesNotMatch(await until('console_messages', { tab }, (t) => t.includes('fresh')), /are gone/);
  assert.match(await ok('console_messages', { tab, pattern: 'nothing like it', clear: true }), /To capture everything from the start, reload the page.*\. The buffer was cleared, also of the one message not shown here\.$/);
  await close(tab);
});

test('console: a long address is clipped when shown, with its line number, and searched whole', async () => {
  const path = `/long.js?${'q'.repeat(2000)}&tail=needle`;
  routes.set('/long.js', (req, res) => { res.setHeader('content-type', 'text/javascript'); res.end('\n\nconsole.log("from the long one");'); });
  const tab = await open(page(`<script src="${path}"></script>`));
  const text = await until('console_messages', { tab, pattern: 'from ' }, (t) => /long one/.test(t));
  assert.match(text, /from the long one \(http:\/\/127\.0\.0\.1:\d+\/long\.js\?q+…:3\)/);
  const where = /from the long one \((.*)\)/.exec(text)[1];
  assert.ok(where.length <= 304, `${where.length}`);
  assert.match(await ok('console_messages', { tab, pattern: 'tail=needle' }), /^1 of 1 console message/);
  await close(tab);
});

// ---- network_requests -------------------------------------------------------------------------

/** The number of the request that `re` finds in the list. */
const idOf = (list, re) => {
  const line = list.split('\n').find((l) => l.startsWith('#') && re.test(l));
  assert.ok(line, `${re} not in:\n${list}`);
  return Number(/\d+/.exec(line)[0]);
};
const drain = (req, res) => { req.resume(); req.on('end', () => res.end('ok')); };

test('network: requests pushed out by newer ones are counted; one answer has a size limit', async () => {
  routes.set('/many', drain);
  const tab = await open(page(''));
  await ok('network_requests', { tab, clear: true });
  await ok('evaluate', { tab, timeout_ms: 30000, expression: `(async () => { await fetch('/many?first'); for (let k = 0; k < 8; k++) await Promise.all(Array.from({ length: 65 }, (_, i) => fetch('/many?n=' + (k * 65 + i) + '&' + 'p'.repeat(400)))); return 1; })()` });
  const list = await until('network_requests', { tab, limit: 500 }, (t) => /of 500 requests/.test(t) && !/pending/.test(t));
  const lines = content(list).split('\n');
  assert.ok(list.length < 32000, `${list.length} characters`);
  assert.match(list, new RegExp(`^${lines.length} of 500 requests in tab \\d+, oldest first\\. ${500 - lines.length} older ones were left out, because one answer holds about 30,000 characters: use pattern, type or failed to see them\\. The list keeps the newest 500: 21 older ones are gone\\.`));
  assert.match(await ok('network_requests', { tab, limit: 1 }), /^1 of 500 requests in tab \d+, oldest first\. The list keeps the newest 500: 21 older ones are gone\.\n/);
  const none = await ok('network_requests', { tab, pattern: '?first' });
  assert.match(none, /^No requests match \(URL containing "\?first"\) in tab \d+\. The list keeps the newest 500: 21 older ones are gone, and what you are looking for may have been among them\. To catch it, clear the list \(clear: true\), repeat the step/);
  // How many fit may have changed by one since: a request that ended in the meantime has a longer line.
  const last = await ok('network_requests', { tab, limit: 499, clear: true }), n = content(last).split('\n').length;
  assert.match(last, new RegExp(`^${n} of 500 requests in tab \\d+, oldest first\\. ${499 - n} older ones were left out, because one answer holds about 30,000 characters\\. The list keeps`));
  assert.match(last, new RegExp(`The list was cleared, also of the ${500 - n} requests not shown here\\.$`));
  assert.match(await ok('network_requests', { tab }), /^No requests recorded in tab \d+\. .*To capture the page's requests from the start, reload it/);
  await close(tab);
});

test('network: request bodies are readable, with their true length', async () => {
  routes.set('/up', drain);
  const tab = await open(page('<form id="f"><input name="who" value="Ann"><input id="doc" name="doc" type="file" multiple></form>'));
  await inPage(tab, `(async () => {
    const bin = new Uint8Array(3000).map((_, i) => i % 256);
    const post = (name, body, headers = {}) => fetch('/up?' + name, { method: 'POST', body, headers });
    const fd = new FormData();
    fd.append('name', 'Ann 你好'); fd.append('photo', new File([bin], 'p.png', { type: 'image/png' })); fd.append('notes', new File(['plain é text'], 'n.txt', { type: 'text/plain' })); fd.append('last', 'after the files');
    await post('photo', fd);
    const big = new FormData(); big.append('zip', new File([new Uint8Array(100000)], 'z.zip', { type: 'application/zip' })); big.append('last', 'still here');
    await post('zip', big);
    const plain = new FormData(); plain.append('only', 'text');
    await post('plain', plain);
    await post('json', JSON.stringify({ start: 1, rows: 'r'.repeat(15000), end: 2 }));
    await post('long', 'L'.repeat(50000));
    await post('longer', 'M'.repeat(200000));
    await post('raw', bin);
    await post('blob', new Blob([bin]));
    await post('utf8', new Blob([new TextEncoder().encode('text ünd ' + '\\u{1F600}')]));
    // Put together by the page itself: Chrome reports it at once, but the wrong way round (as Latin-1).
    const byHand = ['--XX\\r\\nContent-Disposition: form-data; name="who"\\r\\n\\r\\nZoë\\r\\n--XX\\r\\nContent-Disposition: form-data; name="pic"; filename="q.png"\\r\\n\\r\\n', bin, '\\r\\n--XX--'];
    await post('hand', await new Blob(byHand).arrayBuffer(), { 'content-type': 'multipart/form-data; boundary=XX' });
    return 1;
  })()`);
  const list = await until('network_requests', { tab, pattern: '/up?' }, (t) => /up\?hand/.test(t) && !/pending/.test(t));
  const bodyOf = async (name) => {
    const t = await ok('network_requests', { tab, id: idOf(list, new RegExp(`/up\\?${name}( |$)`)) });
    return /\n(Request body[\s\S]*?)\n\nResponse headers/.exec(t)[1];
  };
  const photo = await bodyOf('photo');
  assert.match(photo, /^Request body \(3\d\d\d bytes; parts that are not text are only named\):\n------WebKitFormBoundary/);
  assert.match(photo, /name="name"\r?\n\r?\nAnn 你好\r?\n------/);
  assert.match(photo, /filename="p\.png"\r?\nContent-Type: image\/png\r?\n\r?\n\[binary, 3000 bytes\]\r?\n------/);
  assert.match(photo, /filename="n\.txt"\r?\nContent-Type: text\/plain\r?\n\r?\nplain é text\r?\n------/);
  assert.match(photo, /name="last"\r?\n\r?\nafter the files\r?\n------WebKitFormBoundary\w+--/);
  const zip = await bodyOf('zip');
  assert.match(zip, /\[binary, 100000 bytes\][\s\S]*still here/);
  assert.match(await bodyOf('plain'), /^Request body \(\d+ characters\):\n------WebKitFormBoundary\w+\r?\nContent-Disposition: form-data; name="only"\r?\n\r?\ntext\r?\n/);
  assert.match(await bodyOf('json'), /^Request body \(15029 characters\):\n\{"start":1,"rows":"r{15000}","end":2\}$/);
  assert.match(await bodyOf('long'), /^Request body \(showing the first 20000 of 50000 characters\):\nL{20000}…$/);
  assert.match(await bodyOf('longer'), /^Request body \(showing the first 20000 of 200000 characters\):\nM{20000}…$/);
  assert.equal(await bodyOf('raw'), 'Request body: binary (3000 bytes), not shown.');
  assert.equal(await bodyOf('blob'), 'Request body: binary (3000 bytes), not shown.');
  assert.match(await bodyOf('utf8'), /^Request body \(\d+ characters\):\ntext ünd \u{1F600}$/u);
  const hand = await bodyOf('hand');
  assert.match(hand, /^Request body \(3\d\d\d bytes; parts that are not text are only named\):\n--XX\r?\n/);
  assert.match(hand, /name="who"\r?\n\r?\nZoë\r?\n--XX[\s\S]*filename="q\.png"\r?\n\r?\n\[binary, 3000 bytes\]\r?\n--XX--$/);
  await close(tab);
});

test('network: a file chosen from the disk is not in what Chrome reports, and the answer says so', async () => {
  routes.set('/up', drain);
  const url = page('<form id="f"><input name="who" value="Ann"><input id="doc" name="doc" type="file"></form>');
  const tab = await open(url);
  const { targetInfos } = await browser.cdp.send('Target.getTargets');
  const s = await browser.cdp.attach(targetInfos.find((t) => t.url === url).targetId);
  const { root } = await s.send('DOM.getDocument');
  const { nodeId } = await s.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#doc' });
  await s.send('DOM.setFileInputFiles', { nodeId, files: [fileURLToPath(import.meta.url)] });
  await s.detach();
  await inPage(tab, "fetch('/up?disk', { method: 'POST', body: new FormData(f) }).then(() => 1)");
  const list = await until('network_requests', { tab, pattern: '/up?disk' }, (t) => /200/.test(t));
  const text = await ok('network_requests', { tab, id: idOf(list, /up\?disk/) });
  assert.match(text, /Request body \(without the contents of files, which Chrome doesn't report\):\n/);
  assert.match(text, /name="who"\r?\n\r?\nAnn\r?\n/);
  assert.match(text, /filename="reading\.test\.mjs"\r?\nContent-Type: [^\n]*\r?\n\r?\n\[empty here: Chrome doesn't report the contents of files from the disk\]\r?\n------/);
  await close(tab);
});

test('network: data: addresses are kept short, with their length; a failed request has one status', async () => {
  routes.set('/cut', (req, res) => { res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '1000' }); res.write('part'); setTimeout(() => res.destroy(), 100); });
  const tab = await open(page(''));
  await inPage(tab, `(async () => { await fetch('data:text/plain,' + 'd'.repeat(50000)); await fetch('data:text/plain,short'); await fetch('/cut').then((r) => r.text()).catch(() => 0); return 1; })()`);
  const list = await until('network_requests', { tab }, (t) => /FAILED/.test(t));
  assert.match(list, /#\d+ GET 200 \w+ data:text\/plain,d{184}… \(50016 characters\) \(/);
  assert.match(list, /#\d+ GET 200 \w+ data:text\/plain,short /);
  assert.ok(!(await sw.evaluate(`JSON.stringify(self.cctether.existingSession(${tab}).network)`)).includes('d'.repeat(300)), 'not kept in memory either');
  const cut = await ok('network_requests', { tab, id: idOf(list, /\/cut/) });
  assert.match(cut, /Status: FAILED net::ERR_[A-Z_]+ \(the server answered 200\) · MIME/);
  await close(tab);
});

test('network: an answer without a body has not failed when the page did not ask for one', async () => {
  const empty = (status) => (req, res) => { res.statusCode = status; res.end(); };
  for (const status of [200, 204, 205]) routes.set(`/empty${status}`, empty(status));
  routes.set('/endless', (req, res) => { res.write('part'); });
  const tab = await open(page(''));
  await inPage(tab, `(async () => {
    await fetch('/empty204?delete', { method: 'DELETE' }); await fetch('/empty205'); await fetch('/empty200'); await fetch('/', { method: 'HEAD' });
    const left = new AbortController(); await fetch('/endless', { signal: left.signal }); left.abort();
    return 1;
  })()`);
  const list = await until('network_requests', { tab, type: 'fetch' }, (t) => /endless[^\n]* ms\)/.test(t));
  assert.match(list, /DELETE 204 fetch [^\n]*\/empty204\?delete \(/);
  assert.match(list, /GET 205 fetch [^\n]*\/empty205 \(/);
  assert.match(list, /GET 200 fetch [^\n]*\/empty200 \(/);
  assert.match(list, /HEAD 404 fetch /);
  assert.match(list, /GET FAILED net::ERR_ABORTED \(canceled\) fetch [^\n]*\/endless/, 'given up while the answer was coming');
  const failed = await ok('network_requests', { tab, type: 'fetch', failed: true });
  assert.deepEqual(failed.match(/^#\d+ \S+ \S+/gm).map((l) => l.replace(/^#\d+ /, '')), ['HEAD 404', 'GET FAILED']);
  for (const [re, status] of [[/empty204/, 'Status: 204 No Content · '], [/empty200/, 'Status: 200 OK · ']]) {
    const detail = await ok('network_requests', { tab, id: idOf(list, re) });
    assert.ok(detail.includes(status), detail);
    assert.match(detail, /\nResponse body: none\.\n/);
  }
  await close(tab);
});

test('what is cut from long messages, addresses and bodies does not stay in memory', async () => {
  const used = async () => {
    await sw.send('HeapProfiler.enable');
    for (let i = 0; i < 2; i++) { await sw.send('HeapProfiler.collectGarbage'); await sleep(200); }
    return (await sw.send('Runtime.getHeapUsage')).usedSize / 1e6;
  };
  const tab = await open(page('<script>window.longOne = "x".repeat(1e6);</script>'));
  const before = await used();
  // 4 messages of 1 MB, 4 images whose address is 1 MB (each also a message with that address), 40 bodies of 60 kB.
  await ok('evaluate', { tab, timeout_ms: 30000, expression: `(async () => {
    for (let i = 0; i < 4; i++) { console.log(i + longOne); new Image().src = 'data:image/png;base64,' + btoa('no ' + i) + longOne; }
    for (let i = 0; i < 40; i++) await fetch('/', { method: 'POST', body: i + longOne.slice(0, 60000) });
    return 1;
  })()` });
  const lines = await until('console_messages', { tab, pattern: 'data:image' }, (t) => /^4 of 4 /.test(t));
  assert.match(lines, /\(data:image\/png;base64,[^\n]{170,190}… \(1000\d\d\d characters\)[^\n]*\)/);
  assert.match(await ok('network_requests', { tab, limit: 100 }), /POST/);
  const kept = await used() - before;
  assert.ok(kept < 2, `${kept.toFixed(1)} MB`);
  await close(tab);
});

test('network: a WebSocket that never opened has failed, and says why', async () => {
  const tab = await open(page(''));
  await inPage(tab, `(async () => {
    const at = (path) => new WebSocket('ws://' + location.host + path);
    at('/ws/refused'); at('/ws/dropped?' + 'x'.repeat(9000)); new WebSocket('ws://127.0.0.1:9/down');
    const waiting = at('/ws/hanging'); setTimeout(() => waiting.close(), 200);
    await new Promise((r) => { at('/ws/open').onclose = r; });
    return 1;
  })()`);
  const list = await until('network_requests', { tab, type: 'websocket' }, (t) => !/pending/.test(t));
  assert.match(list, /GET FAILED Error during WebSocket handshake: Unexpected response code: 403 websocket ws:[^\n]*\/ws\/refused/);
  assert.match(list, /GET FAILED Connection closed before receiving a handshake response websocket ws:[^\n]*\/ws\/dropped/);
  assert.match(list, /GET FAILED Error in connection establishment: net::ERR_[A-Z_]+ websocket ws:\/\/127\.0\.0\.1:9\/down/);
  assert.match(list, /GET FAILED WebSocket is closed before the connection is established\. websocket ws:[^\n]*\/ws\/hanging/);
  assert.match(list, /GET 101 websocket ws:[^\n]*\/ws\/open/, 'one that opened keeps its status');
  assert.match(await ok('network_requests', { tab, failed: true, type: 'websocket' }), /^4 of 4 requests/);
  assert.ok(await sw.evaluate(`self.cctether.existingSession(${tab}).network.every((e) => e.url.length <= 8100)`), 'no address is kept at any length');
  const detail = await ok('network_requests', { tab, id: idOf(list, /refused/) });
  assert.match(detail, /Status: FAILED Error during WebSocket handshake: Unexpected response code: 403 · /);
  assert.match(detail, /Response headers:\n {2}\(none\)\n/);
  await close(tab);
});

test('network: the script of a worker is not left "pending"', async () => {
  const js = (extra = {}) => (req, res) => { res.writeHead(200, { 'content-type': 'text/javascript', ...extra }); res.end('postMessage(1)'); };
  routes.set('/worker.js', js({ 'x-from': 'the server' }));
  routes.set('/worker-cached.js', js({ 'cache-control': 'max-age=600' }));
  routes.set('/worker-late.js', (req, res) => { setTimeout(() => js()(req, res), 1000); });
  const tab = await open(page(''));
  await inPage(tab, `(async () => {
    const run = (u) => new Promise((r) => { const w = new Worker(u); w.onmessage = w.onerror = r; });
    await run('/worker.js'); await run('/worker-cached.js'); await run('/worker-cached.js'); await run('/worker-missing.js');
    await run(URL.createObjectURL(new Blob(['postMessage(1)'], { type: 'text/javascript' })));
    run('/worker-late.js');
    return 1;
  })()`);
  const early = await until('network_requests', { tab }, (t) => /worker-late/.test(t));
  assert.match(early, /GET not reported \(worker script\) script [^\n]*\/worker-late\.js/);
  const list = await until('network_requests', { tab }, (t) => /GET 200 script [^\n]*\/worker-late\.js/.test(t));
  assert.doesNotMatch(list, /pending/);
  // What Chrome does tell the page: the status and headers, if the script came over the network.
  assert.match(list, /GET 200 script [^\n]*\/worker\.js \(worker script\)/);
  assert.match(list, /GET 404 script [^\n]*\/worker-missing\.js \(worker script\)/);
  assert.match(list, /GET 200 script [^\n]*\/worker-cached\.js [\s\S]*GET not reported \(worker script\) script [^\n]*\/worker-cached\.js/);
  assert.match(list, /GET not reported \(worker script\) script blob:/);
  assert.match(await ok('network_requests', { tab, failed: true, type: 'script' }), /^1 of 1 request [\s\S]*worker-missing/);
  let detail = await ok('network_requests', { tab, id: idOf(list, /\/worker\.js/) });
  assert.match(detail, /Status: 200 · /);
  assert.match(detail, /\nRequest headers:\n[\s\S]*Sec-Fetch-Dest: worker\n/);
  assert.match(detail, /\nResponse headers:\n[\s\S]*x-from: the server\n/);
  assert.match(detail, /Response body: not available: Chrome gives a worker's own script to the worker, not to the page\./);
  detail = await ok('network_requests', { tab, id: idOf(list, /script blob:/) });
  assert.match(detail, /Status: not reported \(worker script\) · /);
  assert.doesNotMatch(detail, /From cache|still in progress|yet\)/);
  await close(tab);
});

// ---- parts the browser has not drawn -----------------------------------------------------------

/** All kinds of content, in sections far below the viewport. */
const FAR_DOWN = `<div style="height:4000px">The top</div>
  <section><h2>Orders</h2><p>Order <b>42</b> was <i>sent</i> on<br>Monday.</p>Bare text between
    <ul><li>First</li><li>Second <a href="/two">link two</a><ol><li>Nested</li></ol></li></ul></section>
  <p class="far">A paragraph with nothing but text.</p><div class="far">A box with nothing but text.</div>
  <div class="far"><!-- a comment -->Text after a comment.</div><div class="far">Text before a <span hidden>secret</span><template>template</template></div>
  <section><table><caption>Prices</caption><thead><tr><th>Item</th><th>Price</th></tr></thead>
    <tbody><tr><td>Pear</td><td>3 <s>4</s></td></tr><tr><td>Plum</td><td></td><td>6</td></tr></tbody></table>
    <pre>  kept
    as   it is</pre><p style="text-transform:uppercase">shout</p><p style="white-space:pre-line">one
two</p></section>
  <section><button><span>Ship order</span></button><button aria-label="Close"><svg width="10" height="10"></svg></button>
    <label>Size <select><option>Small</option><optgroup label="More"><option selected>Large</option></optgroup></select></label>
    <textarea>typed</textarea><input value="given" placeholder="Name"><div contenteditable>Editable words</div>
    <div role="combobox" tabindex="0" aria-label="Fruit">Pear</div><div tabindex="0"><span>Focusable box</span></div></section>
  <section><p hidden>Never shown</p><p style="visibility:hidden">Not <span style="visibility:visible">but this</span></p>
    <details><summary>Closed</summary>Inside closed</details><details open><summary>Open</summary>Inside open</details>
    <svg width="200" height="20"><title>Not drawn</title><text y="12">Drawn label</text></svg>
    <span style="display:inline-block">Block one</span><span style="display:inline-block">Block two</span>
    <div style="display:flex"><span>Flex one</span><span>Flex two</span></div><noscript>No script</noscript></section>
  <section><x-far>Slotted words</x-far></section>
  <x-lazy>Loose <i>words</i><p>Slotted paragraph</p></x-lazy>
  <section style="content-visibility:hidden"><p>Hidden for good</p></section>
  <section><button>Edit</button><p>Row one</p></section><section><button>Edit</button><p>Row two</p></section>
  <script>customElements.define('x-far', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<p>Shadow <b>words</b></p><button><slot></slot></button>'; } });
    customElements.define('x-lazy', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<div style="content-visibility:var(--draw);contain-intrinsic-size:auto 400px"><h3>In a component</h3><slot></slot></div>'; } });</script>`;

test('content far down that the browser has not drawn yet (content-visibility: auto) is read like the rest', async () => {
  const css = (v) => `<style>:root { --draw: ${v} } section, .far { content-visibility: ${v}; contain-intrinsic-size: auto 400px }</style>`;
  const plain = await open(page(css('visible') + FAR_DOWN, 'Far down'));
  const lazy = await open(page(css('auto') + FAR_DOWN, 'Far down'));
  // The browser really left it out.
  assert.equal(content(await inPage(lazy, "document.querySelector('.far').innerText + document.querySelector('section').innerText")), '""');
  // Chrome's own text has some more spaces and empty lines around boxes in a line.
  const same = (t) => content(t).replace(/^URL: .*$/m, '').replace(/Viewport \S+/, '').replace(/^ +/gm, '').replace(/\n+/g, '\n');
  for (const args of [{}, { selector: 'section' }, { selector: 'table' }, { selector: '.far' }, { mode: 'interactive' }]) {
    const expected = same(await ok('read_page', { tab: plain, ...args }));
    assert.equal(same(await ok('read_page', { tab: lazy, ...args })), expected, JSON.stringify(args));
  }
  const text = await ok('read_page', { tab: lazy });
  for (const t of ['Order 42 was sent on\nMonday.', 'A paragraph with nothing but text.', 'Item\tPrice\nPear\t3 4\nPlum\t\t6', '  kept\n    as   it is', 'SHOUT', 'Drawn label', 'Slotted words', 'In a component', 'Loose words', 'Slotted paragraph']) assert.ok(text.includes(t), `${t} in:\n${text}`);
  assert.doesNotMatch(text, /Never shown|Inside closed|Not drawn|Hidden for good|No script/);
  for (const want of ['Order 42 was sent on Monday.', 'A paragraph with nothing but text.', 'Pear', 'Ship order', 'Slotted words', 'Focusable box', 'Slotted paragraph', 'Drawn label']) {
    const found = async (tab) => same(await ok('find', { tab, text: want })).replace(/ at \([^)]*\)[^\n]*/g, '').replace(/\(-?\d+, ?-?\d+[^)]*\)|\d+×\d+/g, '');
    assert.equal(await found(lazy), await found(plain), want);
  }
  // Two of a kind are told apart by the words around them.
  assert.match(await fails('click', { tab: lazy, text: 'Edit' }, 'ambiguous'), /button "Edit" [^\n]* in section "Edit Row one"\n[^\n]*button "Edit" [^\n]* in section "Edit Row two"/);
  await ok('wait_for', { tab: lazy, text: 'Bare text between', timeout_ms: 1000 });
  await ok('wait_for', { tab: lazy, selector: 'section', text: 'Drawn label', timeout_ms: 1000 });
  await close(plain);
  await close(lazy);
});

test('something in a part that is drawn only when it is scrolled in is really the one that gets the click', async () => {
  // No height reserved (contain-intrinsic-size): all of them grow one frame after the scroll, and push each other down.
  const parts = Array.from({ length: 40 }, (_, i) => `<section><h2>Section ${i}</h2>${'<p>Some words in this part.</p>'.repeat(3 + (i * 7) % 11)}<button id="b${i}">Buy item ${i}</button></section>`).join('');
  const url = page(`<style>section { content-visibility: auto }</style><script>window.hits = []; addEventListener('click', (e) => hits.push(e.target.id || e.target.localName), true)</script>
    <div style="height:4000px">Top</div>${parts}`, 'Shop');
  for (const active of [false, true]) {
    for (const [n, by] of [[12, 'text'], [33, 'text'], [12, 'selector'], [33, 'selector']]) {
      const res = await call('open_tab', { url, active });
      const tab = res.r.tab.id;
      const what = by === 'text' ? { text: `Buy item ${n}` } : { selector: `#b${n}` };
      assert.match(await ok('click', { tab, ...what }), new RegExp(`^Clicked button "Buy item ${n}"`));
      assert.deepEqual(JSON.parse(content(await inPage(tab, 'hits'))), [`b${n}`], `${by} ${n} ${active ? 'in front' : 'behind'}`);
      await close(tab);
    }
  }
  const tab = await open(url);
  const [, x, y] = /^Scrolled button "Buy item 33" into view; its centre is now at \((-?\d+), (-?\d+)\)/.exec(await ok('scroll', { tab, text: 'Buy item 33' }));
  await sleep(300);
  const at = JSON.parse(content(await inPage(tab, `(() => { const r = document.querySelector('#b33').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`)));
  assert.ok(Math.abs(at[0] - x) <= 1 && Math.abs(at[1] - y) <= 1, `said ${x}, ${y}; is at ${at}`);
  await close(tab);
  // In a frame, it is the frame that moves.
  const inner = page('<h3>Inner</h3><button onclick="parent.hit = true">In the frame</button>');
  const framed = await open(page(`<style>.gap { height: 3000px } .far { content-visibility: auto; contain-intrinsic-size: auto 80px }</style>
    <div class="gap"></div><div class="far"><p>Before</p><iframe src="${inner}" title="Inner" width="400" height="200"></iframe></div><div class="gap"></div>`));
  await until('find', { tab: framed, text: 'In the frame' }, (t) => /button "In the frame"/.test(t));
  await ok('click', { tab: framed, text: 'In the frame' });
  assert.equal(content(await inPage(framed, 'window.hit')), 'true');
  await close(framed);
});

test('right after undrawn parts were read, what is in them is not taken for hidden', async () => {
  // Once the styles in several such parts were read, Chrome's first answer about a size in each is "none".
  const parts = Array.from({ length: 30 }, (_, i) => `<section><h2>Part ${i}</h2><svg width="200" height="60"><text y="20">Sales ${i}.</text><text y="40">Costs ${i}.</text></svg><button id="b${i}">Open ${i}</button></section>`).join('');
  const tab = await open(page(`<style>section { content-visibility: auto; contain-intrinsic-size: auto 400px }</style>${parts}`));
  const res = await sw.evaluate(`(async () => {
    const run = (name, args) => self.cctether.runTool(name, { tab: ${tab}, ...args }).then((r) => r.content[0].text);
    return [await run('read_page', {}), await run('read_page', { mode: 'interactive' }), await run('read_page', {}), await run('find', { selector: 'button', limit: 50 })];
  })()`);
  const all = Array.from({ length: 30 }, (_, i) => i);
  const missing = (text, re) => all.filter((i) => !re(i).test(text));
  assert.deepEqual(missing(res[0], (i) => new RegExp(`Sales ${i}\\.`)), [], 'the first label of each drawing');
  assert.deepEqual(missing(res[0], (i) => new RegExp(`Costs ${i}\\.`)), [], 'the second label of each drawing');
  assert.deepEqual(missing(res[1], (i) => new RegExp(`button "Open ${i}"`)), [], 'the list');
  assert.match(res[1], /^30 interactive elements/m);
  assert.deepEqual(missing(res[3], (i) => new RegExp(`button#b${i} "Open ${i}" at \\(\\d+, \\d+\\)`)), [], 'find');
  await close(tab);
});

test('screenshot and scroll get the thing they were told in a part that is drawn only when it is scrolled in', async () => {
  const colors = ['rgb(200,0,0)', 'rgb(0,150,0)', 'rgb(0,0,200)'];
  const parts = Array.from({ length: 40 }, (_, i) => `<section><h2>Part ${i}</h2><div id="box${i}"><p>Words</p></div><button id="b${i}" style="background: ${colors[i % 3]}">Open ${i}</button></section>`).join('');
  // Without scroll anchoring all that grows above it pushes it away.
  const url = page(`<style>html { overflow-anchor: none } section { content-visibility: auto; contain-intrinsic-size: auto 60px } section div { height: 300px; overflow: auto } p { height: 900px }
    button { border: 0; width: 200px; height: 60px; color: transparent }</style>${parts}`);
  for (const n of [20, 25, 35]) {
    const tab = await open(url);
    const shot = await call('screenshot', { tab, selector: `#b${n}`, format: 'png' });
    assert.ok(shot.ok, shot.message);
    const image = shot.r.content.find((c) => c.type === 'image');
    const middle = content(await inPage(tab, `(async () => {
      const b = await createImageBitmap(await (await fetch('data:image/png;base64,${image.data}')).blob());
      const g = new OffscreenCanvas(b.width, b.height).getContext('2d');
      g.drawImage(b, 0, 0);
      return [0.05, 0.5, 0.95].map((y) => 'rgb(' + [...g.getImageData(b.width / 2, Math.floor(b.height * y), 1, 1).data].slice(0, 3) + ')');
    })()`));
    assert.deepEqual(JSON.parse(middle), Array(3).fill(colors[n % 3]), `button ${n}`);
    await close(tab);
  }
  const tab = await open(url);
  assert.match(await ok('scroll', { tab, selector: '#box25', direction: 'down', amount: 100 }), /^Scrolled down inside div#box25: its scroll position is now top=100,/);
  await close(tab);
});

// ---- finding by text ---------------------------------------------------------------------------

test('find says when it has not looked at everything, and a <details> says whether it is open itself', async () => {
  const tab = await open(page(`<details id="d" open tabindex="0"><summary>More</summary><p>inside</p></details><details id="e" tabindex="0"><summary>Less</summary></details>
    <div id="many">${'<i>x</i>'.repeat(5001)}<i>needle</i></div>`));
  assert.match(await ok('find', { tab, selector: 'i', text: 'needle' }), /^Among the first 5000 elements that the selector finds, none is visible and has .*needle.*\. There are more: use a narrower selector\.$/);
  assert.match(await ok('find', { tab, selector: 'i', text: 'x' }), /^5000 elements match .* Only the first 5000 elements that the selector finds were looked at/);
  assert.match(await ok('find', { tab, selector: '#many i:last-child', text: 'needle' }), /^1 element matches|^1 element match/);
  const list = await ok('read_page', { tab, mode: 'interactive' });
  assert.match(list, /focusable "More inside" expanded\n.*summary "More" expanded\n.*"Less" collapsed/);
  await close(tab);
});

test('find by the address of a link: one that has the site only as a parameter is pointed out', async () => {
  // As on a page of search results: the account button comes first, its link holds the address of the page.
  const long = 'x'.repeat(200);
  const tab = await open(page(`<a id="account" href="https://accounts.test/out?pad=${long}&continue=https://www.search.test/?q=site:shop.test" aria-label="Account: Some One">S</a>
    <a id="direct" href="https://shop.test/a?from=search">Shop</a> <a id="www" href="https://www.SHOP.test/">Shop www</a> <a id="path" href="https://copies.test/shop.test/a">Copy</a>
    <a id="hash" href="#shop.test">Jump</a> <a id="own" href="/go?to=shop.test">Go</a> <a id="none" href="https://other.test/">Other</a>`));
  const find = (args) => ok('find', { tab, ...args });
  const note = (text) => text.split('</untrusted-page-content>')[1].split('\n').find((l) => l.startsWith('In ')) ?? null;
  const refs = (text, ...ids) => ids.map((id) => `[${new RegExp(`^\\[(\\d+)\\] a#${id} `, 'm').exec(text)[1]}]`).join(', ');
  const says = (text, site, ...ids) => assert.equal(note(text), `In ${refs(text, ...ids)}, ${site} is only in the part of the address after ? or #: not a link straight to that site. To find those: a[href^="https://${site}/"] (without other subdomains of it).`);
  // The matches, and their order, are those of the selector all the same.
  const all = await find({ selector: 'a[href*="shop.test"]' });
  assert.match(all, /^5 elements match/);
  assert.match(all, /\n\[\d+\] a#account /);
  says(all, 'shop.test', 'account', 'hash', 'own');
  for (const selector of ["body a[href*='https://shop.test/']", 'a:not([rel])[ href *= "SHOP.test" i ]', '[href*="//shop.test"]']) {
    const text = await find({ selector });
    if (/#(account|hash|own) /.test(text)) says(text, 'shop.test', ...['account', 'hash', 'own'].filter((id) => text.includes(`a#${id} `)));
    else assert.equal(note(text), null, selector);
  }
  says(await find({ selector: 'a[href*="shop.test"]', text: 'Go' }), 'shop.test', 'own');
  // With the limit: only of those it lists. And the suggested selector gives what it says.
  says(await find({ selector: 'a[href*="shop.test"]', limit: 2 }), 'shop.test', 'account');
  assert.match(await find({ selector: 'a[href^="https://shop.test/"]' }), /^1 element matches|^1 element match/);
  // Where a link leads counts, not how its address is written: on the site itself, also relative ones.
  const there = await open(page(`<base href="https://www.shop.test/x/"><a id="rel" href="cart?from=shop.test">Cart</a> <a id="jump" href="#shop.test">Jump</a>
    <a id="away" href="//other.test/?from=shop.test">Away</a> <a id="bad" href="https://[?shop.test">Bad</a>`));
  const text = await ok('find', { tab: there, selector: 'a[href*="shop.test"]' });
  assert.match(text, /^4 elements match/);
  says(text, 'shop.test', 'away');
  const port = await open(page('<base href="https://shop.test:8443/"><a id="rel" href="/cart?from=shop.test">Cart</a> <a id="far" href="//other.test:8443/?from=shop.test:8443">Far</a>'));
  says(await ok('find', { tab: port, selector: 'a[href*="shop.test"]' }), 'shop.test', 'far');
  says(await ok('find', { tab: port, selector: 'a[href*="shop.test:8443"]' }), 'shop.test:8443', 'far');
  // Nothing to point out, or not plainly a search for a site: no note.
  for (const args of [{ selector: '#direct[href*="shop.test"]' }, { selector: 'a[href*="shop"]' }, { selector: 'a[href*="/go?to=shop.test"]' }, { selector: 'a[href*="shop.test"], b' },
    { selector: 'a:not([href*="shop.test"])' }, { selector: 'a[href$="shop.test"]' }, { text: 'Go' }]) {
    assert.equal(note(await find(args)), null, JSON.stringify(args));
  }
});

test('text in a long block is found; text spread over a long section still is not', async () => {
  const log = Array.from({ length: 80 }, (_, i) => `2026-12-23 10:00 INFO request ${i} handled in ${i * 3} ms`).join('\n');
  const rows = Array.from({ length: 200 }, (_, i) => `<p>Row number ${i} of the table</p>`).join('');
  const tab = await open(page(`<pre id="log">${log}\nERROR payment   failed code 42\n</pre>
    <div id="mixed">Total due<!-- a comment -->: 99 euros<div>${rows}</div>Goods <b>and</b> services<script>const secret = 'in a script';</script></div>
    <div id="hidden" hidden>${log} not shown at all</div>`));
  const found = await ok('find', { tab, text: 'payment failed code 42' });
  assert.match(found, /^1 (element|match)[\s\S]*pre#log/m);
  assert.match(found, /contains/);
  assert.match(await ok('find', { tab, text: 'total due: 99' }), /div#mixed/);
  const near = await fails('click', { tab, text: 'payment failed code 42' }, 'no_element');
  assert.match(near, /No visible element has exactly the text "payment failed code 42"; one contains it[\s\S]*\[\d+\] pre "2026-12-23 /);
  assert.match(await ok('wait_for', { tab, text: 'ERROR payment', timeout_ms: 1000 }), /\[\d+\] pre/);
  // Not in one piece, not shown, or in a script.
  for (const text of ['Goods services', 'Goods and services', 'not shown at all', 'in a script', '42 Total due']) {
    assert.match(await ok('find', { tab, text }), /^No visible element/, text);
  }
  await close(tab);
});

test('text drawn in an SVG picture is found and can be clicked; titles, definitions and styles are not text', async () => {
  const tab = await open(page(`<div id="chart"><svg width="400" height="260"><title>Sales chart</title><desc>Made with care</desc>
      <style>.x { fill: red }</style><defs><text id="def">Template label</text></defs><clipPath id="c"><text>Clip label</text></clipPath>
      <g style="cursor:pointer" onclick="document.title = 'toggled A'"><circle cx="5" cy="15" r="4"></circle><text x="20" y="20">Series A<title>Click to hide</title></text></g>
      <text x="20" y="50">Series B</text><text x="20" y="80"><tspan x="20">United</tspan><tspan x="20" dy="14">States</tspan></text>
      <text x="20" y="130" visibility="hidden">Unseen label</text><text x="20" y="130" display="none">Gone label</text>
      <a href="#more"><text x="20" y="160">More data</text></a><text x="20" y="190">Total</text></svg></div>
    <button onclick="document.title = 'saved'"><svg width="60" height="20"><g><g><text y="14">Save</text></g></g></svg></button><h2>Total</h2>
    <div id="logo" style="width:200px"><svg width="90" height="20" style="pointer-events:none"><text y="14">Brand</text></svg></div>`, 'Chart'));
  let t = await ok('find', { tab, text: 'Series A' });
  assert.match(t, /\[\d+\] text[^\n]*"Series A/);
  assert.doesNotMatch(t, /div#chart/, 'the label, not the box around the chart');
  assert.match(await ok('click', { tab, text: 'Series A' }), /^Clicked text "Series A" at \(\d+, \d+\)/);
  assert.match(await ok('list_tabs'), /toggled A/);
  assert.match(await ok('find', { tab, text: 'United States' }), /\[\d+\] text/);
  assert.match(await ok('find', { tab, text: 'series' }), /^2 /m);
  // The box or control around it, when that shows nothing else.
  assert.match(await ok('click', { tab, text: 'Save' }), /^Clicked button "Save"/);
  assert.match(await ok('find', { tab, text: 'Brand' }), /^1 element [\s\S]*\[\d+\] div#logo "Brand"/);
  assert.match(await ok('click', { tab, text: 'Brand' }), /^Clicked div "Brand"/);
  assert.match(await ok('click', { tab, text: 'More data' }), /^Clicked (text|link)/);
  assert.match(await ok('list_tabs'), /#more/);
  // By selector and text: also a group.
  assert.match(await ok('click', { tab, selector: 'svg text', text: 'Series B' }), /^Clicked text "Series B"/);
  assert.match(await ok('find', { tab, selector: 'svg g', text: 'Series A' }), /\[\d+\] g/);
  // A label and a heading with the same words: say so, what is no part of a picture first.
  assert.match(await fails('click', { tab, text: 'Total' }, 'ambiguous'), /h2 "Total" at [\s\S]*text "Total" at /);
  assert.match(await ok('wait_for', { tab, text: 'Total' }), /\[\d+\] h2 "Total" \(and 1 more place\)/);
  assert.match(content(await ok('find', { tab, text: 'Total' })), /^\[\d+\] h2 [^\n]*\n\[\d+\] text /);
  for (const text of ['Sales chart', 'Click to hide', 'Made with care', 'fill: red', 'Unseen label', 'Gone label']) {
    assert.match(await ok('find', { tab, text }), /^No visible element/, text);
  }
  // (By selector a <title> counts: it names the picture.)
  for (const text of ['Made with care', 'fill: red', 'Template label', 'Clip label', 'Unseen label', 'Gone label']) {
    assert.match(await ok('find', { tab, selector: 'svg, svg *', text }), /^No visible element/, `${text}, by selector`);
  }
  await close(tab);
});

test('a label in a picture does not take a click from a control that says the same', async () => {
  const chart = (label) => `<svg width="300" height="50" onclick="hits.push('chart')"><rect width="300" height="50" fill="silver"></rect><text x="10" y="30">${label}</text></svg>`;
  const tab = await open(page(`<script>window.hits = []</script><button onclick="hits.push('Delete')">delete</button>${chart('Delete')}
    <button style="text-transform:uppercase" onclick="hits.push('Archive')">Archive</button>${chart('Archive')}
    <button aria-label="rename" onclick="hits.push('Rename')">x</button>${chart('Rename')}<p>revenue</p>${chart('Revenue')}
    <a href="#export" onclick="hits.push('Export')">Export</a><iframe srcdoc="${chart('Export').replaceAll('"', '&quot;')}"></iframe>`, 'Labels'));
  const wanted = ['Delete', 'Archive', 'Rename', 'Export']; // in another case, by CSS, by name, in a frame
  for (const text of wanted) assert.match(await ok('click', { tab, text }), /^Clicked (button|link) /, text);
  assert.deepEqual(JSON.parse(content(await inPage(tab, 'hits'))), wanted);
  assert.match(content(await ok('find', { tab, text: 'Delete' })), /^\[\d+\] button [^\n]*\n\[\d+\] text /);
  // Neither is a control: the same upper and lower case does not decide which one is meant.
  assert.match(await fails('click', { tab, text: 'Revenue' }, 'ambiguous'), /p "revenue" at [\s\S]*text "Revenue" at /);
  await close(tab);
});

test('an icon button named only by its picture does not take a click from what says the same', async () => {
  const icon = (label) => `<button onclick="hits.push('icon')"><svg width="20" height="20" aria-label="${label}"><rect width="20" height="20"></rect></svg></button>`;
  const entry = (label) => `<div class="entry" style="cursor:pointer; width:100px">${label}</div>`; // clickable by script, as in many menus
  const tab = await open(page(`<script>window.hits = []</script>${icon('Delete')}${entry('Delete')}${icon('Close')}${entry('close')}${icon('Search')}<button onclick="hits.push('Search')">Search</button>
    <iframe srcdoc="${icon('Archive').replaceAll('"', '&quot;')}"></iframe>${entry('Archive')}${icon('Settings')}<h2>Settings</h2>${icon('Print')}
    <script>for (const e of document.querySelectorAll('.entry')) e.addEventListener('click', () => hits.push(e.textContent));</script>`, 'Icons'));
  for (const text of ['Delete', 'Close', 'Search', 'Archive']) await ok('click', { tab, text });
  assert.deepEqual(JSON.parse(content(await inPage(tab, 'hits'))), ['Delete', 'close', 'Search', 'Archive']);
  // Which one is meant isn't clear if the other is nothing to click.
  assert.match(await fails('click', { tab, text: 'Settings' }, 'ambiguous'), /h2 "Settings" at [\s\S]*button "Settings" at /);
  // Alone it is the one.
  assert.match(await ok('click', { tab, text: 'Print' }), /^Clicked button "Print"/);
  await close(tab);

  // A button that says so itself is as good as any other, whatever is in it.
  const own = await open(page(`<script>window.hits = []</script><button title="Delete" onclick="hits.push('own')"><span aria-label="bin"></span><span hidden>icon</span>&nbsp;</button>
    <button onclick="hits.push('other')">delete</button>`, 'Own title'));
  await ok('click', { tab: own, text: 'Delete' });
  assert.deepEqual(JSON.parse(content(await inPage(own, 'hits'))), ['own']);
  await close(own);
});

// ---- hidden things -----------------------------------------------------------------------------

const SCRIPT = '<script>const states = { ok: "Order confirmed" };</script>';

test('read_page with the selector of something hidden keeps the text and says that it is hidden', async () => {
  const tab = await open(page(`<h1>Shop</h1><div id="modal" style="display:none"><h2>Delete account?</h2><button>Yes</button></div>
    <div id="unseen" style="visibility:hidden"><p>Unseen</p><button>B</button></div><details><summary>More</summary><div id="closed">In details</div></details>
    <dialog id="dialog"><p>Closed dialog</p></dialog><script id="data" type="application/json">{"a":1}</script>
    <iframe id="frame" style="display:none" srcdoc="<p>Hidden frame</p>"></iframe>
    <div id="contents" style="display:contents"><p>Shown 1</p></div><div id="flat" style="height:0"><p>Shown 2</p></div><div id="faint" style="opacity:0">Shown 3</div>
    <div id="back" style="visibility:hidden"><p style="visibility:visible">Shown 4</p></div><div id="icon" style="visibility:hidden"><button style="visibility:visible">Shown 5</button></div><div id="empty"></div>
    <select id="select"><option id="option">Shown 6</option></select><div hidden><select><option id="gone">Gone</option></select></div>
    <img usemap="#map" width="50" height="50" alt=""><map name="map"><area id="area" href="#x" coords="0,0,50,50" alt="Corner"></map>`, 'Hidden'));
  const read = async (selector, mode = 'text') => content(await ok('read_page', { tab, selector, mode }));
  const note = 'this element is hidden';
  for (const [selector, text] of [['#modal', 'Delete account?'], ['#dialog', 'Closed dialog'], ['#data', '{"a":1}'], ['#frame', 'Hidden frame'], ['#gone', 'Gone']]) {
    const t = await read(selector);
    assert.ok(t.includes(`Selector: ${selector} (${note})\n`) && t.split('\n\n')[1].startsWith(text), t);
  }
  for (const selector of ['#unseen', '#closed']) {
    const t = await read(selector);
    assert.ok(t.includes(`Selector: ${selector} (${note})\n\n(`), t);
    assert.doesNotMatch(t, /canvas|screenshot/, 'the reason is known');
  }
  for (const selector of ['#modal', '#unseen', '#frame']) assert.match(await read(selector, 'interactive'), /\(no interactive elements found: this element is hidden\)/);
  // Not hidden: without a box of its own, without height, see-through, hidden but for its content,
  // in a closed dropdown, or just empty.
  for (const [selector, n] of [['#contents', 1], ['#flat', 2], ['#faint', 3], ['#back', 4], ['#icon', 5], ['#option', 6]]) {
    const t = await read(selector);
    assert.ok(t.endsWith(`Selector: ${selector}\n\nShown ${n}`), t);
  }
  assert.doesNotMatch(await read('#empty') + await read('#contents', 'interactive') + await read('h1') + await read('#area'), /hidden/);
  await close(tab);
});

test('a page that hides its body shows no text, and read_page and wait_for go by that', async () => {
  for (const css of ['body{display:none}', 'html{display:none}', 'body{visibility:hidden}']) {
    const tab = await open(page(`<style>${css}</style><p>Order confirmed</p><button>Go</button>${SCRIPT}`));
    const t = content(await ok('read_page', { tab }));
    assert.match(t, /\n\n\([^\n]*<body> is hidden[^\n]*\)$/, css);
    assert.doesNotMatch(t, /Order|const/);
    assert.match(await ok('read_page', { tab, mode: 'interactive' }), /\(no interactive elements found: [^\n]*<body> is hidden/);
    await fails('wait_for', { tab, text: 'Order confirmed', timeout_ms: 300 }, 'timeout');
    // Shown later: found then.
    await inPage(tab, "setTimeout(() => { document.querySelector('style').remove(); }, 300)");
    assert.match(await ok('wait_for', { tab, text: 'Order confirmed', timeout_ms: 5000 }), /^Found the text/);
    assert.match(content(await ok('read_page', { tab })), /\n\nOrder confirmed\n\nGo$/);
    await close(tab);
  }
  const tab = await open(page(`<p>Page</p><iframe srcdoc="<style>body{display:none}</style><p>Not ready</p>${SCRIPT.replaceAll('"', '&quot;')}"></iframe><iframe srcdoc="<p>Ready</p>"></iframe>`));
  const t = content(await ok('read_page', { tab }));
  assert.match(t, /──\n\(no visible text: its <body> is hidden\)\n\n── [^\n]* ──\nReady$/);
  await fails('wait_for', { tab, text: 'Not ready', timeout_ms: 300 }, 'timeout');
  await close(tab);
});

// ---- from_text, bodies only, names that are taken, PDFs in a page (0.12.0) ----------------------

test('read_page from_text starts at the first place with it, in all three modes, and says where the others are', async () => {
  const tab = await open(page(`<nav><a href="/x">Shared by all</a></nav><p>${'Before. '.repeat(400)}</p><h2>Results</h2><p id="n">共有<b>12</b>条</p>
    <ul><li>First hit</li><li>Second   hit<br>of&nbsp;two</li></ul><p>results again</p><button>Next page</button><button>Results per page</button><footer>${'Footer. '.repeat(400)}</footer>`));
  const read = (args) => ok('read_page', { tab, max_chars: 500, ...args });
  // The page's part of the answer, without title and address.
  const shown = (t) => content(t).replace(/^Title: .*\nURL: .*\n(?:Selector: .*\n)?(?:\d+ interactive .*\n)?(?:HTML of .*\n)?\n/, '');
  let t = await read({ from_text: 'Results' });
  assert.match(shown(t), /^Results\n\n共有12条\n\nFirst hit\nSecond hit\nof.two\n\nresults again/);
  const first = Number(/Showing characters (\d+)–/.exec(t)[1]);
  assert.match(t, /\nStarted at the place with "Results" \(the first of 2; the other one starts at offset (\d+)\)\. To go on, pass offset without from_text\.\nShowing characters /);
  const second = Number(/starts at offset (\d+)/.exec(t)[1]);
  assert.match(shown(await read({ offset: second })), /^Results per page/);
  // The offset is that of the whole text: going on from it gives the same.
  assert.equal(shown(await read({ offset: first })), shown(t));
  // White space of any kind and amount; capitals and white space at all only if there is no other.
  t = await read({ from_text: ' hit  of two ' });
  assert.match(shown(t), /^hit\nof.two/);
  assert.match(t, /\(the only one\)/);
  t = await read({ from_text: '共有 12 条' });
  assert.match(shown(t), /^共有12条/);
  assert.match(t, /with "共有 12 条", found by ignoring capitals and spaces \(the only one\)/);
  assert.match(shown(await read({ from_text: 'FIRST HIT' })), /^First hit/);
  // Within an element; and what looks like a pattern is text.
  assert.match(shown(await read({ from_text: 'hit', selector: 'ul' })), /^hit\nSecond hit/);
  assert.match(await fails('read_page', { tab, from_text: 'Resul.s' }, 'not_found'), /^"Resul\.s" is not in the text of the page \(all \d+ characters were searched, also ignoring capitals and spaces\)\. Check the words with a screenshot/);
  assert.match(await fails('read_page', { tab, from_text: 'Results', selector: '#n' }, 'not_found'), /is not in the text of "#n" \(all 5 characters/);
  // The list begins with a whole line, HTML at the place itself.
  t = await read({ from_text: 'page', mode: 'interactive' });
  assert.match(shown(t), /^\[\d+\] button "Next page"/);
  assert.match(t, /Started at the line with "page" \(the first of 2; the other one starts at offset \d+\)/);
  assert.match(shown(await read({ from_text: '<p id="n">', mode: 'html' })), /^<p id="n">共有<b>12<\/b>条<\/p>/);
  await inPage(tab, `document.body.insertAdjacentHTML('beforeend', '<iframe srcdoc="<p>framed</p>"></iframe><div id="sh"></div>'); document.querySelector('#sh').attachShadow({ mode: 'open' }).innerHTML = '<p>shaded</p>'; 1`);
  assert.match(await fails('read_page', { tab, from_text: 'shaded', mode: 'html' }, 'not_found'), /is not in the HTML of the page \(all .*\)\. \(The documents of 1 frame in it are not part of its HTML: .*\) \(Neither is the shadow DOM of 1 element: /);
  // One way to say where to start.
  assert.match(await fails('read_page', { tab, from_text: 'Results', offset: 5 }, 'bad_args'), /not both/);
  assert.match(await fails('read_page', { tab, from_text: ' \n ' }, 'bad_args'), /only white space/);
  assert.match(await fails('read_page', { tab, from_text: 'x'.repeat(201) }, 'bad_args'), /at most 200/);
  await close(tab);
});

test('read_page from_text: many places, none in what cctether itself says, and why there may be none', async () => {
  let tab = await open(page('<p>word</p>'.repeat(9)));
  assert.match(await ok('read_page', { tab, from_text: 'word' }), /the first of 9; the next ones start at offset \d+, \d+, \d+, \d+, \d+\)/);
  await close(tab);
  tab = await open(page('<img alt="" width="50" height="50">'));
  // "(no visible text. If a screenshot shows some …)" is not the page's.
  assert.match(await fails('read_page', { tab, from_text: 'visible' }, 'not_found'), /^"visible" is not in the text of the page \(no visible text\. If a screenshot shows some/);
  await close(tab);
  const other = base.replace('127.0.0.1', 'localhost');
  tab = await open(page(`<p>here</p><iframe src="${other}${new URL(page('<p>inside</p>')).pathname}"></iframe>`));
  assert.match(await fails('read_page', { tab, from_text: 'inside' }, 'not_found'), /One frame on the page can't be searched: another site's, or sandboxed/);
  await close(tab);
});

test('network_requests body: "only" gives both bodies, and neither headers nor cookies', async () => {
  routes.set('/answer', (req, res) => {
    req.resume();
    req.on('end', () => { res.setHeader('content-type', 'application/json'); res.setHeader('x-mark', 'HEADER_MARK'); res.setHeader('set-cookie', 'jar=COOKIE_MARK'); res.end('{"order":95}'); });
  });
  routes.set('/moved', (req, res) => { res.writeHead(302, { location: '/answer' }).end(); });
  const tab = await open(page('<p>x</p>'));
  await inPage(tab, `(async () => { await fetch('/answer?1', { method: 'POST', body: 'asked for this', headers: { 'x-sent': 'SENT_MARK' } }); await fetch('/moved'); return 1; })()`);
  const list = await until('network_requests', { tab, type: 'fetch' }, (t) => (t.match(/^#.*\/answer.* ms\)$/gm) ?? []).length === 2);
  const only = (re) => ok('network_requests', { tab, id: Number(/^#(\d+)/.exec(list.split('\n').find((l) => re.test(l)))[1]), body: 'only' });
  let t = await only(/answer\?1/);
  assert.match(content(t), /^#\d+ POST http:\S+\/answer\?1\nType: fetch · Status: 200 OK · MIME: application\/json · .*\n.*\n\nRequest body \(14 characters\):\nasked for this\nResponse body \(12 characters\):\n\{"order":95\}$/);
  assert.doesNotMatch(t, /HEADER_MARK|SENT_MARK|COOKIE_MARK|jar|x-mark|user-agent|Cookies sent/i);
  assert.match(t, /\nHeaders and cookies were left out \(body: "only"\)\. Addresses and bodies can contain secrets\.$/);
  t = await only(/\/moved/);
  assert.match(content(t), /\nRedirected to: http:\S+\/answer\n\nResponse body: none \(redirect to /);
  assert.match(await ok('network_requests', { tab, body: 'only' }), /`body` was ignored/);
  assert.match(await fails('network_requests', { tab, id: 1, body: 'none' }, 'bad_args'), /`body` must be one of: true, false, "only"/);
  await close(tab);
});

test('evaluate: a name that was there before says so and how to go on; one declared twice in the script does not', async () => {
  routes.set('/twice.js', (req, res) => { res.setHeader('content-type', 'text/javascript'); res.end('let a; let a;'); });
  const tab = await open(page('<script>const theirs = 1; var old = 1; window.ran = 0;</script>'));
  const run = (expression, world) => ok('evaluate', { tab, expression, ...(world && { world }) });
  const HINT = /^Nothing was run\.\n[\s\S]*Identifier '\w+' has already been declared[\s\S]*\nThat name was there before: .* Put the whole script in a block, \{ … \}/;
  await run('const mine = 1; mine');
  await run('const mine = 2; mine'); // the same way again is fine
  for (const script of ['window.ran++;\n\nlet mine = 3', 'window.ran++; var mine = 3', 'function mine() {}', 'let theirs = 2', 'const old = 2', 'await 1; class theirs {}']) {
    assert.match(await fails('evaluate', { tab, expression: script }, 'js_error'), HINT, script);
  }
  assert.equal(content(await run('window.ran')), '0', 'none of it ran');
  await run('const mine = 1', 'isolated');
  assert.match(await fails('evaluate', { tab, expression: 'let mine = 1', world: 'isolated' }, 'js_error'), HINT);
  // What the hint says works.
  assert.equal(content(await run('{ let mine = 4; const theirs = await 5; mine + theirs }')), '9');
  assert.equal(content(await run('(async () => { var mine = await 6; function theirs() { return mine; } return theirs(); })()')), '6');
  assert.equal(content(await run('mine + theirs')), '3', 'the ones from before are as they were');
  for (const script of ['window.ran++; const twice = 1; let twice = 2;', 'let a1 = 1, a1 = 2', 'window.ran++; eval("let b1; let b1")', 'throw new SyntaxError("Identifier \'x\' has already been declared")', '(() => { let c1; let c1; })()',
    'window.ran++; await Promise.reject(new SyntaxError("Identifier \'x\' has already been declared"))', 'window.ran++; Promise.reject(new SyntaxError("Identifier \'x\' has already been declared"))', 'window.ran++; (0, eval)("var mine = 1")',
    'window.ran++; await import("/twice.js")', 'window.ran++; await new Promise((_, no) => { window.addEventListener("error", (e) => no(e.error), { once: true }); setTimeout("let theirs = 5"); })']) {
    assert.match(await fails('evaluate', { tab, expression: script }, 'js_error'), /^The expression threw an error\.\n[\s\S]*<\/untrusted-page-content>$/, script);
  }
  await close(tab);
});

test('a PDF in a page is said to be one, in a frame, an <embed> or an <object>, of this site or another', async () => {
  const pdf = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 3000]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF';
  const send = (req, res) => { res.setHeader('content-type', 'application/pdf'); res.end(pdf); };
  for (const p of ['/doc.pdf', '/download']) routes.set(p, send);
  const other = base.replace('127.0.0.1', 'localhost');
  const SIZE = 'width="300" height="200"';
  const SEE = 'Take a screenshot to see it; to see more of it, scroll with a point \\(x, y\\) on it\\.';
  const SURE = `it shows a PDF, whose text cctether can't read, also not in a tab of its own\\. ${SEE} ──`;
  const GUESS = `it seems to be a PDF, whose text cctether can't read\\. ${SEE} If that shows an ordinary page after all, open_tab can open its address\\. ──`;
  const cases = [
    [`<iframe title="Bill" src="/download?id=1" ${SIZE}></iframe>`, `── frame "Bill" → /download\\?… \\(300×200\\): ${SURE}`],
    [`<iframe src="${other}/doc.pdf?key=SECRET" ${SIZE}></iframe>`, `── a frame → http://localhost:\\d+/doc\\.pdf\\?… \\(300×200\\): ${GUESS}`],
    [`<embed src="/doc.pdf" ${SIZE}>`, `── <embed> → /doc\\.pdf \\(300×200\\): ${GUESS}`],
    [`<embed src="${other}/download?key=SECRET" type="application/pdf" ${SIZE}>`, `── <embed> → http://localhost:\\d+/download\\?… \\(300×200\\): ${GUESS}`],
    [`<object data="/download" ${SIZE}><b>instead</b></object>`, `── <object> → /download \\(300×200\\): ${SURE}`],
    [`<object data="${other}/doc.pdf" ${SIZE}>instead</object>`, `── <object> → http://localhost:\\d+/doc\\.pdf \\(300×200\\): ${GUESS}`],
  ];
  const tabs = await Promise.all(cases.map(([html]) => open(page(`<p>words</p>${html}`))));
  await Promise.all(cases.map(async ([, line], i) => {
    const tab = tabs[i];
    const t = await until('read_page', { tab }, (x) => /PDF/.test(x));
    const sure = line.includes('it shows');
    assert.match(content(t), new RegExp(`\\nThere ${sure ? 'is' : 'seems to be'} a PDF in the page, whose text can't be read\\.\\n\\nwords\\n\\n${line}$`));
    assert.doesNotMatch(t, /SECRET|instead/);
    const left = new RegExp(`\\(${sure ? 'A PDF' : 'What seems to be a PDF'} on the page can't be searched`);
    // The same for the element itself, and what is looked for in it is not "not there".
    const tag = /^<(\w+)/.exec(cases[i][0])[1];
    assert.match(content(await ok('read_page', { tab, selector: tag })), new RegExp(`${line}$`));
    assert.match(await ok('find', { tab, text: 'nowhere' }), new RegExp(`${left.source}: take a screenshot to see it\\.\\)$`));
    assert.match(await fails('wait_for', { tab, text: 'nowhere', timeout_ms: 300 }, 'timeout'), left);
    assert.match(await fails('read_page', { tab, from_text: 'nowhere' }, 'not_found'), left);
    const named = await ok('find', { tab, selector: tag });
    assert.match(named, /(shows|seems to be) a PDF \(can't be searched\)/);
    assert.doesNotMatch(named, /SECRET/);
    for (const mode of ['html', 'interactive']) assert.match(await fails('read_page', { tab, mode, from_text: 'nowhere' }, 'not_found'), left, mode);
    // Where the text would go can't be checked: said, instead of typing blindly.
    assert.match(await fails('type', { tab, selector: tag, text: 'x' }, 'no_element'), /is a frame cctether can't see into \(another site's, sandboxed, or a PDF\)/);
    const list = await ok('read_page', { tab, mode: 'interactive' });
    assert.match(list, /There (is|seems to be) a PDF in the page, whose text can't be read: take a screenshot\./);
    if (tag === 'iframe') assert.match(list, /\[\d+\] iframe .*\((a|seems to be a) PDF: cctether can't read its text, take a screenshot\)/);
    // The wheel turns the PDF, not the page: whether it did can't be told.
    const box = JSON.parse(content(await inPage(tab, `(() => { const r = document.querySelector('${tag}').getBoundingClientRect(); return [r.x + 100, r.y + 100]; })()`)));
    assert.match(await ok('scroll', { tab, x: box[0], y: box[1], direction: 'down', amount: 50 }), /^cctether saw nothing scroll, but at .* it may have reacted\. Take a screenshot to see\./);
  }));
  await Promise.all(tabs.map(close));
});

test('what only looks like a PDF: a page at such an address, an <object> that shows what is inside it, a frame that went on', async () => {
  routes.set('/page.pdf', (req, res) => { res.setHeader('content-type', 'text/html'); res.end('<p>a page after all</p><button>Press</button>'); });
  const missing = '<object data="/missing.pdf" type="application/pdf" width="300" height="100">';
  const tab = await open(page(`<iframe src="/page.pdf"></iframe>${missing}plain words instead</object>${missing}<p>a paragraph instead</p></object><embed src="/doc.pdf" type="application/pdf" hidden>`));
  const t = content(await until('read_page', { tab }, (x) => /plain words/.test(x)));
  assert.match(t, /plain words instead[\s\S]*a paragraph instead[\s\S]*── a frame → \/page\.pdf \(\d+×\d+\) ──\na page after all/);
  assert.doesNotMatch(t, /a PDF/);
  assert.match(await ok('click', { tab, text: 'Press' }), /^Clicked button "Press" in a frame/);
  await close(tab);
});

test('PDFs in <embed> don\'t use up the frames that are read, and a tab that is a PDF says only that', async () => {
  const pdf = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF';
  routes.set('/small.pdf', (req, res) => { res.setHeader('content-type', 'application/pdf'); res.end(pdf); });
  let tab = await open(page(`${'<embed src="/small.pdf" type="application/pdf" width="40" height="30">'.repeat(22)}<iframe srcdoc="<p>the last one</p><button>Deep</button>"></iframe>`));
  const t = await ok('read_page', { tab });
  assert.match(t, /The text of 1 frame \(iframes\) follows .* There seem to be 22 PDFs in the page, whose text can't be read\.\n/);
  assert.match(content(t), /\nthe last one\n+Deep$/);
  assert.match(await ok('click', { tab, text: 'Deep' }), /^Clicked button "Deep" in a frame/);
  await close(tab);
  // A page can't pass for a PDF by saying what cctether says of one.
  tab = await open(page("(It is a PDF, whose text cctether can't read: take a screenshot to see it, and scroll to see more.)"));
  assert.match(await fails('read_page', { tab, from_text: 'nowhere' }, 'not_found'), /^"nowhere" is not in the text of the page/);
  await close(tab);
  tab = await open(`${base}/small.pdf`);
  for (const args of [{}, { mode: 'interactive' }, { mode: 'html' }, { from_text: 'cctether' }]) {
    const all = await ok('read_page', { tab, ...args });
    assert.match(content(all), /\n\n\(It is a PDF, whose text cctether can't read: take a screenshot to see it, and scroll to see more\.\)$/);
    assert.doesNotMatch(all, /in the page|Started at/);
  }
  await close(tab);
});

test('read_page from_text: what the page says comes before what cctether adds; the parts left out are named', async () => {
  let tab = await open(page(`<h2>Frame settings</h2><p>300 items</p>${Array.from({ length: 13 }, (_, i) => `<button>${i + 1}</button>`).join('')}<button>Delete "old report"</button><a href="/t">Terms &amp; Conditions</a>
    <iframe title="Bill" srcdoc="<p>inner words</p>" width="300" height="200"></iframe><p data-x="${'long '.repeat(80)}needle">last</p><script type="application/json">{"orderId":"A-991"}</script>`));
  const from = (from_text, args = {}) => ok('read_page', { tab, from_text, max_chars: 500, ...args });
  const begins = (t) => content(t).split('\n\n').slice(1).join('\n\n').split('\n')[0];
  assert.equal(begins(await from('frame')), 'Frame settings');
  assert.equal(begins(await from('300')), '300 items');
  assert.match(begins(await from('12', { mode: 'interactive' })), /^\[\d+\] button "12"/);
  // Nowhere in the page itself: the line that names the frame, from its beginning.
  let t = await from('"Bill"');
  assert.match(begins(t), /^── frame "Bill" → inline content \(srcdoc\) \(300×200\) ──$/);
  assert.match(t, /Started at the line with ".*Bill/);
  assert.match(begins(await from('[2] button', { mode: 'interactive' })), /^\[2\] button/);
  // As the page shows it, not as the list and the HTML write it.
  assert.match(begins(await from('Delete "old report"', { mode: 'interactive' })), /^\[\d+\] button "Delete \\"old report\\""/);
  assert.match(begins(await from('Terms & Conditions', { mode: 'html' })), /^Terms &amp; Conditions<\/a>/);
  for (const w of ['A-991', 'needle']) assert.match(await fails('read_page', { tab, mode: 'html', from_text: w }, 'not_found'), /\(Left out, so not searched: 1 inline <script> bodies, 1 long attribute values\. Use evaluate to look in them\.\)/);
  // What cctether puts in their place isn't the page's; its other words in the list only count if there is nothing else.
  for (const w of ['chars removed', '(406 chars)']) assert.match(await fails('read_page', { tab, mode: 'html', from_text: w }, 'not_found'), /is not in the HTML/);
  assert.match(await ok('read_page', { tab, mode: 'html' }), /\/\* \d+ chars removed \*\/[\s\S]*$/);
  await inPage(tab, `document.body.insertAdjacentHTML('beforeend', '<input type="password" aria-label="Pin" value="1234"><iframe sandbox srcdoc="x" width="90" height="60"></iframe><p>chars removed</p><button>button up</button>'); 1`);
  assert.match(begins(await from('chars removed', { mode: 'html' })), /^chars removed<\/p>/);
  for (const w of ['see inside', 'characters, hidden', 'back in the page', '(srcdoc)']) assert.match(await fails('read_page', { tab, mode: 'interactive', from_text: w }, 'not_found'), /is not in the list/, w);
  assert.match(begins(await from('button', { mode: 'interactive' })), /^\[\d+\] button "button up"/);
  assert.match(begins(await from('button "12"', { mode: 'interactive' })), /^\[\d+\] button "12"/);
  // A page library from before an update of the extension (the page is still the same one) doesn't say what is whose.
  await sw.evaluate(`(() => { const s = self.cctether.existingSession(${tab}); const lib = s.lib; s.lib = async function (...a) { const r = await lib.apply(this, a); if (a[0] === 'readText') { delete r.own; delete r.heads; } return r; }; })()`);
  assert.match(await fails('read_page', { tab, from_text: 'nowhere' }, 'not_found'), /^"nowhere" is not in the text of the page/);
  await close(tab);
  tab = await open(page(Array.from({ length: 23 }, (_, i) => `<iframe srcdoc="<button>Go ${i}</button>" width="80" height="40"></iframe>`).join('')));
  for (const mode of ['text', 'interactive']) assert.match(await fails('read_page', { tab, mode, from_text: 'Go 22' }, 'not_found'), /\(Only the first 20 frames were searched\.\)/, mode);
  assert.match(await fails('read_page', { tab, mode: 'html', from_text: 'nowhere' }, 'not_found'), /\(There are more than 20 frames; only the first 20 were looked at\.\)/);
  await close(tab);
});

test('a PDF that has not loaded in its frame yet, and one from a data: address, are not an empty frame', async () => {
  const pdf = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF';
  let send = null;
  routes.set('/slow.pdf', (req, res) => { send = () => { res.setHeader('content-type', 'application/pdf'); res.end(pdf); }; });
  let tab = await open(page('<p>words</p><iframe id="f" width="300" height="200"></iframe><iframe src="about:blank" width="50" height="50"></iframe>'));
  await inPage(tab, `document.querySelector('#f').src = '/slow.pdf'; 1`);
  let t = await until('read_page', { tab }, (x) => /slow\.pdf/.test(x));
  assert.match(content(t), /── a frame → \/slow\.pdf \(300×200\): nothing has loaded in it yet; it seems to be a PDF, whose text cctether can't read\. Scroll to it \(it may load only then\), and take a screenshot to see it\. ──\n\n── a frame → [^\n]* ──\n\(no visible text\)$/);
  assert.match(await fails('read_page', { tab, from_text: 'total' }, 'not_found'), /\(What seems to be a PDF on the page can't be searched/);
  assert.match(await ok('read_page', { tab, mode: 'interactive' }), /iframe [^\n]*\(seems to be a PDF that hasn't loaded yet\)/);
  for (let i = 0; !send && i < 200; i++) await sleep(25);
  send();
  // (Chrome ends the debugger session as the PDF loads, so a call at that moment may fail.)
  for (let i = 0; i < 50 && !/it shows a PDF/.test(t); i++) {
    await sleep(100);
    const r = await call('read_page', { tab });
    if (r.ok) t = r.r.content[0].text;
  }
  assert.match(content(t), /── a frame → \/slow\.pdf \(300×200\): it shows a PDF, /);
  await close(tab);
  const data = `data:application/pdf;base64,${Buffer.from(pdf).toString('base64')}`;
  tab = await open(page(`<iframe src="${data}" width="300" height="200"></iframe><embed src="${data}" width="300" height="200">`));
  t = await ok('read_page', { tab });
  assert.match(t, /There seem to be 2 PDFs in the page/);
  assert.equal(content(t).match(/→ a data: address \(300×200\): it seems to be a PDF, whose text cctether can't read\. Take a screenshot to see it; to see more of it, scroll with a point \(x, y\) on it\. ──/g).length, 2);
  await close(tab);
});
