// End-to-end tests for choosing the right element (SPEC §5.2): what a text names and what it is only a
// part of, selector + text, `row`, and refs of rows that the page uses again for other records.
// In doubt nothing must be clicked: a refusal costs one more call, a wrong click may delete something.
// Run: node --test test/e2e/choosing.test.mjs

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from './lib/chrome.js';
import { hideUrlLogins } from '../../server/src/logins.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const EXT = join(HERE, '..', '..', 'extension');
const EXT_ID = 'nfebjhhcnoilmfjacolkofphfekkjioh';
const js = JSON.stringify;
async function until(fn, what) {
  for (let i = 0; i < 100; i++, await sleep(50)) if (await fn()) return;
  throw new Error(`timed out waiting for ${what}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let browser;
let sw;
let server;
let base;
let tab;

// put() shows some markup; log has the id (data-c) of what got each trusted click.
const PAGE = `<!doctype html><title>Choosing</title><style>
  body { font: 14px/20px Arial, sans-serif; margin: 20px } button, a { font: inherit }
  .row { display: flex; gap: 4px } .far { gap: 24px } .apart { justify-content: space-between } .col { display: flex; flex-direction: column }
  .small { font-size: 12px; color: #777 } .big { font-weight: 700 } .card { display: block; width: 300px; border: 1px solid #aaa; padding: 8px; text-align: left; color: inherit }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap }
  .icon { font-family: 'My Material Icons'; display: inline-block; width: 24px; height: 24px; overflow: hidden }
  td, th { border: 1px solid #ccc; padding: 4px 8px }</style><div id="box"></div><script>
  window.log = [];
  document.addEventListener('click', (e) => { if (!e.isTrusted) return; e.preventDefault(); log.push(e.composedPath().find((n) => n.dataset?.c)?.dataset.c ?? e.target.localName); }, true);
  window.put = (html, shadow) => { log.length = 0; box.innerHTML = html; if (shadow) box.querySelector('x-b').attachShadow({ mode: 'open' }).innerHTML = shadow;
    return new Promise((r) => requestAnimationFrame(() => r(true))); };</script>`;

before(async () => {
  server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(PAGE);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await launchChrome({ extensions: [EXT] });
  sw = await browser.extensionWorker(EXT_ID);
});
after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  server?.close();
});

async function call(tool, args = {}) {
  const r = await sw.evaluate(`self.cctether.runTool(${js(tool)}, ${js({ tab, ...args })})
    .then((r) => ({ text: r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\\n') }), (e) => ({ code: e.code, text: e.message }))`);
  return { ok: !r.code, code: null, ...r };
}
async function ok(tool, args) {
  const r = await call(tool, args);
  assert.ok(r.ok, `${tool} ${js(args)} failed: ${r.code}: ${r.text}`);
  return r.text;
}
async function fails(tool, args, code) {
  const r = await call(tool, args);
  assert.ok(!r.ok, `${tool} ${js(args)} should fail, but: ${r.text}`);
  assert.equal(r.code, code, r.text);
  return r.text;
}
async function open() {
  tab = Number((await ok('open_tab', { tab: undefined, url: base })).match(/tab (\d+)/)[1]);
  await ok('resize_viewport', { width: 1000, height: 900 });
}
afterEach(async () => {
  if (tab) await sw.evaluate(`chrome.tabs.remove(${tab}).catch(() => {}).then(() => true)`);
  tab = null;
});
const inPage = async (expression) => JSON.parse((await ok('evaluate', { expression })).match(/<untrusted-page-content>\n([\s\S]*)\n<\/untrusted-page-content>/)[1]);
const put = (html, shadow) => inPage(`put(${js(html)}, ${js(shadow ?? null)})`);
const got = () => inPage('log.splice(0)');
/** When the page library's function fn has answered, the page runs `change` before anything else is done. */
const thenPage = (fn, change) => sw.evaluate(`(() => { const D = chrome.debugger; const real = (self.realSend ??= D.sendCommand); let done = false;
  D.sendCommand = async function (t, m, p) { const r = await real.call(D, t, m, p);
    if (!done && m === 'Runtime.callFunctionOn' && p.arguments?.[0]?.value === ${js(fn)}) { done = true; await real.call(D, t, 'Runtime.evaluate', { expression: ${js(change)} }); }
    return r; }; return true; })()`);
/** Change the page right before the page library is asked for this. */
const beforeAsking = (fn, change) => sw.evaluate(`(() => { const D = chrome.debugger; const real = (self.realSend ??= D.sendCommand);
  D.sendCommand = async function (t, m, p) {
    if (m === 'Runtime.callFunctionOn' && p.arguments?.[0]?.value === ${js(fn)}) await real.call(D, t, 'Runtime.evaluate', { expression: ${js(change)} });
    return real.call(D, t, m, p); }; return true; })()`);
const asReal = () => sw.evaluate('chrome.debugger.sendCommand = self.realSend ?? chrome.debugger.sendCommand, true');

/** Click in each of these pages: [what, html, args, the id that must get the click, or null: nothing may be clicked]. */
async function each(cases, shadow) {
  await open();
  const wrong = [];
  for (const [what, html, args, want] of cases) {
    await put(html, shadow?.[what]);
    const r = await call('click', args);
    const clicks = await got();
    if (js(clicks) !== js(want == null ? [] : [want]) || r.ok !== (want != null)) wrong.push(`${what}: ${js(args)} clicked ${js(clicks)}, not ${js(want)}: ${r.text}`);
  }
  assert.deepEqual(wrong, []);
}

const B = (inner, more = '') => `<button data-c="b" ${more}>${inner}</button>`;
const T = (text) => ({ text });

test('a text that is only a part of what a control says is not clicked', () => each([
  ['bold word', B('<b>Delete</b> snapshot'), T('Delete'), null],
  ['two spans', B('<span>Delete</span> <span>snapshot</span>'), T('snapshot'), null],
  ['two spans, set apart', B('<span>Delete</span><span>snapshot</span>', 'class="row far"'), T('Delete'), null],
  ['in a link', '<a data-c="a" href="#x"><b>Delete</b> snapshot</a>', T('Delete'), null],
  ['in a menu', '<div role="menu"><div role="menuitem" tabindex="-1" data-c="m"><span>Delete</span> <span>snapshot</span></div></div>', T('Delete'), null],
  ['in a <summary>', '<details><summary data-c="s"><b>Delete</b> snapshot</summary>x</details>', T('Delete'), null],
  ['in the label of a checkbox', '<label data-c="l"><input type="checkbox"> <b>Delete</b> snapshot too</label>', T('Delete'), null],
  ['a box with the hand cursor', '<div style="cursor:pointer" data-c="d"><b>Delete</b> snapshot</div>', T('Delete'), null],
  ['a box with onclick', '<div onclick="0" data-c="d"><b>Delete</b> snapshot</div>', T('Delete'), null],
  ['nothing that tells what takes the click, one line', '<div data-c="d"><b>Delete</b> snapshot</div>', T('Delete'), null],
  ['words of a component', '<x-b data-c="x"></x-b>', T('Delete'), null],
  ['drawn text beside other text', B('<svg width="60" height="20"><text y="15">Delete</text></svg> snapshot'), T('Delete'), null],
  ['Chinese', B('<b>删除</b>快照'), T('删除'), null],
  // Two lines can be one phrase, and what stands under an action can be what it is done to.
  ['two lines that look the same', B('<div>Delete old</div><div>snapshots</div>'), T('Delete old'), null],
  ['action over a small object', B('<div class="big">Delete</div><div class="small">all snapshots</div>'), T('Delete'), null],
  ['action over a bold object', B('<div class="small">Delete the disk</div><div class="big">disk-1</div>'), T('Delete the disk'), null],
  ['second line', B('<div class="big">Published app</div><div class="small">Route a hostname</div>'), T('Route a hostname'), null],
  ['a number set apart can be a version', B('<span>Delete version</span><span>12</span>', 'class="row far"'), T('Delete version'), null],
  ['broken by the browser', B('Delete old snapshots', 'style="width:90px"'), T('Delete old'), null],
  ['words for screen readers', B('<span>Delete it</span><span class="sr">and all its snapshots</span>'), T('Delete it'), null],
  ['the name of an icon', B('<span class="icon">delete</span> <span>Discard draft</span>'), T('delete'), null],
  ['a sentence', '<a data-c="a" href="#x"><h3>Blue mug</h3><p>Do not <b>Delete</b> this</p></a>', T('Delete'), null],
  ['a cell that is not the first of a row that takes the click', '<table><tr onclick="0" data-c="r"><td>disk-1</td><td>New</td></tr></table>', T('New'), null],
  // Seen by three agents that tried to make it click the wrong thing.
  ['a list of fonts that ends in one for symbols', `<div style="font-family:Arial,'Segoe UI Symbol'">${B('Delete <b>production</b>')}</div>`, T('Delete'), null],
  ['one Japanese word over an object', B('<div class="big">削除する</div><div class="small">すべてのスナップショット</div>'), T('削除する'), null],
  ['a link that goes nowhere is a button', '<a data-c="a" class="card" href="#"><div class="big">Delete</div><div class="small">All snapshots of this disk</div></a>', T('Delete'), null],
  ['a command beside what it is for', '<div role="listbox"><div role="option" data-c="o" class="row apart"><span>Delete</span><span>Acme project</span></div></div>', T('Delete'), null],
  ['a word that takes the focus', B('<span tabindex="0">Delete</span> <span>snapshot</span>'), T('Delete'), null],
  ['a box that takes the focus', '<div tabindex="0" data-c="d"><div class="big">Delete</div><div class="small">snapshot</div></div>', T('Delete'), null],
  ['a link goes on with the label', '<label data-c="l"><input type="checkbox"> Delete <a href="#s">all snapshots</a></label>', T('Delete'), null],
  ['a line in a card that takes the click', '<div class="card" style="cursor:pointer" data-c="d"><h3>Pro plan</h3><ul><li>Unlimited snapshots</li><li>Delete protection</li></ul></div>', T('Delete protection'), null],
  ['grey words that lead to a name', B('<div style="color:#888">Move to</div><div>Trash folder</div>'), T('Move to'), null],
  ['an object that is written as a key', B('<b>Delete</b> <kbd>disk-1</kbd>'), T('Delete'), null],
  ['drawn text in two lines', '<svg width="200" height="60"><a href="#x" data-c="a"><text y="20"><tspan x="5">Delete</tspan><tspan x="5" dy="18">production</tspan></text></a></svg>', T('Delete'), null],
  ['an icon, by its own selector', B('<i title="Delete" style="display:inline-block;width:16px;height:16px;background:#888"></i> snapshot'), { selector: 'button i', text: 'Delete' }, null],
  ['the first of two lines of a link that is only a word of it', '<a data-c="a" class="card" href="#x"><div class="big">Datadog</div><div class="small">Monitoring</div></a>', T('Monitoring'), null],
  // Beside a control that says it as a part, a heading is not what was meant for certain.
  ['a heading and a control with more words', `<h2 data-c="h">Delete</h2>${B('<b>Delete</b> snapshot')}`, T('Delete'), null],
  ['a big card of that title and a button with these words', `<a data-c="card" class="card" href="#x"><div class="big">Containers</div><div class="small">Any language</div></a>${B('<span>Containers</span> <span>pricing</span>')}`, T('Containers'), null],
  ['words in an element that is no box', B('<b>Delete</b> <span style="display:contents">production</span>'), T('Delete'), null],
  ['a drawing, by its selector', '<svg width="240" height="60"><g data-c="g" onclick="1"><text x="5" y="20">Delete</text><text x="5" y="45">production</text></g></svg>', { selector: 'svg text', text: 'Delete' }, null],
  ['a drawing, in pieces', '<svg width="240" height="60"><g data-c="g" onclick="1"><text x="5" y="20"><tspan>Delete</tspan> <tspan>production</tspan></text></g></svg>', { selector: 'svg tspan', text: 'Delete' }, null],
], { 'words of a component': '<button><span>Delete</span> <span>snapshot</span></button>' }));

test('the title of a big button names it, and so does all that a control says', () => each([
  ['title and description', B('<div class="big">Published app</div><div class="small">Route a hostname to a service</div>'), T('Published app'), 'b'],
  ['a bare title', B('Private network<div class="small">Route an address range</div>'), T('Private network'), 'b'],
  ['a bare title before <br>', B('Private network<br><small>Route an address range</small>'), T('Private network'), 'b'],
  ['spans in a column', B('<span class="big">Published app</span><span class="small">Route</span>', 'class="col"'), T('published APP'), 'b'],
  ['a title in two spans', B('<div class="big"><span>Delete</span> <span>snapshot</span></div><div class="small">Cannot be undone</div>'), T('Delete snapshot'), 'b'],
  ['only the colour differs', B('<div>Delete account</div><div style="color:#888">Cannot be undone</div>'), T('Delete account'), 'b'],
  ['Chinese title', B('<div class="big">发布应用</div><div class="small">把域名指到一个服务</div>'), T('发布应用'), 'b'],
  ['one word, but it only chooses', '<div role="listbox"><div role="option" data-c="o"><div>Editor</div><div class="small">Can edit everything</div></div></div>', T('Editor'), 'o'],
  ['a card to choose, with a price', '<label data-c="l" class="card"><input type="radio" class="sr"><div class="row apart"><span class="big">Pro</span><span>$20</span></div><div class="small">For teams</div></label>', T('Pro'), 'l'],
  ['a link with a count', '<a data-c="a" href="#x" class="row apart" style="width:200px"><span>Inbox</span><span>12</span></a>', T('Inbox'), 'a'],
  ['a card that is a link', '<a data-c="a" class="card" href="#x"><h3>Blue mug</h3><p class="small">Holds tea</p></a>', T('Blue mug'), 'a'],
  ['shortcut', '<div role="menu"><div role="menuitem" data-c="m" class="row apart"><span>Copy</span><kbd>⌘C</kbd></div></div>', T('Copy'), 'm'],
  ['icon', B('<span class="icon">add</span><span>Create</span>', 'class="row"'), T('Create'), 'b'],
  ['text that is not shown yet', B('<div>Save</div><div style="opacity:0">Saving, please wait</div>'), T('Save'), 'b'],
  ['one text in the place of the other', B('<span style="display:block">Continue</span><span style="display:block" aria-hidden="true">Continue</span>', 'style="height:22px;overflow:hidden"'), T('Continue'), 'b'],
  ['the row that takes the click, by its first cell', '<table><tr onclick="0" data-c="r"><td><input type="checkbox"></td><td>disk-1</td><td>ready</td></tr></table>', T('disk-1'), 'r'],
  ['a plain cell', '<table><tr data-c="r"><td>disk-1</td><td>New</td></tr></table>', T('New'), 'r'],
  ['a control of just that name wins', `<button data-c="right">Delete</button>${B('<b>Delete</b> snapshot')}`, T('Delete'), 'right'],
  ['a link in a sentence', '<p>Never <a data-c="a" href="#x">Delete</a> a snapshot</p>', T('Delete'), 'a'],
  ['words beside each other that nothing joins', '<div class="row far"><div data-c="o">Overview</div><div data-c="s">Settings</div></div>', T('Settings'), 's'],
  ['named by aria-label', B('Delete', 'aria-label="Delete snapshot-1"'), T('Delete snapshot-1'), 'b'],
  // What only goes somewhere: its first line, its heading or its strongest line.
  ['a small line over a bigger one', '<a data-c="a" class="card" href="#x"><div class="small">KAFKA-21569</div><div>Cache drops tasks</div></a>', T('KAFKA-21569'), 'a'],
  ['a heading under a date', '<a data-c="a" class="card" href="#x"><div class="small">23 December</div><h3>How we built search</h3></a>', T('How we built search'), 'a'],
  ['a name after its initials', '<a data-c="a" class="row far" href="#x"><span>AB</span><span>Anna Berg</span></a>', T('Anna Berg'), 'a'],
  ['a big number over a name', '<a data-c="a" class="card" href="#x"><div style="font-size:30px;line-height:34px">42</div><div>Orders</div></a>', T('Orders'), 'a'],
  ['a badge', '<a data-c="a" href="#x">Inbox <span style="display:inline-block;margin-left:8px">12</span></a>', T('Inbox'), 'a'],
  ['a share', '<a data-c="a" href="#x">Go <span>96.2%</span></a>', T('Go'), 'a'],
  ['an author and a time', '<a data-c="a" href="#x"><span>Ann</span><span> · 2 days ago</span></a>', T('Ann'), 'a'],
  ['words for screen readers in a link', '<a data-c="a" href="#x"><span>Documentation</span><span class="sr">(opens in a new tab)</span></a>', T('Documentation'), 'a'],
  ['a tab, and the word in a sentence', '<p>is:issue state:<span>open</span></p><a data-c="a" href="#x" class="row far"><div>Open</div><span>78</span></a>', T('Open'), 'a'],
  // What takes the click, and what names it.
  ['a button in capitals, and a card of that title', `<a data-c="card" class="card" href="#x">Create bucket<div class="small">Read the guide</div></a>${B('Create bucket', 'style="text-transform:uppercase"')}`, T('Create bucket'), 'b'],
  ['an answer that is folded up', '<div style="cursor:pointer" data-c="d"><div>How does billing work?</div><div style="max-height:0;overflow:hidden">You pay at the end.</div></div>', T('How does billing work?'), 'd'],
  ['an entry of a menu in a box with the hand cursor', '<div style="cursor:pointer"><div>Gender</div><div style="cursor:auto"><div style="cursor:pointer" data-c="m">Male</div><div style="cursor:pointer" data-c="f">Female</div></div></div>', T('Female'), 'f'],
  ['an entry with entries in it', '<ul><li style="cursor:pointer" data-c="p"><span>Products</span><ul><li>Shoes</li><li>Bags</li></ul></li></ul>', T('Products'), 'p'],
  ['the row that takes the click, after a number', '<table><tr style="cursor:pointer" data-c="r"><th>1</th><td>Mark</td><td>x</td></tr></table>', T('Mark'), 'r'],
  ['a key without a sign', '<div role="menu"><div role="menuitem" data-c="m" class="row apart"><span>Rename</span><span>F2</span></div></div>', T('Rename'), 'm'],
  ['a pager with the name on the entry', '<ul><li title="Next Page" tabindex="0" data-c="n"><button tabindex="-1"><svg width="10" height="10"><rect width="10" height="10"/></svg></button></li></ul>', T('Next Page'), 'n'],
  ['a picture with a title', B('<svg width="20" height="20"><title>Archive</title><rect width="20" height="20"/></svg>'), T('Archive'), 'b'],
]));

const dialog = (inner, more = '') => `<button data-c="outside">Delete</button><div role="dialog" ${more} style="border:1px solid;padding:10px;width:400px">${inner}</div>`;
const IN = '[role=dialog]';
const tr = (cells, more = '') => `<tr ${more}>${cells.map((c) => `<td>${c}</td>`).join('')}</tr>`;
const table = (...rows) => `<table>${rows.join('')}</table>`;
const edit = (id, name = 'Edit') => `<button data-c="${id}">${name}</button>`;

test('selector + text: looked for in what the selector finds, and never pressed in the middle of that', () => each([
  ['a button in a dialog', dialog(`Sure? ${edit('in', 'Delete')}`), { selector: IN, text: 'Delete' }, 'in'],
  ['a dialog labelled like its button', dialog(`Sure? ${edit('in', 'Delete')}`, 'aria-label="Delete"'), { selector: IN, text: 'Delete' }, 'in'],
  ['a dialog that takes the focus, labelled so, without such a button', dialog(`<p>Sure?</p>${edit('no', 'Cancel')}`, 'aria-label="Delete" tabindex="0"'), { selector: IN, text: 'Delete' }, null],
  ['a big button in a dialog', dialog(B('Private network<div class="small">Route a range</div>')), { selector: IN, text: 'Private network' }, 'b'],
  ['only a part, in a dialog', dialog(B('<b>Delete</b> snapshot')), { selector: IN, text: 'Delete' }, null],
  ['the part itself', B('<b>Delete</b> snapshot'), { selector: 'b', text: 'Delete' }, null],
  ['the button itself', dialog(edit('in', 'Delete')), { selector: '[role=dialog] button', text: 'Delete' }, 'in'],
  ['a page that is all one button', `<main style="height:300px">${edit('in', 'Create')}</main>`, { selector: 'main', text: 'Create' }, 'in'],
  ['one row', table(tr(['disk-1', edit('e1')], 'id="r1"'), tr(['disk-2', edit('e2')], 'id="r2"')), { selector: '#r2', text: 'Edit' }, 'e2'],
  ['rows', table(tr(['disk-1', edit('e1')]), tr(['disk-2', edit('e2')])), { selector: 'tr', text: 'Edit' }, null],
  ['rows, and only one shows the button', table(tr(['disk-1', '']), tr(['disk-2', edit('e2', 'Delete')])), { selector: 'tr', text: 'Delete' }, null],
  ['cards, and only one shows the button', `<div class="card">Tea ${edit('b1', 'Buy')}</div><div class="card">Milk</div>`, { selector: '.card', text: 'Buy' }, null],
  ['a control with another one in it', `<div role="button" tabindex="0" data-c="c" class="card"><h3>Report</h3>${edit('del', 'Delete')}</div>`, { selector: '[role=button]', text: 'Delete' }, 'del'],
  ['an entry that says nothing else', '<ul><li data-c="l1">Copy</li><li data-c="l2">Delete</li></ul>', { selector: 'li', text: 'Delete' }, 'l2'],
  ['an entry in an entry', '<ul><li>Posts<ul><li>All Posts</li><li data-c="n">Add New</li></ul></li><li>Media</li></ul>', { selector: 'li', text: 'Add New' }, 'n'],
  ['a widget with only a name', '<div class="w" data-c="w" aria-label="Save" style="width:40px;height:20px;background:#ccc"></div>', { selector: '.w', text: 'Save' }, 'w'],
]));

const R = (row, text = 'Edit') => ({ text, row });
const disks = table(tr(['disk-1', 'asia', `${edit('e1')} ${edit('d1', 'Delete')}`]), tr(['disk-10', 'asia', `${edit('e10')} ${edit('d10', 'Delete')}`]), tr(['disk-2', 'europe', '']));
const grid = (left, right) => `<div role="grid"><div style="display:flex"><div>${left}</div><div>${right}</div></div></div>`;
const part = (id, cell, key = 'row-id') => `<div role="row" ${key}="${id}" style="height:30px"><div role="gridcell">${cell}</div></div>`;

test('row: the one in the row that has this as all of a cell or line', () => each([
  ['a table', disks, R('disk-1'), 'e1'],
  ['another action', disks, R('DISK-10', 'Delete'), 'd10'],
  ['with a selector only', disks, { selector: 'button:last-child', row: 'disk-10' }, 'd10'],
  ['with a selector and a text', disks, { selector: 'tr', text: 'Edit', row: 'disk-10' }, 'e10'],
  ['icons', table(tr(['a.txt', '<button data-c="x1" aria-label="Edit">✎</button>']), tr(['b.txt', '<button data-c="x2" aria-label="Edit">✎</button>'])), R('b.txt'), 'x2'],
  ['a name that is a link, over other lines', table(tr(['<div><a href="#1">disk-1</a></div><small>asia</small>', edit('e1')]), tr(['<div><a href="#2">disk-2</a></div><small>asia</small>', edit('e2')])), R('disk-2'), 'e2'],
  ['a name that is a button', table(tr(['<button>disk-1</button>', edit('e1')]), tr(['<button>disk-2</button>', edit('e2')])), R('disk-2'), 'e2'],
  ['a name in a field', table(tr(['<input value="KEY_A">', edit('e1')]), tr(['<input value="KEY_B">', edit('e2')])), R('KEY_B'), 'e2'],
  ['a list', `<ul><li>Milk ${edit('m')}</li><li>Eggs ${edit('g')}</li></ul>`, R('Eggs'), 'g'],
  ['articles', `<article><h3>Tea</h3><p>Green</p>${edit('t', 'Buy')}</article><article><h3>Milk</h3><p>Fresh</p>${edit('m', 'Buy')}</article>`, R('Milk', 'Buy'), 'm'],
  ['a list of actions in a row', table(...[1, 2].map((i) => tr([`disk-${i}`, `<ul><li>${edit(`e${i}`)}</li><li>${edit(`d${i}`, 'Delete')}</li></ul>`]))), R('disk-2', 'Delete'), 'd2'],
  ['a radio in the row', table(tr(['Pay', '<label><input type="radio" name="p" data-c="y1">Yes</label>']), tr(['Tax', '<label><input type="radio" name="t" data-c="y2">Yes</label>'])), R('Tax', 'Yes'), 'y2'],
  ['columns that stay in place', grid(part('a', 'disk-1') + part('b', 'disk-2'), part('a', edit('e1')) + part('b', edit('e2'))), R('disk-2'), 'e2'],
  ['the only row, under the heads of the columns', `<table><thead><tr><th>Name</th><th></th></tr></thead><tbody>${tr(['disk-1', `${edit('e1')} ${edit('d1', 'Delete')}`])}</tbody></table>`, R('disk-1'), 'e1'],
  ['actions that are links', table(...[1, 2].map((i) => tr([`disk-${i}`, `<a href="#e" data-c="e${i}">Edit</a> | <a href="#d" data-c="d${i}">Delete</a>`]))), R('disk-2', 'Delete'), 'd2'],
  ['a list with one action', table(...[1, 2].map((i) => tr([`disk-${i}`, `<ul><li><a href="#e" data-c="e${i}">Edit</a></li></ul>`]))), R('disk-2'), 'e2'],
  ['a tag in a list of its own', table(...['prod', 'test'].map((t, i) => tr([`disk-${i}<ul><li><a href="#t">${t}</a></li></ul>`, edit(`e${i}`)]))), R('test'), 'e1'],
  ['a switch that is pressed by its label', table(...[1, 2].map((i) => tr([`disk-${i}`, `<input type="checkbox" id="c${i}" style="position:absolute;opacity:0;z-index:-1"><label for="c${i}" data-c="l${i}">Enabled</label>`]))).replaceAll('<label', '<label onclick="event.preventDefault()"'), R('disk-2', 'Enabled'), 'l2'],
  ['the search box says it too', `<input type="search" value="disk-1">${disks}`, R('disk-1'), 'e1'],
  ['a price beside the button', `<ul>${['Tea', 'Milk'].map((n) => `<li><h3>${n}</h3><div><span>£5</span> ${edit(n, 'Buy')}</div></li>`).join('')}</ul>`, R('Milk', 'Buy'), 'Milk'],
  ['the link that has the name itself', table(tr(['<a href="#1" data-c="a1">disk-1</a>', 'x']), tr(['<a href="#2" data-c="a2">disk-2</a>', 'y'])), { selector: 'a', row: 'disk-2' }, 'a2'],
  ['in a component', '<x-b></x-b>', R('disk-2'), 'e2'],
  ['the search box shows it too', `<input type="search" aria-label="Search" value="disk-1">${disks}`, R('disk-1'), 'e1'],
  ['a field that says it is for searching', `<input placeholder="Filter disks" value="disk-1">${disks}`, R('disk-1'), 'e1'],
  ['a field with a name for it and a hint', `<input aria-label="Project" placeholder="Filter projects" value="disk-1">${disks}`, R('disk-1'), 'e1'],
  ['how many, beside the button', table(tr(['Tea', `<input type="number" value="2"> ${edit('x', 'Remove')}`]), tr(['Milk', `<input type="number" value="1"> ${edit('y', 'Remove')}`])), R('Tea', 'Remove'), 'x'],
  ['by its own name, with a selector', table(tr([edit('b1', 'disk-1')]), tr([edit('b2', 'disk-2')])), { selector: 'button', row: 'disk-1' }, 'b1'],
  ['a button that says something else while it is pressed', `<style>.p, button:active .n { display: none } button:active .p { display: inline }</style>${table(tr(['disk-1', '<button data-c="x"><span class="n">Save</span><span class="p">Saving</span></button>']))}`, R('disk-1', 'Save'), 'x'],
  ['a button that shrinks while it is pressed, in a row that hides its name', `<style>button:active { transform: scale(.9) } tr:focus-within .n { visibility: hidden }</style>${table(tr(['<span class="n">disk-1</span>', edit('x')]))}`, R('disk-1'), 'x'],
  ['a name with the letters that were searched for marked', table(tr(['<mark>disk</mark>-1', edit('x')]), tr(['<mark>disk</mark>-2', edit('y')])), R('disk-1'), 'x'],
  ['first and last name, each in its own element', table(tr(['<span>John</span> <span>Smith</span>', edit('x')]), tr(['<span>John</span> <span>Brown</span>', edit('y')])), R('John Smith'), 'x'],
  ['a name with the button right after it', `<ul><li>Milk${edit('x')}</li><li>Tea${edit('y')}</li></ul>`, R('Milk'), 'x'],
  ['beside a field for how many', table(...['Tea', 'Milk'].map((n, i) => tr([n, `<button data-c="m${i}">-</button><input name="items[${i}][qty]" value="${i + 1}" size="2"><button data-c="p${i}">+</button>`]))), R('Milk', '+'), 'p1'],
  ['the same on a card, as a choice', `<ul>${['Tea', 'Milk'].map((n, i) => `<li><h3>${n}</h3><div><select class="cartQuantityInput"><option>${i + 1}</option></select> ${edit(n, 'Delete')}</div></li>`).join('')}</ul>`, R('Milk', 'Delete'), 'Milk'],
], { 'in a component': table(tr(['disk-1', edit('e1')]), tr(['disk-2', edit('e2')])) }));

test('row: refused when anything is unclear', () => each([
  ['the row has no such button', disks, R('disk-2'), null],
  ['only a part of a cell', disks, R('disk'), null],
  ['only a longer name is there', table(tr(['disk-10', edit('e10')])), R('disk-1'), null],
  ['a cell that several rows have', disks, R('asia'), null],
  ['a name in pieces', table(tr(['<mark>disk-1</mark>0', edit('e10')])), R('disk-1'), null],
  ['pieces side by side', table(tr(['<div style="display:flex"><span>disk-1</span><span>0</span></div>', edit('e10')])), R('disk-1'), null],
  ['a button goes on with the name', table(tr(['disk-1<button style="margin:0;padding:0;border:0">0</button>', edit('e10')])), R('disk-1'), null],
  ['the same name elsewhere', `<nav><ul><li>disk-1</li></ul></nav>${disks}`, R('disk-1'), null],
  ['two in the row', table(tr(['disk-1', edit('e1'), edit('e2')])), R('disk-1'), null],
  ['two tables side by side', `<div class="row"><table><tr style="height:40px"><td>disk-1</td></tr></table><table><tr style="height:40px"><td>${edit('x')}</td></tr></table></div>`, R('disk-1'), null],
  ['parts with other numbers', grid(part('a', 'disk-1'), part('b', edit('x'))), R('disk-1'), null],
  ['parts that differ in another number', `<div role="grid"><div style="display:flex"><div role="row" row-id="a" aria-rowindex="1" style="height:30px">disk-1</div><div role="row" row-id="a" aria-rowindex="2" style="height:30px">${edit('x')}</div></div></div>`, R('disk-1'), null],
  ['a row in between', `<article><h2>Production</h2><ul><li>${edit('x')}</li></ul></article>`, R('Production'), null],
  ['a table in between', table(tr(['Production', table(tr([edit('x')]))])), R('Production'), null],
  ['a cell with words of its own', table(tr(['11', `12 ${edit('x')}`])), R('11'), null],
  ['a column of a board', `<ul class="row"><li><h3>To do</h3><div><div>Fix it</div>${edit('x')}</div></li></ul>`, R('To do'), null],
  ['a picture is what the button is for', `<ul><li><h3>To do</h3><div><img width="60" height="40" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">${edit('x')}</div></li></ul>`, R('To do'), null],
  ['another heading in between', `<article><h2>Plan</h2><h3>Billing</h3>${edit('x')}</article>`, R('Plan'), null],
  ['not the first line of an entry', `<ul><li><div>Milk</div><div>today</div>${edit('x')}</li></ul>`, R('today'), null],
  ['a cell over two rows', `<table><tr><td rowspan="2">disk-1</td><td>a</td><td>${edit('x')}</td></tr><tr><td>b</td><td>${edit('y')}</td></tr></table>`, R('disk-1'), null],
  ['the whole page in one cell', table(tr([`<h2>Domains</h2><p>none</p>${edit('x')}<h2>Triggers</h2><p>some</p>`])), R('Triggers'), null],
  ['blocks that are no row', `<div class="card">disk-1 ${edit('x')}</div><div class="card">disk-2 ${edit('y')}</div>`, R('disk-1'), null],
  ['a password', table(tr(['<input type="password" value="hunter2">', edit('x')])), R('hunter2'), null],
  ['only a part of the button', table(tr(['disk-1', B('<b>Edit</b> all disks')])), R('disk-1'), null],
  ['the button of an attachment', `<ul><li><div>Bob</div><p>see this</p><div><button>report.pdf</button> ${edit('x', 'Delete')}</div></li><li>Ann</li></ul>`, R('Bob', 'Delete'), null],
  ['a linked picture is what the button is for', `<ul><li>Album<div><a href="#p"><img width="80" height="60" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></a>${edit('x', 'Delete')}</div></li></ul>`, R('Album', 'Delete'), null],
  ['beside another line', `<ul><li>Domains<br>example.com ${edit('x', 'Remove')}</li></ul>`, R('Domains', 'Remove'), null],
  ['beside another line of a grid', `<ul><li style="display:grid;grid-template-columns:120px 80px"><b>Disks</b><span></span><span>disk-1</span>${edit('x')}</li></ul>`, R('Disks'), null],
  ['a timetable', table(tr(['09:00', 'Yoga', edit('x', 'Book')]), tr(['10:00', edit('y', 'Book'), 'Pilates'])), R('Yoga', 'Book'), null],
  ['a cell that says it is as high as two rows', `<div role="grid"><div role="row" class="row"><div role="gridcell" aria-rowspan="2">server-1</div><div role="gridcell">a</div><div role="gridcell">${edit('x')}</div></div></div>`, R('server-1'), null],
  ['a list of choices shows it too', table(tr(['Alice', '<select><option>Admin</option></select>', edit('x')]), tr(['Bob', 'Admin', edit('y')])), R('Admin'), null],
  ['with a selector that finds the names too', table(tr(['<a href="#1" data-c="a1">disk-1</a>', 'none']), tr(['<a href="#2" data-c="a2">snap</a>', 'disk-1'])), { selector: 'a', row: 'disk-1' }, null],
  ['first and last name', table(tr(['<div style="display:flex;gap:8px"><span>John</span><span>Smith</span></div>', edit('x')])), R('John'), null],
  ['a choice of something else beside it', table(tr(['production', `<select><option>staging</option></select> ${edit('x', 'Delete')}`]), tr(['dev', `<select><option>backup</option></select> ${edit('y', 'Delete')}`])), R('production', 'Delete'), null],
  ['the same, with a selector', table(tr(['production', `<select><option>staging</option></select> ${edit('x', 'Delete')}`]), tr(['dev', `<select><option>backup</option></select> ${edit('y', 'Delete')}`])), { selector: 'button', row: 'production' }, null],
  ['a field outside shows it too', `<label>Current project <input value="production"></label>${table(tr(['production', edit('x')]), tr(['staging', edit('y')]))}`, R('production'), null],
  ['a cell over all rows', `<table><tr><td rowspan="0">Project A</td><td>disk-1</td><td>${edit('x')}</td></tr><tr><td>disk-2</td><td>${edit('y')}</td></tr></table>`, R('Project A'), null],
  ['a cell over two columns before it', `<table><tr><td>Ann</td><td>${edit('x')}</td><td>Bob</td></tr><tr><td colspan="2">Eve</td><td>Joe</td></tr><tr><td>Kim</td><td>Lee</td><td></td></tr></table>`, R('Ann'), null],
  ['a name in an element that is no box', table(tr(['<b>disk-1</b><span style="display:contents">0</span>', edit('x')])), R('disk-1'), null],
  ['a choice beside it that is a number', table(tr(['Order A', `<select><option>1024</option></select> ${edit('x', 'Delete')}`]), tr(['Order B', `<select><option>2048</option></select> ${edit('y', 'Delete')}`])), R('Order A', 'Delete'), null],
  ['one of several choices shows it too', table(tr(['Alice', '<select multiple><option selected>Admin</option><option selected>Editor</option></select>', edit('x')]), tr(['Bob', 'Admin', edit('y')])), R('Admin'), null],
  ['a field that only sounds like searching', `<input aria-label="Research project" value="production">${table(tr(['production', edit('x')]), tr(['staging', edit('y')]))}`, R('production'), null],
  ['a button over two columns', `<table><tr><td>Yoga</td><td colspan="2">${edit('x', 'Book')}</td></tr><tr><td>Other</td><td></td><td>Pilates</td></tr></table>`, R('Yoga', 'Book'), null],
  ['a cell that says it goes on to the end', `<div role="grid"><div role="row" class="row"><div role="gridcell" aria-rowspan="0">server-1</div><div role="gridcell">a</div><div role="gridcell">${edit('x')}</div></div></div>`, R('server-1'), null],
  ['a choice in a list entry that is a number', `<ul>${['A', 'B'].map((x, i) => `<li><h3>Order ${x}</h3><div><select><option>${1024 * (i + 1)}</option></select> ${edit(x, 'Delete')}</div></li>`).join('')}</ul>`, R('Order A', 'Delete'), null],
]));

test('row: what is said, also by hover and find, and the arguments', async () => {
  await open();
  await put(disks);
  assert.match(await ok('click', R('disk-10')), /^Clicked button "Edit" at \(\d+, \d+\)\. It is in the row "disk-10 \| asia"\./);
  assert.match(await ok('hover', R('disk-1', 'Delete')), /^Moved the mouse over button "Delete" at \(\d+, \d+\)\. It is in the row "disk-1 \| asia"\.$/);
  assert.match(await ok('find', R('disk-1')), /^1 element matches? text "Edit" in the row with "disk-1"\.|^1 element match text "Edit" in the row with "disk-1"/);
  // What is wrong, and what to do.
  assert.match(await fails('click', R('disk'), 'no_element'), /^"disk" is only a part of what a row says, so nothing was done: .*\[\d+\] button "Edit" at \(\d+, \d+\) in the row "disk-1 \| asia"/s);
  assert.match(await fails('click', R('disk-2'), 'no_element'), /^The row with "disk-2" shows no "Edit"\. .*hover its text first/);
  assert.match(await fails('click', R('asia'), 'ambiguous'), /^"asia" stands in 2 places on the page/);
  assert.match(await fails('click', R('nothing'), 'no_element'), /^The page shows no line or cell that says exactly "nothing"/);
  for (const [tool, args] of [['click', { row: 'disk-1' }], ['hover', { row: 'disk-1', ref: 1 }], ['click', { row: 'disk-1', x: 5, y: 5 }], ['find', { row: 'disk-1' }], ['scroll', { row: 'disk-1', text: 'Edit' }]]) await fails(tool, args, 'bad_args');
  assert.deepEqual(await got(), ['e10']);
  // Those with the same name are told apart by their rows; the others need none. Up to 20 are listed.
  const twins = (t) => t.split('\n').filter((l) => /^\[\d+\] button/.test(l));
  assert.deepEqual(twins(await ok('read_page', { mode: 'interactive' })).map((l) => l.replace(/^\[\d+\] /, '')), ['disk-1', 'disk-1', 'disk-10', 'disk-10'].map((d, i) => `button "${i % 2 ? 'Delete' : 'Edit'}" in the row "${d} | asia"`));
  assert.match(await ok('find', { text: 'Edit' }), /in the row "disk-1 \| asia"\n.*in the row "disk-10 \| asia"/);
  await put(table(tr(['disk-1', edit('e1')]), tr(['disk-2', edit('d2', 'Delete')])));
  assert.doesNotMatch(await ok('read_page', { mode: 'interactive' }), /in the row/);
  await put(table(...Array.from({ length: 23 }, (_, i) => tr([`disk-${i}`, edit(`e${i}`)]))));
  const many = await fails('click', T('Edit'), 'ambiguous');
  assert.equal(many.match(/in the row/g).length, 20);
  assert.match(many, /… and 3 more/);
  // A big button is said by all it says, a part by what it is a part of.
  await put(B('<div class="big">Published app</div><div class="small">Route a hostname</div>'));
  assert.match(await ok('click', T('Published app')), /^Clicked div "Published app" at \(\d+, \d+\), in button "Published app Route a hostname"\./);
  assert.match(await fails('click', T('Route a hostname'), 'no_element'), /^"Route a hostname" is only a part of what this element says, so cctether did not click\. .*in button "Published app Route a hostname"/s);
  const said = async (t) => (await ok('find', T(t))).split('\n').find((l) => l.includes(`div.`));
  assert.match(await said('Published app'), /div\.big "Published app"/);
  assert.doesNotMatch(await said('Published app'), /only a part/);
  assert.match(await said('Route a hostname'), /only a part of button "Published app Route a hostname"/);
  // The buttons of all rows show only while the mouse is over the row.
  await put(`<style>tr button { display: none } tr:hover button { display: inline-block }</style>${table(tr(['disk-1', edit('e1')]), tr(['disk-2', edit('e2')]))}`);
  await ok('hover', { x: 900, y: 800 });
  assert.match(await fails('click', R('disk-1'), 'no_element'), /^The row with "disk-1" shows no "Edit"\. .*hover its text first/);
  await inPage("document.querySelector('table').insertAdjacentHTML('beforebegin', '<p>Edit your account settings</p>'), 1");
  assert.match(await fails('click', R('disk-1'), 'no_element'), /^The row with "disk-1" shows no "Edit"\./);
  await ok('hover', T('disk-1'));
  await ok('click', R('disk-1'));
  assert.deepEqual(await got(), ['e1']);
  // A login in the text of a row stays hidden (by the service, which must know it for one), and so does a password in a field.
  await put(table(...['one', 'two'].map((h) => tr([`postgres://ann:<b>s3cret</b>pass@${h}.example/db`, '<input type="password" value="hunter2">', edit(h)]))));
  for (const t of [await fails('click', T('Edit'), 'ambiguous'), await ok('find', T('Edit')), await ok('read_page', { mode: 'interactive' })]) {
    assert.match(t, /in the row "postgres:/);
    assert.doesNotMatch(hideUrlLogins(t), /s3cret|hunter2/);
  }
  // Nor does it show when a link that is not repeated takes a part of the address away.
  await put(table(...[['ann', 's3cret'], ['bob', 'hunter2']].map(([u, p]) => tr([`https://${u}:${p}<a data-c="${u}" href="#${u}">@host.example</a>`]))));
  for (const t of [await fails('click', T('@host.example'), 'ambiguous'), await ok('find', { selector: 'a' }), await ok('read_page', { mode: 'interactive' }), await ok('click', { selector: 'a' })]) {
    assert.doesNotMatch(hideUrlLogins(t), /s3cret|hunter2/);
  }
  // Nor from a row that is a component of its own.
  await put('<x-r role="article" style="display:block"></x-r><x-r role="article" style="display:block"></x-r>');
  await inPage("document.querySelectorAll('x-r').forEach((r, i) => { r.attachShadow({ mode: 'open' }).innerHTML = `https://ann:s3cret<a href=\"#${i}\">@host.example</a> <button>Edit</button>`; }), 1");
  assert.doesNotMatch(hideUrlLogins(await ok('find', T('Edit'))), /s3cret/);
  // Also not from a row that is too long to look for them, or when the page shows a password that it hid before.
  await put(table(tr(['https://ann:s3cret<a href="#x">@host.example</a>', '<span>x</span>'.repeat(2600)])));
  assert.doesNotMatch(await ok('click', { selector: 'a' }), /s3cret/);
  await got();
  await put(table(...['s3cret', 'hunter2'].map((p, i) => tr([`account-${i}`, `<input type="password" value="${p}">`, edit(`e${i}`)]))));
  assert.match(await ok('find', T('Edit')), /in the row "account-0"/);
  await inPage("document.querySelectorAll('input').forEach((i) => { i.type = 'text'; }), 1");
  for (const t of [await ok('find', T('Edit')), await fails('click', T('Edit'), 'ambiguous')]) assert.doesNotMatch(t, /s3cret|hunter2/);
});

test('row: the page changes under the mouse, or just before the press', async () => {
  await open();
  const two = table(tr(['disk-1', edit('e1')]), tr(['disk-2', edit('e2')]));
  const [names, swap] = ["document.querySelectorAll('td:first-child')", "(([a, b]) => { [a.textContent, b.textContent] = [b.textContent, a.textContent]; })(document.querySelectorAll('td:first-child'))"];
  // Other records in the same rows, as the mouse comes.
  await put(two);
  await inPage(`document.querySelectorAll('button')[1].addEventListener('mouseenter', () => { ${swap} }, { once: true }), 1`);
  assert.match(await fails('click', R('disk-2'), 'no_element'), /changed in the meantime/);
  assert.deepEqual(await got(), []);
  // And when all has been looked at, right before the press: the page gets nothing of it, not even mousedown.
  await put(two);
  await inPage("window.down = 0, addEventListener('mousedown', () => { down++; }), 1");
  for (const args of [R('disk-2'), { ...R('disk-1'), click_count: 2 }]) {
    await thenPage('clickCheck', swap);
    try { assert.match(await fails('click', args, 'no_element'), /^Did not click button "Edit": the page put (something else|another row) there just as it was pressed, so cctether kept the click from the page\./); } finally { await asReal(); }
  }
  // Another row has come above it: the press is on something else.
  await thenPage('clickCheck', "document.querySelector('tr').insertAdjacentHTML('beforebegin', '<tr><td>new</td><td><button data-c=\"new\">Edit</button></td></tr>')");
  try { assert.match(await fails('click', R('disk-2'), 'no_element'), /just as it was pressed/); } finally { await asReal(); }
  assert.deepEqual([await got(), await inPage('down')], [[], 0]);
  // Afterwards nothing is in the way of a click, by whomever.
  assert.equal(await inPage(`${names}.length`), 3);
  await ok('click', R('disk-2'));
  const { x, y } = await inPage("(({ x, y, width, height }) => ({ x: x + width / 2, y: y + height / 2 }))(document.querySelector('[data-c=new]').getBoundingClientRect())");
  await ok('click', { x, y });
  assert.deepEqual([await got(), await inPage('down')], [['e2', 'new'], 2]);
  // Another address of the link, another name of the button: not what was chosen.
  await ok('hover', { x: 900, y: 800 });
  await put(table(tr(['disk-1', '<a data-c="a" href="#edit">Open</a>'])));
  await inPage("document.querySelector('a').addEventListener('mouseenter', (e) => { e.target.href = '#delete'; }), 1");
  assert.match(await fails('click', R('disk-1', 'Open'), 'no_element'), /leads somewhere else now/);
  assert.deepEqual(await got(), []);
});

test('row: what the page may do in between, more of it', async () => {
  await open();
  const del = (id) => `<button data-c="${id}" onclick="this.closest('tr').remove()">Delete</button>`;
  const other = '<button data-c="other">Other</button>';
  // The first click of two takes the row away: the second one doesn't get to the next row.
  await put(table(tr(['disk-1', del('d1')]), tr(['disk-2', del('d2')]), tr(['disk-3', del('d3')])));
  assert.match(await fails('click', { ...R('disk-1', 'Delete'), click_count: 2 }, 'no_element'), /^button "Delete" got only a part of the click: .*the first click may have done something/);
  assert.deepEqual([await got(), await inPage("[...document.querySelectorAll('td:first-child')].map((c) => c.textContent)")], [['d1'], ['disk-2', 'disk-3']]);
  // Or the list is made anew.
  const list = table(tr(['disk-1', edit('e1')]), tr(['disk-2', edit('e2')]));
  await put(list);
  await inPage(`document.querySelector('button').addEventListener('click', () => { document.getElementById('box').innerHTML = ${js(list)}; }), 1`);
  await fails('click', { ...R('disk-1'), click_count: 2 }, 'no_element');
  assert.deepEqual(await got(), ['e1']);
  // A right click of one, and three clicks, are whole.
  await put(list);
  await inPage("window.seen = [], ['contextmenu', 'auxclick', 'click', 'dblclick'].forEach((t) => addEventListener(t, (e) => { seen.push(t + e.detail); if (t === 'contextmenu') e.preventDefault(); })), 1");
  await ok('click', { ...R('disk-1'), button: 'right' });
  await ok('click', { ...R('disk-2'), click_count: 3 });
  const seen = await inPage('seen');
  assert.deepEqual([seen.filter((t) => /^contextmenu|^auxclick/.test(t)).length, seen.filter((t) => !/^contextmenu|^auxclick/.test(t))], [2, ['click1', 'click2', 'dblclick2', 'click3']]);
  await got();
  // The first one puts another record into the same row, in a field, or shows a frame on top.
  await put(table(tr(['<input value="disk-1">', edit('d1', 'Delete')])));
  await inPage("document.querySelector('button').addEventListener('click', () => { document.querySelector('input').value = 'disk-2'; }), 1");
  assert.match(await fails('click', { ...R('disk-1', 'Delete'), click_count: 2 }, 'no_element'), /got only a part of the click/);
  assert.deepEqual(await got(), ['d1']);
  const frame = (more) => `<iframe id="f" style="display:none" srcdoc="<body style='margin:0'><button style='width:100%;height:300px' onclick='parent.postMessage(1, String.fromCharCode(42))'>Buy</button>"${more}></iframe>`;
  await inPage("addEventListener('message', () => { window.bought++; }), 1");
  const over = "document.getElementById('f').style.cssText = 'position:fixed;left:0;top:0;width:900px;height:300px'";
  for (const more of ['', ' sandbox="allow-scripts"']) { // (the second is as one of another site)
    await put(`${list}${frame(more)}`);
    await sleep(200);
    await inPage(`window.bought = 0, document.querySelector('button').addEventListener('click', () => { ${over}; }), 1`);
    assert.match(await fails('click', { ...R('disk-1'), click_count: 2 }, 'no_element'), /got only a part of the click: something else came to that place/);
    await sleep(100);
    assert.deepEqual([await got(), await inPage('bought')], [['e1'], 0]);
    await ok('click', { x: 300, y: 200 });
    await until(async () => await inPage('bought') === 1, 'the frame to say that it was clicked');
    await got();
  }
  // Another frame comes over it: the click is not said to have been one on the button.
  await put(`${list}${frame('')}`);
  await sleep(200);
  await inPage('window.bought = 0, 1');
  await thenPage('clickCheck', over);
  try { assert.match(await fails('click', R('disk-1'), 'no_element'), /something else came to that place just as it was pressed/); } finally { await asReal(); }
  assert.equal(await inPage('bought'), 0);
  // One of another site gets the press, once Chrome has drawn it there: that can't be prevented, only told.
  await put(`${list}${frame(' sandbox="allow-scripts"')}`);
  await sleep(200);
  await sw.evaluate(`(() => { const D = chrome.debugger; const real = (self.realSend ??= D.sendCommand); let done = false;
    D.sendCommand = async function (t, m, p) { if (!done && m === 'Input.dispatchMouseEvent' && p.type === 'mousePressed') { done = true; await real.call(D, t, 'Runtime.evaluate', { expression: ${js(over)} }); await new Promise((r) => setTimeout(r, 300)); }
      return real.call(D, t, m, p); }; return true; })()`);
  try { assert.match(await fails('click', R('disk-1'), 'no_element'), /^Not sure where the click went/); } finally { await asReal(); }
  // The row was chosen by a time, or by what a button says: those count then.
  for (const [name, cells, next] of [['09:00', ['09:00', '11:00'], '10:00'], ['disk-1', ['<button>disk-1</button>', '<button>disk-2</button>'], '<button>disk-9</button>']]) {
    await put(table(...cells.map((c, i) => tr([c, edit(`b${i}`, 'Book')]))));
    await thenPage('clickCheck', `document.querySelector('td').innerHTML = ${js(next)}`);
    try { assert.match(await fails('click', R(name, 'Book'), 'no_element'), /just as it was pressed/); } finally { await asReal(); }
  }
  assert.deepEqual(await got(), []);
  // What was chosen is held to also when the place is measured again.
  await put(table(tr(['disk-1', '<a data-c="a" href="#edit">Open</a>'])));
  await inPage("document.querySelector('a').addEventListener('mouseenter', (e) => { e.target.href = '#delete'; e.target.style.cssText = 'position:relative;left:120px'; }), 1");
  await ok('hover', { x: 900, y: 800 });
  assert.match(await fails('click', R('disk-1', 'Open'), 'no_element'), /leads somewhere else now|changed/);
  await put(`<div style="height:6000px"></div><section style="content-visibility:auto">${table(tr(['disk-1', '<a data-c="a" href="#edit">Open</a>']))}</section>`);
  await thenPage('clickPoint', "document.querySelector('a').href = '#delete'");
  try { assert.match(await fails('click', R('disk-1', 'Open'), 'no_element'), /leads somewhere else now/); } finally { await asReal(); }
  // A field of the row says something else, right before the press.
  await put(table(tr(['<input value="disk-1">', edit('e1')]), tr(['<input value="disk-2">', edit('e2')])));
  await thenPage('clickCheck', "document.querySelector('input').value = 'disk-9'");
  try { assert.match(await fails('click', R('disk-1'), 'no_element'), /just as it was pressed/); } finally { await asReal(); }
  assert.deepEqual(await got(), []);
  // The press never comes (it can't be sent): the next one of the user's, elsewhere or there, gets through.
  await put(`${list}${other}`);
  await sw.evaluate(`(() => { const D = chrome.debugger; const real = (self.realSend ??= D.sendCommand);
    D.sendCommand = function (t, m, p) { if (m === 'Input.dispatchMouseEvent' && p.type === 'mousePressed') { D.sendCommand = real; return Promise.reject(new Error('Not sent')); } return real.call(D, t, m, p); }; return true; })()`);
  try { assert.ok(!(await call('click', R('disk-1'))).ok); } finally { await asReal(); }
  const { x, y } = await inPage("(({ x, y, width, height }) => ({ x: x + width / 2, y: y + height / 2 }))(document.querySelector('[data-c=e1]').getBoundingClientRect())");
  await inPage("document.querySelector('td').textContent = 'new', document.querySelector('[data-c=e1]').dataset.c = 'mine', 1");
  await ok('click', { x, y });
  assert.deepEqual(await got(), ['mine']);
  // A dialog that comes with the press, and takes the button away: the next click there is not held up.
  await put(list);
  await inPage("document.querySelector('button').addEventListener('mousedown', (e) => { confirm('Sure?'); e.target.closest('tr').remove(); }), 1");
  assert.match(await ok('click', R('disk-1')), /confirm dialog/);
  await ok('handle_dialog', { accept: true });
  await got();
  await ok('click', { x, y });
  assert.deepEqual(await got(), ['e2']);
  await put(`${list}${other}`);
  await ok('click', T('Other'));
  await ok('click', R('disk-1'));
  assert.deepEqual(await got(), ['other', 'e1']);
});

test('what a click is for is settled once: each press is held to it', async () => {
  await open();
  const twice = (args) => ({ ...args, click_count: 2 });
  // The first of two clicks puts the next record there, which reads the same: by its key it is another one.
  await put(`<table><tr data-row-key="order-A"><td>Pending</td><td>${edit('x', 'Delete')}</td></tr></table>`);
  await inPage("document.querySelector('button').addEventListener('click', () => { document.querySelector('tr').dataset.rowKey = 'order-B'; }), 1");
  assert.match(await fails('click', twice(R('Pending', 'Delete')), 'no_element'), /got only a part of the click: the page put another row there/);
  assert.deepEqual(await got(), ['x']);
  // It becomes the button that confirms: another of its texts shows now.
  await put(`<style>button:not(.armed) .confirm, .armed .initial { display: none } button { width: 180px }</style>${table(tr(['disk-1', '<button data-c="x"><span class="initial">Delete</span><span class="confirm">Confirm deletion</span></button>']))}`);
  await inPage("document.querySelector('button').addEventListener('click', (e) => { e.currentTarget.classList.add('armed'); }), 1");
  assert.match(await fails('click', twice(R('disk-1', 'Delete')), 'no_element'), /got only a part of the click: the page put something else there/);
  assert.deepEqual(await got(), ['x']);
  // The same with a name that stays, or chosen by its number.
  for (const label of ['aria-label="Delete"', '']) {
    await put(table(tr(['disk-1', `<button data-c="x" style="width:180px;height:40px" ${label}>Delete</button>`]), tr(['disk-2', edit('y', 'Delete')])));
    await inPage("document.querySelector('button').addEventListener('click', (e) => { e.currentTarget.textContent = 'Confirm deletion'; }), 1");
    const args = label ? R('disk-1', 'Delete') : { ref: Number(/^\[(\d+)\] button/m.exec(await ok('find', T('Delete')))[1]) };
    assert.match(await fails('click', twice(args), 'no_element'), /got only a part of the click: the page put something else there/);
    assert.deepEqual(await got(), ['x']);
  }
  await put(table(tr(['disk-1', '<input type="button" data-c="x" aria-label="Delete" value="Delete" style="width:180px;height:40px">'])));
  await inPage("document.querySelector('input').addEventListener('click', (e) => { e.currentTarget.value = 'Confirm deletion'; }), 1");
  assert.match(await fails('click', twice({ selector: 'input', row: 'disk-1' }), 'no_element'), /got only a part of the click: the page put something else there/);
  assert.deepEqual(await got(), ['x']);
  for (const title of ['Basic<span hidden> Plus</span>', '<span>Basic</span><span hidden>Premium</span>']) {
    await put(`<article><h3>${title}</h3>${edit('x', 'Choose')}</article>`);
    await inPage("document.querySelector('button').addEventListener('click', () => { for (const x of document.querySelectorAll('span')) x.hidden = !x.hidden; }), 1");
    assert.match(await fails('click', twice(R('Basic', 'Choose')), 'no_element'), /got only a part of the click: the page put something else there/);
    assert.deepEqual(await got(), ['x']);
  }
  // A name that is hidden while the row has the focus is still that of the row.
  await put(`<style>tr:focus-within .n { visibility: hidden }</style>${table(tr(['<span class="n">disk-1</span>', edit('x')]))}`);
  await ok('click', twice(R('disk-1')));
  assert.deepEqual(await got(), ['x', 'x']);
  // The only card there is shows the next thing, whose name begins the same.
  await put(`<article><h3>Basic</h3>${edit('x', 'Choose')}</article>`);
  await inPage("document.querySelector('button').addEventListener('click', () => { document.querySelector('h3').textContent = 'Basic Plus'; }), 1");
  assert.match(await fails('click', twice(R('Basic', 'Choose')), 'no_element'), /got only a part of the click: the page put something else there/);
  assert.deepEqual(await got(), ['x']);
  // A button that is disabled gets nothing, and may be ready by the second click.
  await put(table(tr(['disk-1', '<button data-c="x" disabled>Edit</button>'])));
  assert.match(await ok('click', twice(R('disk-1'))), /^Double-clicked button "Edit" .* It is disabled/s);
  await put(table(tr(['disk-1', '<button data-c="x" disabled><span class="caption">Edit</span></button>'])));
  assert.match(await ok('click', twice({ selector: '.caption', row: 'disk-1' })), /^Double-clicked .* It is disabled/s);
  await beforeAsking('pressAgain', "document.querySelector('button').disabled = false");
  try { assert.match(await fails('click', twice(R('disk-1')), 'no_element'), /it was disabled before, and isn't now/); } finally { await asReal(); }
  assert.deepEqual(await got(), []);
  // The text of a button that is a component stands in a slot.
  await put(table(tr(['disk-1', '<x-b data-c="x">Edit</x-b>'])), '<button><slot></slot></button>');
  await ok('click', twice(R('disk-1')));
  assert.deepEqual(await got(), ['x', 'x']);
  // It opens another control inside.
  await put(table(tr(['disk-1', '<div role="button" aria-label="Actions" data-c="menu" style="position:relative;width:150px;height:40px">Actions</div>'])));
  await inPage("document.querySelector('[role=button]').addEventListener('click', (e) => { e.currentTarget.innerHTML = '<button data-c=\"del\" style=\"position:absolute;inset:0;width:100%\">Delete</button>'; }, { once: true }), 1");
  assert.match(await fails('click', twice({ selector: '[role=button]', row: 'disk-1' }), 'no_element'), /got only a part of the click: something else came to that place/);
  assert.deepEqual(await got(), ['menu']);
  // Something comes over an element that was named by its number, or by its row, after the last look.
  const list = table(tr(['disk-1', edit('e1')]), tr(['disk-2', edit('e2')]));
  await put(`${list}<button id="buy" data-c="buy" style="display:none;position:fixed;inset:0;width:100%">Buy</button>`);
  const n = Number(/^\[(\d+)\] button/m.exec(await ok('find', T('Edit')))[1]);
  for (const args of [{ ref: n }, R('disk-1')]) {
    await thenPage('clickCheck', "document.getElementById('buy').style.display = 'block'");
    try { assert.match(await fails('click', args, 'no_element'), /something else came to that place just as it was pressed/); } finally { await asReal(); }
    await inPage("document.getElementById('buy').style.display = 'none', 1");
  }
  assert.deepEqual(await got(), []);
  // The name changes, but not the same word at a place that doesn't count.
  await put(table(tr(['<span class="t">disk-1</span>', '<div style="display:flex"><span>disk-1</span><span>0</span></div>', edit('x')])));
  await thenPage('clickCheck', "document.querySelector('.t').textContent = 'disk-9'");
  try { assert.match(await fails('click', R('disk-1'), 'no_element'), /the page put something else there just as it was pressed/); } finally { await asReal(); }
  assert.deepEqual(await got(), []);
  // What the row was chosen by is another one's as soon as the button is down, though the rest of the row stays.
  await put(table(tr(['Project A', '<input value="disk-1">', edit('x', 'Delete')])));
  await inPage("document.querySelector('button').addEventListener('mousedown', () => { document.querySelector('input').value = 'disk-9'; }), 1");
  assert.match(await fails('click', R('disk-1', 'Delete'), 'no_element'), /got only a part of the click: the page put another row there/);
  assert.deepEqual(await got(), []);
  // That the first press was refused stays so, also when it has to look twice; and then no more is sent, nor asked.
  await put(list);
  await sw.evaluate(`(() => { const D = chrome.debugger; const real = (self.realSend ??= D.sendCommand); self.sent = [];
    D.sendCommand = async function (t, m, p) { const fn = p?.arguments?.[0]?.value;
      if (m === 'Input.dispatchMouseEvent' && p.type !== 'mouseMoved') sent.push(p.type + p.clickCount);
      const r = await real.call(D, t, m, p);
      if (m === 'Runtime.callFunctionOn' && fn === 'clickCheck') await real.call(D, t, 'Runtime.evaluate', { expression: "document.querySelector('td').textContent = 'disk-9'" });
      if (m === 'Runtime.callFunctionOn' && fn === 'pressAgain') { await real.call(D, t, 'Runtime.evaluate', { expression: "document.querySelector('td').textContent = 'disk-1'" }); sent.push('asked'); return real.call(D, t, m, p); }
      return r; }; return true; })()`);
  try { assert.match(await fails('click', { ...R('disk-1'), click_count: 3 }, 'no_element'), /^Did not click button "Edit"/); } finally { await asReal(); }
  assert.deepEqual([await got(), await sw.evaluate('self.sent')], [[], ['mousePressed1', 'mouseReleased1', 'asked']]);
  // The guard has run out by the time of the first press: it can't tell, so there is no second one.
  await put(list);
  await sw.evaluate(`(() => { const D = chrome.debugger; const real = (self.realSend ??= D.sendCommand); let done = false;
    D.sendCommand = async function (t, m, p) { if (!done && m === 'Input.dispatchMouseEvent' && p.type === 'mousePressed') { done = true; await new Promise((r) => setTimeout(r, 2300)); } return real.call(D, t, m, p); }; return true; })()`);
  try { assert.match(await fails('click', twice(R('disk-1')), 'no_element'), /as far as cctether can see, the click before did not get there/); } finally { await asReal(); }
  assert.deepEqual(await got(), ['e1']);
  // Another button of the mouse, by the user, at the same place, just before.
  await put(list);
  await sw.evaluate(`(() => { const D = chrome.debugger; const real = (self.realSend ??= D.sendCommand); let done = false;
    D.sendCommand = async function (t, m, p) { if (!done && m === 'Input.dispatchMouseEvent' && p.type === 'mousePressed') { done = true;
      for (const type of ['mousePressed', 'mouseReleased']) await real.call(D, t, m, { ...p, type, button: 'middle', buttons: type === 'mousePressed' ? 4 : 0 });
      await real.call(D, t, 'Runtime.evaluate', { expression: "document.querySelector('td').textContent = 'disk-9'" }); }
      return real.call(D, t, m, p); }; return true; })()`);
  await inPage("window.middle = 0, addEventListener('auxclick', () => { middle++; }), 1");
  try { assert.match(await fails('click', R('disk-1'), 'no_element'), /^Did not click button "Edit"/); } finally { await asReal(); }
  assert.deepEqual([await got(), await inPage('middle')], [[], 1]);
});

test('an entry with a lot in it that does not show is still one entry', async () => {
  await open();
  // As on GitHub's page of trending repositories: menus and dialogs of their own, with headings, in each.
  const more = '<dialog><h2>Lists</h2><h3>Create list</h3></dialog><div hidden><h2>Sign in</h2><h3>Why</h3></div><div role="dialog" class="pop" style="display:none"><h2>Undo</h2><h2>Sure?</h2><h2>Really?</h2><h2>Yes?</h2></div>';
  const entry = (name) => `<article><div style="float:right"><button data-c="${name}" aria-label="Star this repository"><span>Star</span></button>${more}</div><h2><a href="#${name}"><span>acme /</span> ${name}</a></h2><p>About ${name}</p><a href="#s">1,024</a></article>`;
  await put(['anvil', 'rocket', 'magnet'].map(entry).join(''));
  assert.match(await fails('click', T('Star'), 'ambiguous'), /^3 visible elements have the text "Star".* or narrow it down with selector or `row`:.*in the row "acme \/ rocket \| About rocket/s);
  await ok('click', R('acme / rocket', 'Star'));
  assert.deepEqual(await got(), ['rocket']);
  // One of these opens: the number is still that of the same entry.
  const n = Number(/^\[(\d+)\] button.*"acme \/ magnet/m.exec(await ok('find', T('Star')))[1]);
  await inPage("document.querySelectorAll('.pop')[2].style.display = 'block', 1");
  await ok('click', { ref: n });
  assert.deepEqual(await got(), ['magnet']);
  // Headings that do show: a page, not an entry. And without rows there is nothing to say of `row`.
  await put(`<article><h1>Guide</h1>${['One', 'Two', 'Three'].map((x) => `<h2>${x}</h2><p>Text</p>${edit(x)}`).join('')}</article>`);
  const said = await fails('click', T('Edit'), 'ambiguous');
  assert.match(said, /or narrow it down with selector:/);
  assert.doesNotMatch(said, /in the row/);
  await fails('click', R('Guide'), 'no_element');
  // Several things to unfold: what is folded up tells that this is not one entry.
  await put(`<article><p>Alpha</p><button>Expand</button><div hidden><h3>Settings</h3><h3>Members</h3><h3>Storage</h3><h3>History</h3></div><p>Beta</p><button>Collapse</button><div>${edit('beta', 'Delete')}</div></article>`);
  await fails('click', R('Alpha', 'Delete'), 'no_element');
  assert.deepEqual(await got(), []);
});

test('hundreds with the same text: none is clicked that was not looked at', async () => {
  await open();
  for (const n of [298, 299, 300, 301, 350]) {
    await put('<button data-c="p"><b>delete</b> snapshot</button>'.repeat(n) + B('<b>Delete</b> production'));
    assert.ok(!(await call('click', T('Delete'))).ok, `${n}`);
    assert.ok(!(await call('click', R('disk-none', 'Delete'))).ok, `${n}, row`);
    assert.deepEqual(await got(), []);
  }
});

test('a ref of a row that shows another record now is refused; a row that only changed is not', async () => {
  await open();
  const rows = (list) => table(...list.map(([name, status, when, id]) => tr([name, status, when, `${edit(`e-${id}`)} <input aria-label="Note ${id}">`])));
  const list = [['disk-1', 'ready', '3 minutes ago', 1], ['disk-2', 'ready', '5 minutes ago', 2], ['disk-3', 'busy', '6 minutes ago', 3]];
  const refs = async () => [...(await ok('find', T('Edit'))).matchAll(/^\[(\d+)\] button/gm)].map((m) => Number(m[1]));
  const cell = (r, c, text) => inPage(`document.querySelectorAll('tr')[${r}].cells[${c}].textContent = ${js(text)}, 1`);
  await put(rows(list));
  let [, second] = await refs();
  // The status and the time change, another row goes, a button comes: still disk-2.
  await cell(1, 1, 'stopped');
  await cell(1, 2, '7 minutes ago');
  await inPage("document.querySelector('tr').remove(), document.querySelector('tr').lastElementChild.insertAdjacentHTML('beforeend', '<button>Undo</button>'), 1");
  await ok('click', { ref: second });
  assert.deepEqual(await got(), ['e-2']);
  // Another record in the same row: the old number is refused, once and for all, and there is a new one.
  await cell(0, 0, 'disk-7');
  const said = await fails('click', { ref: second }, 'stale_ref');
  assert.match(said, /^What stands in the row of element \d+ has changed since you got that number \(it was in the row "disk-2 \| ready \| 5 minutes ago"\), so nothing was done: .*in the row "disk-7/s);
  await fails('click', { ref: second }, 'stale_ref');
  assert.deepEqual(await got(), []);
  await ok('click', { ref: Number(/\n\[(\d+)\]/.exec(said)[1]) });
  assert.deepEqual(await got(), ['e-2']);
  // The same for a number from the list of the page, for typing, and by a number of the record's own.
  await put(rows(list));
  const field = Number(/\[(\d+)\] textbox "Note 2"/.exec(await ok('read_page', { mode: 'interactive' }))[1]);
  await cell(1, 0, 'disk-9');
  await fails('type', { ref: field, text: 'x' }, 'stale_ref');
  assert.equal(await inPage("[...document.querySelectorAll('input')].map((i) => i.value).join()"), ',,');
  await put(`<div role="grid">${['a', 'b'].map((k) => `<div role="row" row-id="${k}"><span>Order</span> ${edit(k)}</div>`).join('')}</div>`);
  [, second] = await refs();
  await inPage("document.querySelectorAll('[role=row]')[1].setAttribute('row-id', 'c'), 1");
  await fails('click', { ref: second }, 'stale_ref');
  // [what, html, the change, is it still the same one?], asked by the number of the first with the mark data-c="x".
  await got();
  const list3 = (more) => table(...[0, 1, 2].map((i) => tr(more(i), `data-row-key="${i}"`)));
  const first = "document.querySelector('.t').textContent = ";
  const boxed = (more) => `<div>${[0, 1, 2].map((i) => `<div><div role="row">${more(i)} ${edit('x', 'Cancel')}</div></div>`).join('')}</div>`;
  const cases = [
    ['a state that no other row has', list3((i) => [`build-${i}`, `<span class="t">${['Queued', 'Running', 'Failed'][i]}</span>`, edit('x', 'Cancel')]), `${first}'Done'`, true],
    ['a state before the name', list3((i) => [`<span class="t status">${['Queued', 'Running', 'Failed'][i]}</span>`, `build-${i}`, edit('x', 'Cancel')]), `${first}'Done'`, true],
    ['a state before the name, with nothing to tell it by', list3((i) => [`<span class="t">${['Queued', 'Running', 'Failed'][i]}</span>`, `build-${i}`, edit('x', 'Cancel')]), `${first}'Done'`, false], // (not wanted, but on the safe side)
    // Rows that are each in a box of their own, as in a list that scrolls.
    ['a state before the name, in boxes', boxed((i) => `<span class="t">Running</span> <span>build-${i}</span>`), `${first}'Done'`, true],
    ['another name after the same state, in boxes', boxed((i) => `<span>Running</span> <span class="t">build-${i}</span>`), `${first}'build-9'`, false],
    ['a time in words', list3((i) => [`mail-${i}`, `<span class="t">${['just now', 'yesterday', '3 days ago'][i]}</span>`, edit('x', 'Cancel')]), `${first}'a minute ago'`, true],
    ['a count', `<ul><li>${edit('x', 'Like')} <span class="t">12</span></li><li>${edit('y', 'Share')}</li></ul>`, `${first}'13'`, true],
    ['a section of the page', `<article><h2>Post</h2><p class="t">Saving your draft</p>${edit('x', 'Publish')}</article>`, `${first}'All changes saved'`, true],
    ['a key that is only the place', list3((i) => [`<span class="t">disk-${i}</span>`, edit('x', 'Cancel')]), `${first}'disk-11'`, false],
    ['only an amount', `<ul>${[20, 50].map((n) => `<li><span class="t">$${n}</span> ${edit('x', 'Buy')}</li>`).join('')}</ul>`, `${first}'$100'`, false],
    ['an entry that is only a link', '<ul><li><a class="t" data-c="x" href="#1">disk-1</a></li><li><a href="#2">disk-2</a></li></ul>', `${first}'disk-9', document.querySelector('.t').href = '#9'`, false],
    ['an option', '<ul role="listbox"><li role="option" class="t" data-c="x">Ann</li><li role="option">Bob</li></ul>', `${first}'Carl'`, false],
  ];
  const wrong = [];
  for (const [what, html, change, same] of cases) {
    for (const by of ['find', 'wait_for']) {
      await put(html);
      const n = Number(/\[(\d+)\]/.exec(await ok(by, { selector: '[data-c=x]' }))?.[1]);
      await inPage(`${change}, 1`);
      const r = await call('click', { ref: n });
      const clicks = await got();
      if (r.ok !== same || clicks.length !== (same ? 1 : 0)) wrong.push(`${what}, by ${by}: ${js(clicks)} ${r.text}`);
    }
  }
  assert.deepEqual(wrong, []);
  // A number keeps its meaning when somebody asks again: then the element gets another one.
  await put(rows(list));
  const [old] = await refs();
  await cell(0, 0, 'disk-9');
  const [again] = await refs();
  assert.notEqual(again, old);
  assert.match(await fails('click', { ref: old }, 'stale_ref'), /it was in the row "disk-1 \|/);
  await ok('click', { ref: again });
  assert.deepEqual(await got(), ['e-1']);
  // Also when it was asked again while it was the only row.
  await put(`<ul>${['disk-1', 'disk-2'].map((d) => `<li><span>${d}</span> ${edit(d)}</li>`).join('')}</ul>`);
  const [lone] = await refs();
  await inPage("window.gone = document.querySelectorAll('li')[1], gone.remove(), 1");
  await refs();
  await inPage("document.querySelector('span').textContent = 'disk-9', 1");
  await fails('click', { ref: lone }, 'stale_ref');
  // An entry that is only a link gets a state, is asked for again, and is another one then.
  await put(table(tr(['<a data-c="x" href="#1">disk-1</a>']), tr(['<a href="#2">disk-2</a>'])));
  const link = async () => Number(/^\[(\d+)\]/m.exec(await ok('find', { selector: 'a' }))[1]);
  const first1 = await link();
  await inPage("document.querySelector('tr').insertCell().textContent = 'Ready', 1");
  assert.equal(await link(), first1);
  await inPage("Object.assign(document.querySelector('a'), { textContent: 'disk-9', href: '#9' }), 1");
  await fails('click', { ref: first1 }, 'stale_ref');
  // Its address comes first, then its name; it was asked for in between.
  await put(table(tr(['<a data-c="x" href="#1">disk-1</a>']), tr(['<a href="#2">disk-2</a>'])));
  const first2 = await link();
  await inPage("document.querySelector('a').href = '#9', 1");
  assert.equal(await link(), first2);
  await inPage("document.querySelector('a').textContent = 'disk-9', 1");
  await fails('click', { ref: first2 }, 'stale_ref');
  // The row changes as the mouse comes, or right before the press.
  await ok('hover', { x: 900, y: 800 });
  await put(rows(list));
  const [mine] = await refs();
  await inPage("document.querySelector('button').addEventListener('mouseenter', () => { document.querySelector('td').textContent = 'disk-9'; }), 1");
  assert.match(await fails('click', { ref: mine }, 'no_element'), /something else stands in the row|another row there/);
  await put(rows(list));
  const [third] = await refs();
  await thenPage('clickCheck', "document.querySelector('td').textContent = 'disk-9'");
  try { assert.match(await fails('click', { ref: third }, 'no_element'), /the page put another row there just as it was pressed/); } finally { await asReal(); }
  await put(rows(list));
  const [fourth] = await refs();
  await thenPage('clickCheck', "document.querySelector('tr').remove()");
  try { assert.match(await fails('click', { ref: fourth }, 'no_element'), /something else came to that place just as it was pressed/); } finally { await asReal(); }
  // Made anew as the mouse comes, it is still that row, and then it isn't.
  await ok('hover', { x: 900, y: 800 });
  const anew = "document.querySelector('button').addEventListener('mouseenter', () => { const r = document.querySelector('tr'); r.outerHTML = r.outerHTML; }), 1";
  await put(rows(list));
  const [fifth] = await refs();
  await inPage(anew);
  await ok('click', { ref: fifth });
  assert.deepEqual(await got(), ['e-1']);
  await ok('hover', { x: 900, y: 800 });
  await put(rows(list));
  const [sixth] = await refs();
  await inPage(anew);
  await thenPage('clickCheck', "document.querySelector('tr').remove()");
  try { assert.match(await fails('click', { ref: sixth }, 'no_element'), /just as it was pressed/); } finally { await asReal(); }
  assert.deepEqual(await got(), []);
});

test('row: after the click nothing is in the way of the next one, whatever the page did', async () => {
  await open();
  const other = '<button data-c="other">Other</button>';
  // A dialog that the click opens.
  await put(`${table(tr(['disk-1', '<button data-c="x">Delete</button>']))}${other}`);
  await inPage("document.addEventListener('click', (e) => { if (e.target.dataset.c === 'x') confirm('Sure?'); }, true), 1");
  assert.match(await ok('click', R('disk-1', 'Delete')), /It is in the row "disk-1"\. It opened a JavaScript confirm dialog/);
  await ok('handle_dialog', { accept: true });
  await ok('click', T('Other'));
  assert.deepEqual(await got(), ['x', 'other']);
  // The row moves as the mouse comes.
  await put(`<div id="bar"></div>${table(tr(['disk-1', edit('e1')]), tr(['disk-2', edit('e2')]))}${other}`);
  await inPage("document.querySelector('table').addEventListener('mouseover', () => { document.getElementById('bar').style.height = '60px'; }), 1");
  await ok('hover', { x: 900, y: 800 });
  await ok('click', R('disk-2'));
  await ok('click', T('Other'));
  assert.deepEqual(await got(), ['e2', 'other']);
  // A clock in the row.
  await put(table(tr(['disk-1', edit('e1')]), tr(['disk-2', '<span id="clock">0 s</span>', edit('e2')])));
  await inPage("window.ticks = 0, window.timer = setInterval(() => { const c = document.getElementById('clock'); if (c) c.textContent = `${++ticks} s`; }, 5), 1");
  await ok('click', R('disk-2'));
  await inPage('clearInterval(timer), 1');
  assert.deepEqual(await got(), ['e2']);
  // The first click of two marks the row: that is what it is for.
  await put(table(tr(['disk-1', edit('e1')]), tr(['disk-2', '<span data-c="s">Label</span>'])));
  await inPage("document.querySelectorAll('tr')[1].addEventListener('mousedown', (e) => { e.currentTarget.insertCell().textContent = 'selected'; }, { once: true }), 1");
  await ok('click', { ...R('disk-2', 'Label'), click_count: 2 });
  assert.deepEqual(await got(), ['s', 's']);
  // But if it puts another record there, the second one doesn't reach that.
  await put(table(tr(['disk-1', edit('e1')]), tr(['disk-2', edit('e2')])));
  await inPage("document.querySelectorAll('tr')[1].addEventListener('mouseup', () => { document.querySelectorAll('td')[2].textContent = 'disk-3'; }, { once: true }), 1");
  assert.match(await fails('click', { ...R('disk-2'), click_count: 2 }, 'no_element'), /^button "Edit" got only a part of the click: the page put another row there in the middle of it/);
  assert.deepEqual(await got(), []);
});

test('a long article is no row, and is read as fast as any page', async () => {
  await open();
  await put(`<article><h1>Guide</h1>${Array.from({ length: 400 }, (_, i) => `<p>About <a href="#a${i}">topic</a> and <a href="#b${i}">thing ${i}</a>, with <em>words</em> in it.</p>`).join('')}</article>`);
  const t = Date.now();
  assert.doesNotMatch(await ok('read_page', { mode: 'interactive' }), /in the row/);
  assert.ok(Date.now() - t < 4000, `took ${Date.now() - t} ms`);
  // Long tables with keys, also with their parts side by side: no row looks at all the others.
  const n = 1500;
  const list = (f) => `Array.from({ length: ${n} }, (_, i) => ${f}).join('')`;
  const cell = (inner) => list("`<div role=\"row\" row-id=\"k${i}\" style=\"height:30px\"><div role=\"gridcell\">" + inner + '</div></div>`');
  const button = '<button data-c=\"e${i}\">Edit</button>';
  for (const html of [
    "'<table><tbody>' + " + list('`<tr data-row-key="disk-${i}"><td>disk-${i}</td><td>' + button + '</td></tr>`') + " + '</tbody></table>'",
    `'<div role="grid"><div style="display:flex"><div>' + ${cell('disk-${i}')} + '</div><div>' + ${cell(button)} + '</div></div></div>'`,
  ]) {
    await inPage(`put(${html})`);
    const from = Date.now();
    await ok('read_page', { mode: 'interactive' });
    await ok('click', R('disk-3'));
    assert.ok(Date.now() - from < 15000, `took ${Date.now() - from} ms`);
    assert.deepEqual(await got(), ['e3']);
  }
});

test('what is not sure to be complete is not acted on, and the other tools find by text as before', async () => {
  await open();
  await put(`<div role="button" data-c="out">Save draft<div role="button" style="display:block">${'<span>item</span> '.repeat(800)}</div></div>`);
  const draft = await call('click', T('Save draft'));
  assert.notEqual(draft.code, 'internal', draft.text);
  assert.deepEqual(await got(), draft.ok ? ['out'] : []);
  await put('<p class="k">x</p>'.repeat(5001));
  await inPage("document.querySelectorAll('.k')[7].textContent = 'Delete', 1");
  assert.match(await fails('click', { selector: '.k', text: 'Delete' }, 'ambiguous'), /^There may be more .*Only the first 5000 elements/);
  // scroll, and both ends of drag: any element whose text it is.
  await put(`<div style="height:2000px"></div>${B('<b>Delete</b> snapshot')}<div class="zone" aria-label="Drop here" style="width:200px;height:100px"><button>Browse</button></div>`);
  assert.match(await ok('scroll', T('Delete')), /^Scrolled b "Delete" into view/);
  assert.match(await ok('scroll', { selector: '.zone', text: 'Drop here' }), /^Scrolled div "Drop here/);
  assert.match(await ok('drag', { from: T('Delete'), to: { selector: '.zone', text: 'Drop here' } }), /b "Delete".*"Drop here/s);
  assert.match(await ok('hover', T('Delete')), /^Moved the mouse over b "Delete"/);
  assert.equal((await got()).includes('b'), false); // (a drag may end in a click on what is around both ends)
});
